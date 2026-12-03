import {Injectable} from '@nestjs/common';
import {Logger,Order,Payment,Refund,RequestContextService,ScheduledTask,TransactionalConnection,User,
    type RequestContext} from '@vendure/core';
import {randomUUID} from 'node:crypto';
import {In,IsNull,LessThanOrEqual,Not} from 'typeorm';
import {NativePaymentProjection} from './native-payment';
import {RefundGateway} from './payment-gateway';
import {LocalPaymentAttempt} from './payment-records';
import {activePaymentAccount,refundWorkerActive,sandboxEnabled} from './payment-runtime';
import {LocalRefundCorrection,LocalRefundRequest,matchesRefundFact,type RefundFact} from './refund-records';
import {stripeRefundRetryMs} from './stripe-sandbox';
import {StripeWebhookReceipt} from './webhook-receipt';

import {localSalesContexts} from '../../fixtures/m1-catalog';
const batchSize=50;
const retryMs=4_000;
const reviewRetryMs=15*60*1000;
const unmatchedMs=24*60*60*1000;
const unverifiedRefund='Refund result unverified. Review the original Stripe payment and refund history before retrying.';

export function refundWorkerEnabled() {
    return refundWorkerActive();
}

export const reconcileLocalRefunds=new ScheduledTask({
    id:'reconcile-local-refunds',
    description:'Execute and reconcile local refund requests and verified refund notifications',
    schedule:'*/5 * * * * *',
    execute:({injector})=>injector.get(LocalRefundWorker).run(),
});

@Injectable()
export class LocalRefundWorker {
    constructor(
        private readonly connection:TransactionalConnection,
        private readonly contexts:RequestContextService,
        private readonly provider:RefundGateway,
        private readonly native:NativePaymentProjection,
    ) {}

    async run() {
        if(!refundWorkerActive()) return {checked:0};
        const owner=await this.connection.rawConnection.getRepository(User).findOneOrFail({
            where:{identifier:'local-owner'},
            relations:{roles:{channels:true}},
        });
        let checked=0;
        for(const ctx of await localSalesContexts(this.contexts,owner)) checked+=await this.reconcileChannel(ctx);
        return {checked};
    }

    private async reconcileChannel(ctx:RequestContext) {
        const account=activePaymentAccount();

        await this.wakeFromPendingReceipts(ctx,account);

        const requests=this.connection.getRepository(ctx,LocalRefundRequest);
        const due=await requests.find({
            where:{
                channel:ctx.channel.code,
                environment:'local',
                account,
                reconcileAfter:LessThanOrEqual(new Date()),
            },
            order:{reconcileAfter:'ASC',id:'ASC'},
            take:batchSize,
        });

        for(const candidate of due) {
            try {
                const dispatch=await this.reconcile(ctx,candidate);
                if(dispatch) {
                    await this.provider.execute(dispatch);
                    await this.reconcile(ctx,candidate,true);
                }
            } catch {
                await requests.update(
                    {id:candidate.id,reconcileAfter:LessThanOrEqual(new Date())},
                    {reconcileAfter:new Date(Date.now()+retryMs)},
                );
                Logger.warn('Refund reconciliation will retry for '+candidate.id,'LocalRefundWorker');
            }
        }

        await this.acknowledgeLateReceipts(ctx);
        return due.length;
    }

    private async wakeFromPendingReceipts(ctx:RequestContext,account:string) {
        const pending=await this.connection.getRepository(ctx,StripeWebhookReceipt).find({
            where:{
                environment:'local',
                account,
                state:'PENDING',
                refundId:Not(IsNull()),
            },
            take:batchSize,
        });
        if(!pending.length) return;
        const refundIds=[...new Set(pending.map(row=>row.refundId).filter((v):v is string=>Boolean(v)))];
        const intentIds=[...new Set(pending.map(row=>row.intentId).filter((v):v is string=>Boolean(v)))];
        const now=new Date();
        const requests=this.connection.getRepository(ctx,LocalRefundRequest);
        if(refundIds.length) {
            await requests.update(
                {environment:'local',account,channel:ctx.channel.code,providerRefundId:In(refundIds)},
                {reconcileAfter:now},
            );
        }
        if(intentIds.length) {
            await requests.update(
                {environment:'local',account,channel:ctx.channel.code,providerRefundId:IsNull(),intentId:In(intentIds),
                    state:Not('REVIEW_REQUIRED')},
                {reconcileAfter:now},
            );
        }
    }

    private async reconcile(
        ctx:RequestContext,
        candidate:LocalRefundRequest,
        afterDispatch=false,
    ):Promise<LocalRefundRequest|undefined> {
        // Read provider state outside the DB transaction and payment row lock.
        const sandbox=sandboxEnabled();
        const observation=await this.provider.observe(candidate).catch(error=>{
            if(!sandbox || candidate.providerRefundId ||
                (candidate.failureReason!==unverifiedRefund &&
                    Date.now()-candidate.createdAt.getTime()<stripeRefundRetryMs)) throw error;
            return null;
        });
        return this.connection.withTransaction(ctx,async tx=>{
            await this.connection.getRepository(tx,Payment).createQueryBuilder('payment')
                .setLock('pessimistic_write')
                .where('payment.id = :id',{id:candidate.paymentId})
                .getOne();

            const requests=this.connection.getRepository(tx,LocalRefundRequest);
            const req=await requests.findOneBy({id:candidate.id});
            if(!req || !req.reconcileAfter || (!afterDispatch && req.reconcileAfter.getTime()>Date.now())) {
                return;
            }
            const now=new Date();
            await requests.update({id:req.id},{reconcileAfter:new Date(now.getTime()+retryMs)});

            const attempt=await this.connection.getRepository(tx,LocalPaymentAttempt).findOneBy({id:req.attemptId});
            const payment=await this.connection.getRepository(tx,Payment).findOneBy({id:req.paymentId});
            const refund=await this.connection.getRepository(tx,Refund).findOneBy({id:req.refundId});
            const order=await this.connection.getRepository(tx,Order).findOne({
                where:{id:req.orderId},
                relations:{channels:true},
            });

            if(!attempt || !payment || !refund || !order ||
                !order.channels.some(ch=>String(ch.id)===String(ctx.channelId)) ||
                req.environment!=='local' || req.account!==activePaymentAccount() || req.channel!==tx.channel.code || req.currency!=='USD' ||
                attempt.state!=='SETTLED' || payment.state!=='Settled' || payment.method!=='local-controlled-card' ||
                attempt.intentId!==req.intentId || payment.transactionId!==req.intentId ||
                refund.total!==req.amountMinor || String(refund.paymentId)!==String(req.paymentId)) {
                return this.quarantine(tx,req,observation?.id,now);
            }

            if(!observation) {
                if(sandbox && refund.state==='Pending' && !req.providerRefundId &&
                    (req.state==='PENDING' || req.failureReason===unverifiedRefund) &&
                    (observation===null || now.getTime()-req.createdAt.getTime()>=stripeRefundRetryMs ||
                        req.failureReason===unverifiedRefund)) {
                    // Keep the native reservation and continue read-only checks. A partial list
                    // or an old operation key cannot authorize a replacement refund.
                    await requests.update({id:req.id},{
                        state:'REVIEW_REQUIRED',failureReason:unverifiedRefund,updatedAt:now,
                        reconcileAfter:new Date(now.getTime()+reviewRetryMs),
                    });
                    if(req.failureReason!==unverifiedRefund) {
                        Logger.warn('Refund result unverified; amount retained for request '+req.id,'LocalRefundWorker');
                    }
                    return;
                }
                if(req.state==='PENDING' && refund.state==='Pending' && !req.providerRefundId) {
                    return req;
                }
                return this.quarantine(tx,req,undefined,now);
            }

            if(!matchesRefundFact(req,observation)) {
                return this.quarantine(tx,req,observation.id,now);
            }

            if(observation.status==='pending' || observation.status==='requires_action') {
                if((req.state==='PENDING' || req.state==='SUBMITTED' || req.failureReason===unverifiedRefund) &&
                    refund.state==='Pending') {
                    await requests.update({id:req.id},{
                        state:'SUBMITTED',
                        providerRefundId:observation.id,
                        providerStatus:observation.status,
                        failureReason:null,
                        reconcileAfter:new Date(now.getTime()+retryMs),
                        updatedAt:now,
                    });
                } else {
                    await requests.update({id:req.id},{reconcileAfter:null,updatedAt:now});
                }
                await this.markReceipts(tx,observation.id,now,false);
                return;
            }

            if(observation.status==='succeeded') {
                if(req.state==='SETTLED' && refund.state==='Settled') {
                    await requests.update({id:req.id},{
                        providerRefundId:observation.id,
                        providerStatus:'succeeded',
                        reconcileAfter:null,
                        closedAt:req.closedAt ?? now,
                        updatedAt:now,
                    });
                    await this.markReceipts(tx,observation.id,now,false);
                    return;
                }
                if(req.state==='FAILED' || refund.state==='Failed') {
                    await this.recordCorrection(tx,req,observation,'failed','Provider refund succeeded after local failure',now);
                    await requests.update({id:req.id},{
                        state:'REVIEW_REQUIRED',
                        providerRefundId:observation.id,
                        providerStatus:'succeeded',
                        failureReason:'Provider refund succeeded after local failure',
                        reconcileAfter:null,
                        updatedAt:now,
                    });
                    await this.markReceipts(tx,observation.id,now,true);
                    return;
                }
                if(refund.state!=='Pending') {
                    return this.quarantine(tx,req,observation.id,now);
                }
                await this.native.settleRefund(tx,req,observation.id);
                await requests.update({id:req.id},{
                    state:'SETTLED',
                    providerRefundId:observation.id,
                    providerStatus:'succeeded',
                    failureReason:null,
                    closedAt:now,
                    reconcileAfter:null,
                    updatedAt:now,
                });
                await this.markReceipts(tx,observation.id,now,false);
                return;
            }

            // observation.status is 'failed' or 'canceled'
            if(req.state==='FAILED' && refund.state==='Failed') {
                await requests.update({id:req.id},{
                    providerRefundId:observation.id,
                    providerStatus:observation.status,
                    reconcileAfter:null,
                    closedAt:req.closedAt ?? now,
                    updatedAt:now,
                });
                await this.markReceipts(tx,observation.id,now,false);
                return;
            }
            if(req.state==='SETTLED' || refund.state==='Settled') {
                const reason=(observation.failure_reason ?? ('Late provider '+observation.status)).slice(0,200);
                await this.recordCorrection(tx,req,observation,'succeeded',reason,now);
                await requests.update({id:req.id},{
                    state:'REVIEW_REQUIRED',
                    providerRefundId:observation.id,
                    providerStatus:observation.status,
                    failureReason:reason,
                    reconcileAfter:null,
                    updatedAt:now,
                });
                await this.markReceipts(tx,observation.id,now,true);
                return;
            }
            if(refund.state!=='Pending') {
                return this.quarantine(tx,req,observation.id,now);
            }
            const failureReason=(observation.failure_reason ?? ('Provider refund '+observation.status)).slice(0,200);
            await this.native.failRefund(tx,req,observation.id);
            await requests.update({id:req.id},{
                state:'FAILED',
                providerRefundId:observation.id,
                providerStatus:observation.status,
                failureReason,
                closedAt:now,
                reconcileAfter:null,
                updatedAt:now,
            });
            await this.markReceipts(tx,observation.id,now,false);
        });
    }

    private async recordCorrection(
        ctx:RequestContext,
        req:LocalRefundRequest,
        observation:RefundFact,
        previousStatus:string,
        reason:string,
        now:Date,
    ) {
        await this.connection.getRepository(ctx,LocalRefundCorrection).createQueryBuilder()
            .insert()
            .values({
                id:randomUUID(),
                requestId:req.id,
                refundId:req.refundId,
                paymentId:req.paymentId,
                orderId:req.orderId,
                providerRefundId:observation.id,
                previousStatus,
                observedStatus:observation.status,
                reason:reason.slice(0,200),
                detectedAt:now,
            })
            .orIgnore()
            .execute();
    }

    private async quarantine(
        ctx:RequestContext,
        req:LocalRefundRequest,
        observedId:string|undefined,
        now:Date,
    ):Promise<undefined> {
        await this.connection.getRepository(ctx,LocalRefundRequest).update(
            {id:req.id},
            {state:'REVIEW_REQUIRED',reconcileAfter:null,updatedAt:now},
        );
        const receiptRefundId=req.providerRefundId ?? observedId;
        if(receiptRefundId) {
            await this.markReceipts(ctx,receiptRefundId,now,true);
        }
        return undefined;
    }

    private async markReceipts(ctx:RequestContext,providerRefundId:string,cutoff:Date,review:boolean) {
        await this.connection.getRepository(ctx,StripeWebhookReceipt).update(
            {
                environment:'local',
                account:activePaymentAccount(),
                refundId:providerRefundId,
                state:'PENDING',
                receivedAt:LessThanOrEqual(cutoff),
            },
            review?{state:'QUARANTINED',reason:'REFUND_REVIEW'}:{state:'PROCESSED'},
        );
    }

    private async acknowledgeLateReceipts(ctx:RequestContext) {
        const receipts=this.connection.getRepository(ctx,StripeWebhookReceipt);
        await receipts.query(`UPDATE stripe_webhook_receipt AS notice
            SET state=CASE WHEN req.state='REVIEW_REQUIRED' THEN 'QUARANTINED' ELSE 'PROCESSED' END,
                reason=CASE WHEN req.state='REVIEW_REQUIRED' THEN 'REFUND_REVIEW' ELSE NULL END
            FROM local_refund_request AS req
            WHERE notice.state='PENDING' AND notice."refundId" IS NOT NULL
              AND notice.environment=req.environment AND notice.account=req.account
              AND notice."refundId"=req."providerRefundId"
              AND (req."closedAt" IS NOT NULL OR req."reconcileAfter" IS NULL)`);
        await receipts.query(`UPDATE stripe_webhook_receipt AS notice SET state='QUARANTINED',reason='UNKNOWN_REFUND'
            WHERE notice.state='PENDING' AND notice."refundId" IS NOT NULL AND notice."receivedAt"<=$1
              AND NOT EXISTS (SELECT 1 FROM local_refund_request AS req
                WHERE notice.environment=req.environment AND notice.account=req.account
                  AND notice."refundId"=req."providerRefundId")`,[new Date(Date.now()-unmatchedMs)]);
    }
}
