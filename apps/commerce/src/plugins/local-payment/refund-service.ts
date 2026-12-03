import {Injectable} from '@nestjs/common';
import {ForbiddenError,Order,Payment,Permission,Refund,TransactionalConnection,type ID,
    type RequestContext} from '@vendure/core';
import {randomUUID} from 'node:crypto';
import {NativePaymentProjection} from './native-payment';
import {LocalPaymentAttempt} from './payment-records';
import {activePaymentAccount,paymentEnabled} from './payment-runtime';
import {buildRefundRequestDigest,computeRefundCapacity,LocalRefundCorrection,LocalRefundRequest,normalizeRefundLines,
    refundOperationKey,requestLocalRefund,type LocalRefundLine} from './refund-records';

const refundableOrderStates=new Set([
    'PaymentSettled','PartiallyShipped','Shipped','PartiallyDelivered','Delivered',
]);
const clientKeyPattern=/^[A-Za-z0-9_-]{8,64}$/;

export interface RequestLocalRefundInput {
    paymentId:ID;
    clientRequestId:string;
    amountMinor:number;
    reason:string;
    shippingMinor?:number|null;
    lines?:ReadonlyArray<{orderLineId:ID; quantity:number}>|null;
}

type PaymentRefundSummary={
    paymentId:string;
    intentId:string;
    currency:'USD';
    capturedMinor:number;
    settledMinor:number;
    pendingMinor:number;
    refundableMinor:number;
    requests:Array<{
        id:string;
        clientRequestId:string;
        operationKey:string;
        refundId:string;
        nativeState:string;
        state:LocalRefundRequest['state'];
        amountMinor:number;
        shippingMinor:number;
        reason:string;
        lines:LocalRefundLine[];
        providerRefundId:string|null;
        providerStatus:string|null;
        failureReason:string|null;
        createdAt:string;
        corrections:Array<{
            id:string;
            providerRefundId:string;
            previousStatus:string;
            observedStatus:string;
            reason:string;
            detectedAt:string;
        }>;
    }>;
};

type RequestRefundStatus='CREATED'|'EXISTING'|'EXCEEDS_REFUNDABLE'|'CONFLICT'|
    'INVALID_REQUEST'|'NOT_AVAILABLE'|'DISABLED';

type RequestRefundOutcome={
    status:RequestRefundStatus;
    message?:string;
    request?:PaymentRefundSummary['requests'][number];
    payment?:PaymentRefundSummary;
};

class RollbackRefundError extends Error {
    constructor(readonly result:RequestRefundOutcome) {
        super(result.message ?? result.status);
    }
}

@Injectable()
export class LocalRefundService {
    constructor(private readonly connection:TransactionalConnection,private readonly native:NativePaymentProjection) {}

    async orderSummary(ctx:RequestContext,orderId:ID) {
        this.assertAuthorized(ctx);
        if(ctx.channel.code==='__default_channel__') return null;
        const order=await this.connection.getRepository(ctx,Order).findOne({
            where:{id:orderId},
            relations:{channels:true,lines:{productVariant:true},payments:{refunds:{lines:true}}},
        });
        if(!order || !order.channels.some(channel=>String(channel.id)===String(ctx.channelId))) return null;

        const attempts=await this.connection.getRepository(ctx,LocalPaymentAttempt).find({
            where:{
                orderId:order.id,
                channel:ctx.channel.code,
                environment:'local',
                account:activePaymentAccount(),
                currency:'USD',
                state:'SETTLED',
            },
        });
        const attemptByPaymentId=new Map<string,LocalPaymentAttempt>();
        for(const attempt of attempts) {
            if(attempt.paymentId!=null) attemptByPaymentId.set(String(attempt.paymentId),attempt);
        }

        const allRequests=await this.connection.getRepository(ctx,LocalRefundRequest).find({
            where:{orderId:order.id,channel:ctx.channel.code},
            order:{createdAt:'ASC',id:'ASC'},
        });
        const allCorrections=allRequests.length ? await this.connection.getRepository(ctx,LocalRefundCorrection).find({
            where:{orderId:order.id},
            order:{detectedAt:'ASC',id:'ASC'},
        }) : [];
        const correctionsByRequest=new Map<string,LocalRefundCorrection[]>();
        for(const correction of allCorrections) {
            const list=correctionsByRequest.get(correction.requestId) ?? [];
            list.push(correction);
            correctionsByRequest.set(correction.requestId,list);
        }
        const requestsByPayment=new Map<string,LocalRefundRequest[]>();
        for(const req of allRequests) {
            const key=String(req.paymentId);
            const list=requestsByPayment.get(key) ?? [];
            list.push(req);
            requestsByPayment.set(key,list);
        }

        const refundedByLine=this.refundedLineQuantities(order);
        const lines=order.lines.map(line=>{
            const placedQuantity=line.orderPlacedQuantity;
            const refundedQuantity=refundedByLine.get(String(line.id)) ?? 0;
            return {
                orderLineId:String(line.id),
                sku:line.productVariant?.sku ?? '',
                name:line.productVariant?.name ?? 'Item',
                unitPriceWithTaxMinor:line.proratedUnitPriceWithTax,
                placedQuantity,
                refundedQuantity,
                remainingQuantity:Math.max(0,placedQuantity-refundedQuantity),
            };
        });

        const payments:PaymentRefundSummary[]=[];
        for(const payment of order.payments ?? []) {
            const attempt=attemptByPaymentId.get(String(payment.id));
            if(!attempt || payment.state!=='Settled' || payment.method!=='local-controlled-card' ||
                !attempt.intentId || payment.transactionId!==attempt.intentId || payment.amount!==attempt.amountMinor) {
                continue;
            }
            const reqs=requestsByPayment.get(String(payment.id)) ?? [];
            payments.push(this.toPaymentSummary(payment,attempt,payment.refunds ?? [],reqs,correctionsByRequest));
        }

        return {
            enabled:paymentEnabled(),
            orderId:String(order.id),
            orderCode:order.code,
            orderState:order.state,
            currency:order.currencyCode,
            shippingWithTaxMinor:order.shippingWithTax,
            lines,
            payments,
        };
    }

    async requestRefund(ctx:RequestContext,input:RequestLocalRefundInput):Promise<RequestRefundOutcome> {
        this.assertAuthorized(ctx);
        if(ctx.channel.code==='__default_channel__') {
            return {status:'NOT_AVAILABLE',message:'Refunds require a storefront sales channel.'};
        }
        if(!paymentEnabled()) {
            return {status:'DISABLED',message:'Controlled local refunds are disabled in this environment.'};
        }
        const paymentId=String(input.paymentId ?? '').trim();
        const clientRequestId=String(input.clientRequestId ?? '').trim();
        const reason=String(input.reason ?? '').trim();
        const amountMinor=input.amountMinor;
        const shippingMinor=input.shippingMinor ?? 0;
        let normalizedLines:LocalRefundLine[];
        try {
            if(!paymentId || !clientKeyPattern.test(clientRequestId)) {
                return {status:'INVALID_REQUEST',message:'Valid paymentId and clientRequestId are required.'};
            }
            if(!Number.isSafeInteger(amountMinor) || amountMinor<=0 || amountMinor>2147483647) {
                return {status:'INVALID_REQUEST',message:'Refund amount must be a positive integer in minor units.'};
            }
            if(!Number.isSafeInteger(shippingMinor) || shippingMinor<0 || shippingMinor>2147483647) {
                return {status:'INVALID_REQUEST',message:'Shipping amount must be a non-negative integer in minor units.'};
            }
            if(!reason || reason.length>200) {
                return {status:'INVALID_REQUEST',message:'Refund reason must be between 1 and 200 characters.'};
            }
            normalizedLines=normalizeRefundLines(input.lines);
        } catch(error) {
            return {status:'INVALID_REQUEST',message:error instanceof Error?error.message:'Invalid refund input.'};
        }

        try {
            return await this.connection.withTransaction(ctx,async tx=>{
                const payment=await this.connection.getRepository(tx,Payment).createQueryBuilder('payment')
                    .setLock('pessimistic_write')
                    .where('payment.id = :id',{id:paymentId})
                    .getOne();
                if(!payment || payment.state!=='Settled' || payment.method!=='local-controlled-card') {
                    return {status:'NOT_AVAILABLE',message:'Settled controlled payment was not found.'};
                }

                const attempt=await this.connection.getRepository(tx,LocalPaymentAttempt).findOneBy({paymentId:payment.id});
                if(!attempt || attempt.state!=='SETTLED' || attempt.environment!=='local' ||
                    attempt.account!==activePaymentAccount() || attempt.currency!=='USD' ||
                    attempt.channel!==ctx.channel.code || !attempt.intentId ||
                    attempt.intentId!==payment.transactionId || attempt.amountMinor!==payment.amount) {
                    return {status:'NOT_AVAILABLE',message:'Payment is not eligible in this channel.'};
                }

                const order=await this.connection.getRepository(tx,Order).findOne({
                    where:{id:attempt.orderId},
                    relations:{channels:true,lines:true,payments:{refunds:{lines:true}}},
                });
                if(!order || !order.channels.some(channel=>String(channel.id)===String(ctx.channelId)) ||
                    order.currencyCode!=='USD' || !refundableOrderStates.has(order.state)) {
                    return {status:'NOT_AVAILABLE',message:'Order is not eligible for refund in this channel.'};
                }

                const lockedPayment=order.payments.find(item=>String(item.id)===String(payment.id));
                const nativeRefunds=lockedPayment?.refunds ?? await this.connection.getRepository(tx,Refund).find({
                    where:{paymentId:payment.id},relations:{lines:true},
                });
                const existingRequests=await this.connection.getRepository(tx,LocalRefundRequest).find({
                    where:{paymentId:payment.id},
                    order:{createdAt:'ASC',id:'ASC'},
                });

                const requestDigest=buildRefundRequestDigest({
                    orderId:order.id,
                    paymentId:payment.id,
                    amountMinor,
                    currency:'USD',
                    shippingMinor,
                    reason,
                    lines:normalizedLines,
                });

                const existing=existingRequests.find(req=>req.clientRequestId===clientRequestId);
                if(existing) {
                    const summary=this.toPaymentSummary(payment,attempt,nativeRefunds,existingRequests);
                    if(existing.requestDigest!==requestDigest || existing.channel!==ctx.channel.code) {
                        return {
                            status:'CONFLICT',
                            message:'Request key already used with different refund parameters.',
                            payment:summary,
                        };
                    }
                    const existingRecord=summary.requests.find(req=>req.id===existing.id);
                    return {status:'EXISTING',request:existingRecord,payment:summary};
                }

                if(shippingMinor>order.shippingWithTax || shippingMinor>amountMinor) {
                    return {status:'INVALID_REQUEST',message:'Shipping refund exceeds refundable shipping or total amount.'};
                }
                const refundedByLine=this.refundedLineQuantities(order);
                for(const item of normalizedLines) {
                    const orderLine=order.lines.find(line=>String(line.id)===item.orderLineId);
                    if(!orderLine) {
                        return {status:'INVALID_REQUEST',message:'Referenced order line does not belong to this order.'};
                    }
                    const remaining=Math.max(0,orderLine.orderPlacedQuantity-(refundedByLine.get(item.orderLineId) ?? 0));
                    if(item.quantity>remaining) {
                        return {status:'INVALID_REQUEST',message:'Requested line quantity exceeds remaining refundable quantity.'};
                    }
                }

                const capacity=computeRefundCapacity(payment.amount,nativeRefunds,existingRequests);
                if(amountMinor>capacity.refundableMinor) {
                    return {
                        status:'EXCEEDS_REFUNDABLE',
                        message:'Requested amount exceeds remaining refundable balance.',
                        payment:this.toPaymentSummary(payment,attempt,nativeRefunds,existingRequests),
                    };
                }

                const requestId=randomUUID();
                const operationKey=refundOperationKey(requestId);
                let createdRefund:Refund;
                try {
                    createdRefund=await this.native.createPendingRefund(tx,{
                        orderId:order.id,
                        paymentId:payment.id,
                        intentId:attempt.intentId,
                        amountMinor,
                        currency:'USD',
                        channel:attempt.channel,
                        requestId,
                        operationKey,
                        reason,
                        shippingMinor,
                        lines:normalizedLines,
                    });
                } catch(error) {
                    throw new RollbackRefundError({
                        status:'INVALID_REQUEST',
                        message:error instanceof Error?error.message:'Native pending refund creation failed.',
                    });
                }

                const now=new Date();
                const requestRepo=this.connection.getRepository(tx,LocalRefundRequest);
                const entity=requestRepo.create({
                    id:requestId,
                    clientRequestId,
                    operationKey,
                    attemptId:attempt.id,
                    orderId:order.id,
                    paymentId:payment.id,
                    refundId:createdRefund.id,
                    channel:attempt.channel,
                    environment:'local',
                    account:attempt.account,
                    currency:'USD',
                    intentId:attempt.intentId,
                    amountMinor,
                    shippingMinor,
                    reason,
                    lines:normalizedLines,
                    requestDigest,
                    state:'PENDING',
                    providerRefundId:null,
                    providerStatus:null,
                    failureReason:null,
                    requestedByUserId:ctx.activeUserId!,
                    createdAt:now,
                    updatedAt:now,
                    reconcileAfter:now,
                    closedAt:null,
                });
                await requestRepo.insert(entity);

                const nextRefunds=[...nativeRefunds,createdRefund];
                const nextRequests=[...existingRequests,entity];
                const after=computeRefundCapacity(payment.amount,nextRefunds,nextRequests);
                if(after.pendingMinor!==capacity.pendingMinor+amountMinor ||
                    after.refundableMinor!==capacity.refundableMinor-amountMinor) {
                    throw new RollbackRefundError({
                        status:'INVALID_REQUEST',
                        message:'Refund reservation invariant check failed.',
                    });
                }

                const summary=this.toPaymentSummary(payment,attempt,nextRefunds,nextRequests);
                const record=summary.requests.find(req=>req.id===entity.id);
                return {status:'CREATED',request:record,payment:summary};
            });
        } catch(error) {
            if(error instanceof RollbackRefundError) return error.result;
            throw error;
        }
    }

    private assertAuthorized(ctx:RequestContext) {
        if(ctx.apiType!=='admin' || ctx.activeUserId==null) throw new ForbiddenError();
        const allowed=ctx.userHasPermissions([Permission.SuperAdmin]) ||
            ctx.userHasAllPermissions([Permission.ReadOrder,requestLocalRefund.Permission]);
        if(!allowed) throw new ForbiddenError();
    }

    private refundedLineQuantities(order:Order) {
        const totals=new Map<string,number>();
        for(const payment of order.payments ?? []) {
            for(const refund of payment.refunds ?? []) {
                if(refund.state==='Failed') continue;
                for(const line of refund.lines ?? []) {
                    const key=String(line.orderLineId);
                    totals.set(key,(totals.get(key) ?? 0)+line.quantity);
                }
            }
        }
        return totals;
    }

    private toPaymentSummary(
        payment:Payment,
        attempt:LocalPaymentAttempt,
        nativeRefunds:ReadonlyArray<Refund>,
        requests:ReadonlyArray<LocalRefundRequest>,
        correctionsByRequest:ReadonlyMap<string,LocalRefundCorrection[]>=new Map(),
    ):PaymentRefundSummary {
        const capacity=computeRefundCapacity(payment.amount,nativeRefunds,requests);
        const nativeById=new Map(nativeRefunds.map(refund=>[String(refund.id),refund]));
        return {
            paymentId:String(payment.id),
            intentId:attempt.intentId!,
            currency:'USD',
            ...capacity,
            requests:requests.map(req=>({
                id:req.id,
                clientRequestId:req.clientRequestId,
                operationKey:req.operationKey,
                refundId:String(req.refundId),
                nativeState:nativeById.get(String(req.refundId))?.state ?? 'Pending',
                state:req.state,
                amountMinor:req.amountMinor,
                shippingMinor:req.shippingMinor,
                reason:req.reason,
                lines:req.lines,
                providerRefundId:req.providerRefundId,
                providerStatus:req.providerStatus,
                failureReason:req.failureReason,
                createdAt:req.createdAt.toISOString(),
                corrections:(correctionsByRequest.get(req.id) ?? []).map(item=>({
                    id:item.id,
                    providerRefundId:item.providerRefundId,
                    previousStatus:item.previousStatus,
                    observedStatus:item.observedStatus,
                    reason:item.reason,
                    detectedAt:item.detectedAt.toISOString(),
                })),
            })),
        };
    }
}
