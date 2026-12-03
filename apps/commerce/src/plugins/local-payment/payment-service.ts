import {Injectable} from '@nestjs/common';
import {Logger,OrderService,Session,TransactionalConnection,type ID,type RequestContext} from '@vendure/core';
import {createHmac,randomUUID} from 'node:crypto';
import {IsNull,Not} from 'typeorm';
import {guestCartAllowed,lockCartOrder} from '../guest-cart/cart-scope';
import {findLiveGuestSession,isRecentGuestOrder} from '../guest-cart/order-access';
import {InventoryHold} from '../local-inventory/inventory-hold';
import {InventoryHoldService} from '../local-inventory/inventory-hold-service';
import {issueMockConfirmation,mockEnabled,MockIntentProvider,readMockConfirmation,type MockDecision} from './mock-intent';
import {PaymentGateway} from './payment-gateway';
import {LocalPaymentAttempt,LocalPaymentOperation,matchesIntent,paymentOperationKey,
    type AttemptState,type IntentFact,type OperationKind} from './payment-records';
import {activePaymentAccount,newPaymentsAllowed,paymentEnabled,sandboxEnabled,sandboxPublishableKey} from './payment-runtime';

type RejectStatus='DISABLED'|'NOT_AVAILABLE'|'INVALID_REQUEST'|'REVIEW_QUOTE';
const reject=(status:RejectStatus)=>({status});
function view(attempt:LocalPaymentAttempt,clientSecret?:string|null) {
    const needsConfirmation=attempt.state==='READY' || attempt.state==='REQUIRES_ACTION';
    const status=needsConfirmation && attempt.expiresAt.getTime()<=Date.now()?'REVIEW_QUOTE':attempt.state;
    const actionSecret=status==='REQUIRES_ACTION' && sandboxEnabled() &&
        /^pi_[A-Za-z0-9]+_secret_[A-Za-z0-9]+$/.test(clientSecret??'') ? clientSecret : undefined;
    return {status,attemptId:attempt.id,quoteVersion:attempt.quoteVersion,
        currency:attempt.currency,amountMinor:String(attempt.amountMinor),expiresAt:attempt.expiresAt.toISOString(),
        nextRound:status==='READY'?1:status==='REQUIRES_ACTION'?2:null,
        ...(actionSecret?{clientSecret:actionSecret}:{})};
}

type Plan={attempt:LocalPaymentAttempt; operation:LocalPaymentOperation; send:boolean;
    credential?:ReturnType<typeof readMockConfirmation>; rawToken?:string|null};
type Preparation=Plan|ReturnType<typeof view>|ReturnType<typeof reject>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ctokenPattern=/^ctoken_[A-Za-z0-9]{1,120}$/;

class StalePaymentQuote extends Error {}

@Injectable()
export class LocalPaymentService {
    private readonly key=Buffer.from(process.env.GUEST_CONTACT_KEY??'','hex');

    constructor(private readonly connection:TransactionalConnection,private readonly inventory:InventoryHoldService,
        private readonly provider:MockIntentProvider,private readonly gateway:PaymentGateway,
        private readonly orders:OrderService) {}

    async begin(ctx:RequestContext,quoteVersion:string) {
        if(!paymentEnabled()) return reject('DISABLED');
        if(!/^[0-9a-f]{64}$/.test(quoteVersion)) return reject('INVALID_REQUEST');
        let prepared:Preparation;
        try {
            prepared=await this.connection.withTransaction(ctx,async tx=>{
                const owner=await this.lockOwner(tx);
                if(!owner) return reject('NOT_AVAILABLE');
                const attempts=this.connection.getRepository(tx,LocalPaymentAttempt);
                const existing=await attempts.findOneBy({...owner,quoteVersion});
                if(existing) {
                    if(existing.state==='REVIEW_REQUIRED') return view(existing);
                    const operation=await this.operation(tx,existing,'CREATE',0);
                    if(!operation || operation.completedAt) return view(existing);
                    return {attempt:existing,operation,send:await this.paymentValid(tx,existing)};
                }
                if(!newPaymentsAllowed(tx.channel.code)) return reject('DISABLED');
                if(await attempts.existsBy({orderId:owner.orderId,closedAt:IsNull()})) return reject('REVIEW_QUOTE');
                const reserved=await this.inventory.reserve(tx,quoteVersion);
                if(reserved.status!=='HELD') return reject('REVIEW_QUOTE');
                const hold=await this.hold(tx,quoteVersion,owner.orderId);
                const total=hold?.snapshot.basis.totalMinor??'';
                const amountMinor=Number(total);
                if(!hold || hold.snapshot.basis.currency!=='USD' || hold.snapshot.basis.environment!=='local' ||
                    !/^[1-9][0-9]*$/.test(total) || amountMinor>2147483647 ||
                    !await this.inventory.validForPayment(tx,hold)) throw new StalePaymentQuote();
                const attempt=attempts.create({...owner,id:randomUUID(),quoteVersion,environment:'local',
                    account:activePaymentAccount(),currency:'USD',amountMinor,state:'PROCESSING',
                    createdAt:new Date(),expiresAt:hold.expiresAt});
                await attempts.insert(attempt);
                const operation=await this.prepareOperation(tx,attempt,'CREATE',0);
                return {attempt,operation,send:true};
            });
        } catch(error) {
            if(error instanceof StalePaymentQuote) return reject('REVIEW_QUOTE');
            throw error;
        }
        return this.execute(ctx,prepared);
    }

    async confirm(ctx:RequestContext,attemptId:string,round:number,token?:string|null) {
        if(!paymentEnabled()) return reject('DISABLED');
        if(!uuid.test(attemptId) || (round!==1 && round!==2) ||
            (token!=null && (round===2 || token.length>130))) return reject('INVALID_REQUEST');
        const scope=this.owner(ctx);
        const existingAttempt=scope && await this.connection.getRepository(ctx,LocalPaymentAttempt).findOneBy({id:attemptId,...scope});
        if(!scope || !existingAttempt) {
            return reject('NOT_AVAILABLE');
        }
        if(existingAttempt.state==='REVIEW_REQUIRED') return view(existingAttempt);
        const sandbox=sandboxEnabled();
        if(sandbox && round===1 && (token==null || !ctokenPattern.test(token))) return reject('INVALID_REQUEST');
        const evidence=round===2?await this.gateway.current(existingAttempt):undefined;
        const credential=!sandbox && token!=null?readMockConfirmation(this.key,attemptId,token):undefined;
        const rawToken=sandbox && round===1?token:undefined;
        const digest=token==null?null:createHmac('sha256',this.key).update(JSON.stringify(['payment-confirm',attemptId,round,token])).digest('hex');
        const prepared:Preparation=await this.connection.withTransaction(ctx,async tx=>{
            const owner=await this.lockOwner(tx,true);
            if(!owner) return reject('NOT_AVAILABLE');
            const attempts=this.connection.getRepository(tx,LocalPaymentAttempt);
            const attempt=await attempts.findOneBy({id:attemptId,...owner});
            if(!attempt) return reject('NOT_AVAILABLE');
            if(attempt.closedAt || attempt.paymentId!=null || !attempt.reconcileAfter || attempt.state==='REVIEW_REQUIRED') {
                return view(attempt);
            }
            const existing=await this.operation(tx,attempt,'CONFIRM',round);
            if(existing) {
                if(!existing.completedAt && round===1 && existing.credentialExpiresAt &&
                    existing.credentialExpiresAt.getTime()<=Date.now() &&
                    await this.gateway.notSubmitted(tx,attempt,existing.key)) {
                    if(!await this.paymentValid(tx,attempt)) return reject('REVIEW_QUOTE');
                    if(!credential || !digest) return {...view(attempt),status:'NEW_CONFIRMATION_REQUIRED' as const,nextRound:1};
                    const binding={credentialDigest:digest,credentialExpiresAt:new Date(credential.expiresAt)};
                    await this.connection.getRepository(tx,LocalPaymentOperation).update({key:existing.key},binding);
                    return {attempt,operation:{...existing,...binding},credential,send:true};
                }
                if(digest && existing.credentialDigest!==digest) return reject('INVALID_REQUEST');
                if(existing.completedAt) return view(attempt);
                return {attempt,operation:existing,credential,rawToken,
                    send:(round===2 || !!credential || !!rawToken) && await this.paymentValid(tx,attempt)};
            }
            if(!attempt.intentId || attempt.closedAt) return reject('REVIEW_QUOTE');
            if(!await this.paymentValid(tx,attempt)) {
                await attempts.update({id:attempt.id},{state:'REVIEW_REQUIRED'});
                return reject('REVIEW_QUOTE');
            }
            if(round===1 && (attempt.state!=='READY' || (!credential && !rawToken))) return reject('INVALID_REQUEST');
            if(round===2) {
                if(attempt.state!=='REQUIRES_ACTION') return reject('INVALID_REQUEST');
                if(evidence && !matchesIntent(attempt,evidence)) {
                    await attempts.update({id:attempt.id},{state:'REVIEW_REQUIRED'});
                    return view({...attempt,state:'REVIEW_REQUIRED'});
                }
                if(evidence?.status!=='requires_confirmation') return view(attempt);
            }
            const expiry=credential?new Date(credential.expiresAt):rawToken?new Date(Date.now()+5*60*1000):null;
            const operation=await this.prepareOperation(tx,attempt,'CONFIRM',round,digest,expiry);
            await attempts.update({id:attempt.id},{state:'PROCESSING'});
            attempt.state='PROCESSING';
            return {attempt,operation,credential,rawToken,send:true};
        });
        return this.execute(ctx,prepared);
    }

    async status(ctx:RequestContext,attemptId:string) {
        if(!paymentEnabled()) return reject('DISABLED');
        if(!uuid.test(attemptId)) return reject('NOT_AVAILABLE');
        const session=await findLiveGuestSession(this.connection,ctx);
        if(!session) return reject('NOT_AVAILABLE');
        const attempt=await this.connection.getRepository(ctx,LocalPaymentAttempt).findOneBy({
            id:attemptId,sessionId:session.id,channel:ctx.channel.code,environment:'local',account:activePaymentAccount(),currency:'USD',
        });
        if(!attempt) return reject('NOT_AVAILABLE');
        const orderCode=await this.placedOrderCode(ctx,attempt);
        if(attempt.paymentId!=null && !orderCode) return reject('NOT_AVAILABLE');
        if(!orderCode && Date.now()-attempt.createdAt.getTime()>=24*60*60*1000) return reject('NOT_AVAILABLE');
        return {...view(attempt),orderCode};
    }

    private async placedOrderCode(ctx:RequestContext,attempt:LocalPaymentAttempt) {
        if(attempt.paymentId==null) return;
        const order=await this.orders.findOne(ctx,attempt.orderId,['customer','customer.user']);
        if(order && isRecentGuestOrder(order)) return order.code;
    }

    async checkout(ctx:RequestContext) {
        if(!paymentEnabled()) return {enabled:false,attempt:null,sandboxPublishableKey:null};
        const session=await findLiveGuestSession(this.connection,ctx);
        if(!session) return {enabled:false,attempt:null,sandboxPublishableKey:null};
        const attempts=this.connection.getRepository(ctx,LocalPaymentAttempt);
        const scope=this.owner(ctx);
        const attempt=scope && await attempts.findOne({
            where:scope,order:{createdAt:'DESC'},relations:{hold:{snapshot:true}},
        });
        if(!attempt || attempt.state==='SETTLED') {
            const recent=attempt??await attempts.findOne({
                where:{sessionId:session.id,channel:ctx.channel.code,environment:'local',account:activePaymentAccount(),currency:'USD',
                    state:'SETTLED',paymentId:Not(IsNull())},
                order:{createdAt:'DESC'},
            });
            const recentOrderAttemptId=recent && await this.placedOrderCode(ctx,recent)?recent.id:null;
            const enabled=newPaymentsAllowed(ctx.channel.code);
            return {enabled,attempt:null,recentOrderAttemptId,sandboxPublishableKey:enabled?sandboxPublishableKey():null};
        }
        const {itemsMinor,taxMinor,deliveryMinor,totalMinor,termsVersion}=attempt.hold.snapshot.basis;
        const pending=attempt.state==='PROCESSING' ? await this.connection.getRepository(ctx,LocalPaymentOperation)
            .findOne({where:[
                {attemptId:attempt.id,completedAt:IsNull(),kind:'CREATE'},
                {attemptId:attempt.id,completedAt:IsNull(),kind:'CONFIRM'},
            ],order:{createdAt:'DESC'}}) : null;
        return {enabled:true,sandboxPublishableKey:sandboxPublishableKey(),attempt:{...view(attempt),
            quote:{itemsMinor,taxMinor,deliveryMinor,totalMinor,termsVersion,
                confirmedUntil:attempt.hold.snapshot.expiresAt.toISOString()},
            pendingAction:pending?.kind==='CREATE'?'BEGIN':pending?.kind,pendingRound:pending?.round,
        }};
    }

    async fixture(ctx:RequestContext,attemptId:string,decision:MockDecision|'authenticate') {
        if(!mockEnabled() || !uuid.test(attemptId)) return {accepted:false};
        const scope=this.owner(ctx);
        if(!scope) return {accepted:false};
        const attempt=await this.connection.getRepository(ctx,LocalPaymentAttempt).findOneBy({id:attemptId,...scope});
        if(!attempt || attempt.closedAt || attempt.paymentId!=null || !attempt.reconcileAfter ||
            attempt.expiresAt.getTime()<=Date.now()) return {accepted:false};
        if(decision==='authenticate' && attempt.state==='REQUIRES_ACTION') {
            await this.provider.completeAuthentication(attemptId);
            return {accepted:true};
        }
        if(decision==='authenticate' || !['READY','PROCESSING'].includes(attempt.state)) return {accepted:false};
        return {accepted:true,credential:issueMockConfirmation(this.key,attempt.id,attempt.expiresAt.getTime(),decision)};
    }

    private async execute(ctx:RequestContext,prepared:Preparation) {
        if(!('operation' in prepared)) return prepared;
        const {attempt,operation,send,credential,rawToken}=prepared;
        try {
            const fact=await this.gateway.operation(attempt,operation.key) ??
                (send?await this.gateway.execute(attempt,operation,credential,rawToken):undefined);
            return fact?await this.apply(ctx,attempt.id,operation.key,fact):view(attempt);
        } catch {
            Logger.warn('Payment operation awaits recovery for '+attempt.id+' ('+operation.kind+')','LocalPayment');
            return view(attempt);
        }
    }

    private apply(ctx:RequestContext,attemptId:string,key:string,fact:IntentFact) {
        return this.connection.withTransaction(ctx,async tx=>{
            const owner=await this.lockOwner(tx,true);
            if(!owner) return reject('NOT_AVAILABLE');
            const attempts=this.connection.getRepository(tx,LocalPaymentAttempt);
            const attempt=await attempts.findOneBy({id:attemptId,...owner});
            const operations=this.connection.getRepository(tx,LocalPaymentOperation);
            const op=await operations.findOneBy({key,attemptId});
            if(!attempt || !op) return reject('NOT_AVAILABLE');
            if(op.completedAt || attempt.closedAt || attempt.paymentId!=null || !attempt.reconcileAfter) return view(attempt);
            const now=new Date();
            let state:AttemptState='REVIEW_REQUIRED';
            if(matchesIntent(attempt,fact)) {
                if(op.kind==='CONFIRM' && fact.status==='canceled') state='CANCELED';
                else if(await this.paymentValid(tx,attempt)) {
                    if(op.kind==='CREATE' && fact.status==='requires_payment_method') state='READY';
                    if(op.kind==='CONFIRM') {
                        if(fact.status==='requires_action') state='REQUIRES_ACTION';
                        if(fact.status==='requires_capture') state='REQUIRES_CAPTURE';
                        if(fact.status==='requires_payment_method') state='DECLINED';
                    }
                }
            }
            const intentId=state==='READY'?fact.id:attempt.intentId;
            const closedAt=state==='CANCELED'?now:null;
            await attempts.update({id:attempt.id},{state,intentId,closedAt});
            await operations.update({key},{completedAt:now});
            if(closedAt && (await this.inventory.cancel(tx,attempt.quoteVersion)).status!=='RELEASED') {
                throw Error('Canceled payment inventory could not be released');
            }
            return view({...attempt,state,intentId,closedAt},fact.client_secret);
        });
    }

    private owner(ctx:RequestContext) {
        const session=ctx.session;
        if(!guestCartAllowed(ctx) || !ctx.authorizedAsOwnerOnly || session?.activeOrderId==null ||
            session.expires.getTime()<=Date.now()) return;
        return {orderId:session.activeOrderId,sessionId:session.id,channel:ctx.channel.code};
    }

    private async lockOwner(ctx:RequestContext,allowPlaced=false) {
        const owner=this.owner(ctx);
        if(!owner) return;
        const order=await lockCartOrder(this.connection,ctx,owner.orderId);
        const session=await this.connection.getRepository(ctx,Session).findOneBy({id:owner.sessionId});
        if(!order || (!allowPlaced && !order.active) || !session || session.invalidated ||
            String(session.activeOrderId)!==String(order.id) || session.expires.getTime()<=Date.now()) return;
        return owner;
    }

    private hold(ctx:RequestContext,quoteVersion:string,orderId:ID) {
        return this.connection.getRepository(ctx,InventoryHold)
            .findOne({where:{quoteVersion,orderId},relations:{snapshot:true}});
    }

    private async paymentValid(ctx:RequestContext,attempt:LocalPaymentAttempt) {
        const hold=await this.hold(ctx,attempt.quoteVersion,attempt.orderId);
        return !attempt.closedAt && !!attempt.reconcileAfter && attempt.state!=='REVIEW_REQUIRED' &&
            attempt.currency==='USD' && attempt.environment==='local' &&
            attempt.account===activePaymentAccount() && attempt.expiresAt.getTime()>Date.now() &&
            !!hold && String(hold.sessionId)===String(attempt.sessionId) && hold.snapshot.basis.currency==='USD' &&
            hold.snapshot.basis.totalMinor===String(attempt.amountMinor) &&
            !await this.operation(ctx,attempt,'CANCEL',0) && await this.inventory.validForPayment(ctx,hold);
    }

    private operation(ctx:RequestContext,attempt:LocalPaymentAttempt,kind:OperationKind,round:number) {
        return this.connection.getRepository(ctx,LocalPaymentOperation).findOneBy({attemptId:attempt.id,kind,round});
    }

    private async prepareOperation(ctx:RequestContext,attempt:LocalPaymentAttempt,kind:OperationKind,round:number,
        credentialDigest:string|null=null,credentialExpiresAt:Date|null=null) {
        const repo=this.connection.getRepository(ctx,LocalPaymentOperation);
        const operation=repo.create({key:paymentOperationKey(attempt.id,kind,round),attemptId:attempt.id,kind,round,
            credentialDigest,credentialExpiresAt,createdAt:new Date(),completedAt:null});
        await repo.insert(operation);
        return operation;
    }
}
