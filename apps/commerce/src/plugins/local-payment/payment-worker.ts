import {Injectable} from '@nestjs/common';
import {Logger,RequestContextService,ScheduledTask,TransactionalConnection,type Order,type RequestContext} from '@vendure/core';
import {In,IsNull,LessThanOrEqual,Not} from 'typeorm';
import {lockCartOrder} from '../guest-cart/cart-scope';
import {InventoryHold} from '../local-inventory/inventory-hold';
import {InventoryHoldService} from '../local-inventory/inventory-hold-service';
import {NativePaymentProjection} from './native-payment';
import {PaymentGateway} from './payment-gateway';
import {LocalPaymentAttempt,LocalPaymentOperation,matchesIntent,paymentOperationKey,type AttemptState,type IntentFact} from './payment-records';
import {activePaymentAccount,paymentWorkerActive,sandboxEnabled} from './payment-runtime';
import {StripeWebhookReceipt} from './webhook-receipt';

import {localSalesContexts} from '../../fixtures/m1-catalog';
const batchSize=50;
const retryMs=4_000;
const reviewRetryMs=15*60*1000;
const unmatchedMs=24*60*60*1000;
const waitingStatuses=new Set(['requires_payment_method','requires_action','requires_confirmation','processing']);
type Dispatch={attempt:LocalPaymentAttempt;operation:LocalPaymentOperation};

export function paymentWorkerEnabled() {
    return paymentWorkerActive();
}

export const reconcileLocalPayments=new ScheduledTask({
    id:'reconcile-local-payments',
    description:'Reconcile local payment attempts and verified payment notifications',
    schedule:'*/5 * * * * *',
    execute:({injector})=>injector.get(LocalPaymentWorker).run(),
});

@Injectable()
export class LocalPaymentWorker {
    constructor(private readonly connection:TransactionalConnection,private readonly contexts:RequestContextService,
        private readonly inventory:InventoryHoldService,private readonly provider:PaymentGateway,
        private readonly native:NativePaymentProjection) {}

    async run() {
        if(!paymentWorkerActive()) return {checked:0};
        let checked=0;
        for(const ctx of await localSalesContexts(this.contexts)) checked+=await this.reconcileChannel(ctx);
        return {checked};
    }

    private async reconcileChannel(ctx:RequestContext) {
        const channel=ctx.channel.code;
        const account=activePaymentAccount();
        await this.wakeFromPendingReceipts(ctx,account);
        const attempts=this.connection.getRepository(ctx,LocalPaymentAttempt);
        const due=await attempts.find({where:{channel,environment:'local',account,closedAt:IsNull(),
            reconcileAfter:LessThanOrEqual(new Date())},order:{reconcileAfter:'ASC',id:'ASC'},take:batchSize});
        for(const attempt of due) {
            try {
                const dispatch=await this.reconcile(ctx,attempt);
                if(dispatch && await this.provider.execute(dispatch.attempt,dispatch.operation)) {
                    await this.reconcile(ctx,attempt,true);
                }
            } catch {
                // Record only the safe attempt ID. A failed transaction leaves the evidence available for retry.
                await attempts.update({id:attempt.id,closedAt:IsNull(),reconcileAfter:LessThanOrEqual(new Date())},
                    {reconcileAfter:new Date(Date.now()+retryMs)});
                Logger.warn('Payment reconciliation will retry for '+attempt.id,'LocalPaymentWorker');
            }
        }
        await this.acknowledgeLateReceipts(ctx);
        return due.length;
    }

    private async wakeFromPendingReceipts(ctx:RequestContext,account:string) {
        const pending=await this.connection.getRepository(ctx,StripeWebhookReceipt).find({
            where:{environment:'local',account,state:'PENDING',refundId:IsNull(),intentId:Not(IsNull())},
            take:batchSize,
        });
        if(!pending.length) return;
        const intentIds=[...new Set(pending.map(row=>row.intentId).filter((v):v is string=>Boolean(v)))];
        if(intentIds.length) {
            await this.connection.getRepository(ctx,LocalPaymentAttempt).update(
                {environment:'local',account,channel:ctx.channel.code,closedAt:IsNull(),intentId:In(intentIds),reconcileAfter:Not(IsNull())},
                {reconcileAfter:new Date()},
            );
        }
    }

    private async reconcile(ctx:RequestContext,candidate:LocalPaymentAttempt,afterDispatch=false):Promise<Dispatch|undefined> {
        // Read outside the order lock. For expired Stripe attempts an unavailable
        // provider is an inconclusive result, including after an application restart.
        const observation=await this.provider.observe(candidate).catch(error=>{
            if(!sandboxEnabled() || candidate.expiresAt.getTime()>Date.now()) throw error;
            return {fact:undefined,operations:new Map<string,IntentFact|undefined>(),absentAfterExpiry:false};
        });
        return this.connection.withTransaction(ctx,async tx=>{
            const order=await lockCartOrder(this.connection,tx,candidate.orderId);
            const attempts=this.connection.getRepository(tx,LocalPaymentAttempt);
            const attempt=await attempts.findOneBy({id:candidate.id});
            if(!attempt || attempt.closedAt || !attempt.reconcileAfter ||
                (!afterDispatch && attempt.reconcileAfter.getTime()>Date.now())) return;
            const now=new Date();
            await attempts.update({id:attempt.id},{reconcileAfter:new Date(now.getTime()+retryMs)});
            const hold=await this.connection.getRepository(tx,InventoryHold).findOne({
                where:{quoteVersion:attempt.quoteVersion,orderId:attempt.orderId},relations:{snapshot:true},
            });
            const {fact}=observation;
            if(!order || !hold || !this.boundHold(tx,attempt,hold) || fact===null || (fact && !matchesIntent(attempt,fact))) {
                return this.quarantine(tx,attempt);
            }
            if(fact && !attempt.intentId) {
                attempt.intentId=fact.id;
                await attempts.update({id:attempt.id},{intentId:fact.id});
            }
            const expired=attempt.expiresAt.getTime()<=now.getTime() || hold.expiresAt.getTime()<=now.getTime();

            if(!fact) {
                if(expired && observation.absentAfterExpiry) {
                    const completed=await this.connection.getRepository(tx,LocalPaymentOperation)
                        .existsBy({attemptId:attempt.id,completedAt:LessThanOrEqual(now)});
                    if(attempt.intentId || attempt.paymentId!=null || completed) return this.quarantine(tx,attempt);
                    await this.finishCancellation(tx,attempt,hold,order,now);
                } else if(expired && sandboxEnabled()) {
                    await this.awaitProviderReview(tx,attempt,now);
                    await this.receipts(tx,attempt,now,true);
                }
                return;
            }
            const checkout=await this.recoverCheckoutOperations(tx,attempt,observation.operations,now);
            if(!checkout) return; // A newer checkout response committed while the worker was reading.
            const {incomplete,confirmed}=checkout;
            const {status,amount_capturable:capturable,amount_received:received}=fact;
            if(status==='succeeded') {
                if(received!==attempt.amountMinor || capturable!==0 || !await this.canProjectSettlement(tx,attempt,hold,order)) {
                    return this.quarantine(tx,attempt);
                }
                await this.authorize(tx,attempt);
                await this.native.settle(tx,attempt);
                await this.close(tx,attempt,now,'SETTLED');
            } else if(status==='canceled') {
                if(received!==0 || capturable!==0) return this.quarantine(tx,attempt);
                if(await this.finishCancellation(tx,attempt,hold,order,now)) await this.receipts(tx,attempt,now);
                return;
            } else if(status==='requires_capture') {
                if(capturable!==attempt.amountMinor || received!==0) return this.quarantine(tx,attempt);
                if(!await this.inventory.allocationIntact(tx,hold,false)) return this.quarantine(tx,attempt);
                const cancelClaim=await this.operation(tx,attempt,'CANCEL');
                if(cancelClaim || expired || !await this.captureAllowed(tx,attempt,hold,order)) {
                    return {attempt,operation:cancelClaim??await this.claim(tx,attempt,'CANCEL',now)};
                }
                await this.authorize(tx,attempt);
                return {attempt,operation:await this.claim(tx,attempt,'CAPTURE',now)};
            } else {
                if(!waitingStatuses.has(status) || capturable!==0 || received!==0) return this.quarantine(tx,attempt);
                if(status==='processing' && expired && sandboxEnabled()) {
                    await this.awaitProviderReview(tx,attempt,now);
                    await this.receipts(tx,attempt,now);
                    return;
                }
                // Processing is indeterminate. Only a known cancellable provider state can release a hold.
                if((expired || (status==='requires_payment_method' && confirmed)) && status!=='processing') {
                    return {attempt,operation:await this.claim(tx,attempt,'CANCEL',now)};
                }
                const state:AttemptState=status==='processing' || incomplete?'PROCESSING':
                    status==='requires_payment_method'?'READY':'REQUIRES_ACTION';
                await attempts.update({id:attempt.id},{state});
            }
            await this.receipts(tx,attempt,now);
        });
    }

    private boundHold(ctx:RequestContext,attempt:LocalPaymentAttempt,hold:InventoryHold) {
        const {basis}=hold.snapshot;
        return attempt.environment==='local' && attempt.account===activePaymentAccount() && attempt.channel===ctx.channel.code &&
            attempt.currency==='USD' && String(attempt.sessionId)===String(hold.sessionId) &&
            basis.environment===attempt.environment && basis.channel===attempt.channel && basis.currency===attempt.currency &&
            basis.totalMinor===String(attempt.amountMinor) && basis.lines.length===1;
    }

    private captureAllowed(ctx:RequestContext,attempt:LocalPaymentAttempt,hold:InventoryHold,order:Order) {
        const authorized=attempt.paymentId!=null;
        if(authorized?(order.active || order.state!=='PaymentAuthorized'):(!order.active || order.state!=='ArrangingPayment')) {
            return false;
        }
        return this.inventory.validForPayment(ctx,hold,authorized);
    }

    private async canProjectSettlement(ctx:RequestContext,attempt:LocalPaymentAttempt,hold:InventoryHold,order:Order) {
        if(attempt.paymentId!=null && !order.active && order.state==='PaymentAuthorized' &&
            await this.operation(ctx,attempt,'CAPTURE')) {
            // A verified capture may arrive after the deadline; the durable permission and allocation must still exist.
            return this.inventory.allocationIntact(ctx,hold);
        }
        return this.captureAllowed(ctx,attempt,hold,order);
    }

    private async authorize(ctx:RequestContext,attempt:LocalPaymentAttempt) {
        if(attempt.paymentId!=null) return;
        const payment=await this.native.authorize(ctx,attempt);
        attempt.paymentId=payment.id;
        await this.connection.getRepository(ctx,LocalPaymentAttempt).update({id:attempt.id},{paymentId:payment.id});
    }

    private async finishCancellation(ctx:RequestContext,attempt:LocalPaymentAttempt,hold:InventoryHold,order:Order,now:Date) {
        if(!await this.inventory.allocationIntact(ctx,hold,false)) {
            await this.quarantine(ctx,attempt);
            return false;
        }
        const placed=attempt.paymentId!=null && !order.active && order.state==='PaymentAuthorized';
        if(!placed && (!order.active || order.state!=='ArrangingPayment')) {
            await this.quarantine(ctx,attempt);
            return false;
        }
        const reason=hold.expiresAt.getTime()<=now.getTime()?'EXPIRED':'CANCELLED';
        if(placed) await this.native.cancel(ctx,attempt);
        await this.close(ctx,attempt,now,'CANCELED');
        const release=await this.inventory.releaseCanceledPayment(ctx,hold,reason,
            placed?()=>this.native.cancelPlacedOrder(ctx,attempt):undefined);
        if(release.status!=='RELEASED') throw Error('Verified cancellation was not released');
        return true;
    }

    private async recoverCheckoutOperations(ctx:RequestContext,attempt:LocalPaymentAttempt,
        observed:ReadonlyMap<string,IntentFact|undefined>,now:Date) {
        const operations=this.connection.getRepository(ctx,LocalPaymentOperation);
        const checkout=await operations.findBy([
            {attemptId:attempt.id,kind:'CREATE'}, {attemptId:attempt.id,kind:'CONFIRM'},
        ]);
        let incomplete=false;
        let confirmed=false;
        for(const operation of checkout) {
            const fact=observed.get(operation.key);
            if(!fact || !matchesIntent(attempt,fact)) {
                if(operation.completedAt) return;
                incomplete=true;
            } else {
                if(!operation.completedAt) await operations.update({key:operation.key},{completedAt:now});
                if(operation.kind==='CONFIRM') confirmed=true;
            }
        }
        return {incomplete,confirmed};
    }

    private operation(ctx:RequestContext,attempt:LocalPaymentAttempt,kind:'CAPTURE'|'CANCEL') {
        return this.connection.getRepository(ctx,LocalPaymentOperation).findOneBy({attemptId:attempt.id,kind,round:0});
    }

    private async claim(ctx:RequestContext,attempt:LocalPaymentAttempt,kind:'CAPTURE'|'CANCEL',now:Date) {
        const repo=this.connection.getRepository(ctx,LocalPaymentOperation);
        const existing=await this.operation(ctx,attempt,kind);
        if(existing) return existing;
        const op=repo.create({key:paymentOperationKey(attempt.id,kind,0),attemptId:attempt.id,kind,round:0,
            createdAt:now,completedAt:null,credentialDigest:null,credentialExpiresAt:null});
        await repo.insert(op);
        await this.connection.getRepository(ctx,LocalPaymentAttempt).update({id:attempt.id},{state:'PROCESSING'});
        return op;
    }

    private async close(ctx:RequestContext,attempt:LocalPaymentAttempt,now:Date,state:'SETTLED'|'CANCELED') {
        await this.connection.getRepository(ctx,LocalPaymentAttempt).update({id:attempt.id},
            {state,closedAt:now,reconcileAfter:null});
        await this.connection.getRepository(ctx,LocalPaymentOperation).update({attemptId:attempt.id,completedAt:IsNull()},
            {completedAt:now});
    }

    private async quarantine(ctx:RequestContext,attempt:LocalPaymentAttempt) {
        await this.connection.getRepository(ctx,LocalPaymentAttempt).update({id:attempt.id},
            {state:'REVIEW_REQUIRED',reconcileAfter:null});
        await this.receipts(ctx,attempt,new Date(),true);
        return undefined;
    }

    private async awaitProviderReview(ctx:RequestContext,attempt:LocalPaymentAttempt,now:Date) {
        await this.connection.getRepository(ctx,LocalPaymentAttempt).update({id:attempt.id},{
            state:'REVIEW_REQUIRED',reconcileAfter:new Date(now.getTime()+reviewRetryMs),
        });
        if(attempt.state!=='REVIEW_REQUIRED') {
            Logger.warn('Payment result unverified; stock retained for attempt '+attempt.id,'LocalPaymentWorker');
        }
    }

    private async receipts(ctx:RequestContext,attempt:LocalPaymentAttempt,cutoff:Date,review=false) {
        if(!attempt.intentId) return;
        await this.connection.getRepository(ctx,StripeWebhookReceipt).update({
            environment:attempt.environment,account:attempt.account,intentId:attempt.intentId,refundId:IsNull(),
            state:'PENDING',receivedAt:LessThanOrEqual(cutoff),
        },review?{state:'QUARANTINED',reason:'PAYMENT_REVIEW'}:{state:'PROCESSED'});
    }

    private async acknowledgeLateReceipts(ctx:RequestContext) {
        // Closed and quarantined attempts retain their outcome for late/reordered notifications.
        const receipts=this.connection.getRepository(ctx,StripeWebhookReceipt);
        await receipts.query(`UPDATE stripe_webhook_receipt AS notice
            SET state=CASE WHEN attempt.state='REVIEW_REQUIRED' THEN 'QUARANTINED' ELSE 'PROCESSED' END,
                reason=CASE WHEN attempt.state='REVIEW_REQUIRED' THEN 'PAYMENT_REVIEW' ELSE NULL END
            FROM local_payment_attempt AS attempt
            WHERE notice.state='PENDING' AND notice."refundId" IS NULL
              AND notice.environment=attempt.environment AND notice.account=attempt.account
              AND notice."intentId"=attempt."intentId"
              AND (attempt."closedAt" IS NOT NULL OR attempt."reconcileAfter" IS NULL)`);
        await receipts.query(`UPDATE stripe_webhook_receipt AS notice SET state='QUARANTINED',reason='UNKNOWN_INTENT'
            WHERE notice.state='PENDING' AND notice."refundId" IS NULL AND notice."receivedAt"<=$1
              AND NOT EXISTS (SELECT 1 FROM local_payment_attempt AS attempt
                WHERE notice.environment=attempt.environment AND notice.account=attempt.account
                  AND notice."intentId"=attempt."intentId")`,[new Date(Date.now()-unmatchedMs)]);
    }
}
