import {Injectable} from '@nestjs/common';
import {TransactionalConnection,type RequestContext} from '@vendure/core';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {IsNull} from 'typeorm';
import {fixtureAccount} from '../market/policy';
import {LocalPaymentAttempt,LocalPaymentOperation,MockIntentEvent,matchesIntent,paymentOperationKey,
    type IntentFact,type IntentStatus} from './payment-records';

export const mockAccount=fixtureAccount;
export const mockEnabled=()=>process.env.APP_ENV==='local' && process.env.PAYMENT_MODE==='mock' &&
    process.env.DB_HOST==='db' && process.env.DB_NAME==='commerce_p1_mock';

const decisions={
    authorize:'requires_capture',action:'requires_action',decline:'requires_payment_method',cancel:'canceled',
} as const;
export type MockDecision=keyof typeof decisions;
const tokenLifetimeMs=5*60*1000;
const cancelableStatuses:readonly IntentStatus[]=['requires_payment_method','requires_capture','requires_confirmation','requires_action'];

function proof(key:Buffer,attemptId:string,body:string) {
    return createHmac('sha256',key).update(JSON.stringify(['local-payment-fixture',attemptId,body])).digest('hex');
}

export function issueMockConfirmation(key:Buffer,attemptId:string,expiresAt:number,decision:MockDecision) {
    const body=`mock-v1.${decision}.${expiresAt}`;
    return body+'.'+proof(key,attemptId,body);
}

export function readMockConfirmation(key:Buffer,attemptId:string,token:string,now=Date.now()) {
    const match=/^mock-v1\.(authorize|action|decline|cancel)\.([0-9]{13})\.([a-f0-9]{64})$/.exec(token);
    if(!match) return;
    const [,decision,expiry,signature]=match;
    const expiresAt=Number(expiry);
    const body=token.slice(0,-65);
    if(expiresAt<=now || expiresAt>now+tokenLifetimeMs ||
        !timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(proof(key,attemptId,body),'hex'))) return;
    return {decision:decision as MockDecision,expiresAt};
}

function withAmounts(fact:IntentFact,status:IntentStatus) {
    return {...fact,status,amount_capturable:status==='requires_capture'?fact.amount:0,
        amount_received:status==='succeeded'?fact.amount:0};
}

function providerFact(fact:IntentFact|undefined) {
    if(!fact) return;
    // M1-07 did not store separate amounts. Its mock always authorized the full amount and never captured.
    if(fact.amount_capturable===undefined && fact.amount_received===undefined &&
        (fact.status==='canceled' || cancelableStatuses.includes(fact.status))) {
        return withAmounts(fact,fact.status);
    }
    return {...fact,amount_capturable:fact.amount_capturable??NaN,amount_received:fact.amount_received??NaN};
}

@Injectable()
export class MockIntentProvider {
    constructor(private readonly connection:TransactionalConnection) {}

    async operation(key:string) {
        return providerFact((await this.connection.getRepository(MockIntentEvent).findOneBy({key}))?.result);
    }

    async current(attemptId:string) {
        return providerFact((await this.connection.getRepository(MockIntentEvent)
            .findOne({where:{attemptId},order:{sequence:'DESC'}}))?.result);
    }

    // A single provider-side observation for the worker. Only this fixture can prove
    // that CREATE was never accepted: it shares the lock and expiry check with execute().
    async observe(attempt:LocalPaymentAttempt) {
        return this.connection.withTransaction(async ctx=>{
            const events=await this.lock(ctx,attempt.id);
            const history=await events.find({where:{attemptId:attempt.id},order:{sequence:'DESC'}});
            const operations=new Map(history.map(event=>[event.key,providerFact(event.result)]));
            const latest=history[0];
            const checkedAt=new Date();
            return {
                fact:latest ? operations.get(latest.key) ?? null : undefined,
                operations,
                absentAfterExpiry:!latest && checkedAt >= attempt.expiresAt,
            };
        });
    }

    // An expired credential may be replaced only with authoritative proof that the fixture
    // did not execute this operation. The same lock serializes that decision with dispatch.
    async notSubmitted(ctx:RequestContext,attemptId:string,key:string) {
        return !await (await this.lock(ctx,attemptId)).existsBy({key});
    }

    async execute(attempt:LocalPaymentAttempt,operation:LocalPaymentOperation,credential?:ReturnType<typeof readMockConfirmation>) {
        if(!mockEnabled()) throw Error('Local payment fixture disabled');
        const {kind,key,round}=operation;
        const validRound=kind==='CONFIRM' ? round===1 || round===2 : round===0;
        if(operation.attemptId!==attempt.id || !validRound || key!==paymentOperationKey(attempt.id,kind,round)) return;
        // This independent transaction models provider acceptance before commerce records the response.
        return this.connection.withTransaction(async ctx=>{
            const events=await this.lock(ctx,attempt.id);
            const replay=await events.findOneBy({key});
            if(replay) return replay.attemptId===attempt.id ? providerFact(replay.result) : undefined;
            if(kind!=='CANCEL' && attempt.expiresAt.getTime()<=Date.now()) return;
            const latest=await events.findOne({where:{attemptId:attempt.id},order:{sequence:'DESC'}});
            if(kind==='CREATE' && !latest) {
                const result={id:'mock_pi_'+attempt.id,attemptId:attempt.id,amount:attempt.amountMinor,
                    currency:'usd',account:mockAccount,livemode:false,confirmation_method:'manual',capture_method:'manual',
                    payment_method_types:['card'],status:'requires_payment_method',amount_capturable:0,amount_received:0} satisfies IntentFact;
                await events.insert({key,attemptId:attempt.id,sequence:0,result});
                return result;
            }
            if(!latest || latest.result.id!==attempt.intentId) return;
            if(kind==='CAPTURE' || kind==='CANCEL') {
                const fact=providerFact(latest.result);
                if(!fact || !matchesIntent(attempt,fact) || attempt.account!==mockAccount ||
                    attempt.environment!=='local' || attempt.currency!=='USD' ||
                    !Number.isSafeInteger(fact.amount) || fact.amount<=0 || fact.amount_received!==0) return;
                const operations=this.connection.getRepository(ctx,LocalPaymentOperation);
                if(!await operations.existsBy({key,attemptId:attempt.id,kind,round,completedAt:IsNull()})) return;
                const live=await this.connection.getRepository(ctx,LocalPaymentAttempt).findOneBy({id:attempt.id});
                if(!live || live.closedAt || !live.reconcileAfter || !matchesIntent(live,fact)) return;
                if(kind==='CAPTURE') {
                    if(live.paymentId==null || live.expiresAt.getTime()<=Date.now() ||
                        fact.status!=='requires_capture' || fact.amount_capturable!==fact.amount) return;
                    // A capture prepared before cancellation must not overtake a newer durable cancel claim.
                    if(await operations.existsBy({attemptId:attempt.id,kind:'CANCEL',round:0})) return;
                } else if(!cancelableStatuses.includes(fact.status)) {
                    return;
                }
                const status=kind==='CAPTURE'?'succeeded':'canceled';
                const result=withAmounts(fact,status);
                await events.insert({key,attemptId:attempt.id,sequence:latest.sequence+1,result});
                return result;
            }
            if(kind!=='CONFIRM') return;
            let status:IntentStatus;
            if(round===1 && latest.sequence===0 && credential && credential.expiresAt>Date.now()) {
                status=decisions[credential.decision];
            } else if(round===2 && latest.result.status==='requires_confirmation') {
                status='requires_capture';
            } else return;
            const result=withAmounts(latest.result,status);
            await events.insert({key,attemptId:attempt.id,sequence:round*2-1,result});
            return result;
        });
    }

    // Test harness seam for the provider-side authentication transition. No GraphQL resolver calls it.
    async completeAuthentication(attemptId:string) {
        if(!mockEnabled()) throw Error('Local payment fixture disabled');
        return this.connection.withTransaction(async ctx=>{
            const events=await this.lock(ctx,attemptId);
            const latest=await events.findOne({where:{attemptId},order:{sequence:'DESC'}});
            if(latest?.result.status!=='requires_action') return;
            await events.insert({key:'mock-action-'+attemptId,attemptId,sequence:2,
                result:withAmounts(latest.result,'requires_confirmation')});
        });
    }

    private async lock(ctx:RequestContext,attemptId:string) {
        const events=this.connection.getRepository(ctx,MockIntentEvent);
        await events.query('SELECT pg_advisory_xact_lock(hashtext($1))',['local-mock-intent:'+attemptId]);
        return events;
    }
}
