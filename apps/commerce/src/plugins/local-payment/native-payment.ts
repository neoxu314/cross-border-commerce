import {Injectable,type INestApplicationContext} from '@nestjs/common';
import {defaultRefundProcess,LanguageCode,Order,OrderService,Payment,PaymentMethod,PaymentMethodEligibilityChecker,
    PaymentMethodHandler,PaymentMethodService,Refund,TransactionalConnection,type ID,
    type RequestContext} from '@vendure/core';
import {AsyncLocalStorage} from 'node:async_hooks';
import {projectPaymentOrder} from '../local-inventory/inventory-order-process';
import type {LocalPaymentAttempt} from './payment-records';
import {activePaymentAccount,paymentEnabled} from './payment-runtime';
import type {LocalRefundLine,LocalRefundRequest} from './refund-records';

const methodCode='local-controlled-card';
const closed='Native payment projection requires a verified local payment fact';
const refundClosed='Refunds require their controlled operation';
type Authority={
    action:'authorize'|'settle'|'cancel';
    orderId:ID;
    intentId:string;
    amountMinor:number;
    currency:LocalPaymentAttempt['currency'];
    channel:string;
    paymentId:ID|null;
}|{
    action:'refund';
    orderId:ID;
    paymentId:ID;
    intentId:string;
    amountMinor:number;
    currency:'USD';
    channel:string;
    requestId:string;
    operationKey:string;
    reason:string;
}|{
    action:'refund_settle'|'refund_fail';
    orderId:ID;
    paymentId:ID;
    refundId:ID;
    amountMinor:number;
    currency:'USD';
    channel:string;
    requestId:string;
    providerRefundId:string;
};
const projection=new AsyncLocalStorage<Authority>();

function authorized(
    ctx:RequestContext,
    order:Order,
    action:'authorize'|'settle'|'cancel'|'refund',
    method:PaymentMethod,
    payment?:Payment,
) {
    const fact=projection.getStore();
    if(!paymentEnabled() || !fact || fact.action==='refund_settle' || fact.action==='refund_fail' ||
        fact.action!==action || method.code!==methodCode ||
        String(order.id)!==String(fact.orderId) || order.currencyCode!==fact.currency ||
        ctx.channel.code!==fact.channel) return;
    if(fact.action==='refund') {
        if(!payment || String(payment.id)!==String(fact.paymentId) || payment.method!==methodCode ||
            payment.state!=='Settled' || payment.transactionId!==fact.intentId) return;
        return fact;
    }
    if(payment && (String(payment.id)!==String(fact.paymentId) || payment.method!==methodCode ||
        payment.transactionId!==fact.intentId || payment.amount!==fact.amountMinor)) return;
    return fact;
}

export const nativePaymentEligibility=new PaymentMethodEligibilityChecker({
    code:methodCode,
    description:[{languageCode:LanguageCode.en,value:'Requires a verified local payment authorization'}],
    args:{},
    check:(ctx,order,_args,method)=>!!authorized(ctx,order,'authorize',method),
});

export const nativePaymentHandler=new PaymentMethodHandler({
    code:methodCode,
    description:[{languageCode:LanguageCode.en,value:'Projects verified local card payment facts'}],
    args:{},
    createPayment(ctx,order,amount,_args,_metadata,method) {
        const fact=authorized(ctx,order,'authorize',method);
        if(!fact || amount!==fact.amountMinor || order.totalWithTax!==amount) throw Error(closed);
        return {state:'Authorized',amount,transactionId:fact.intentId};
    },
    settlePayment(ctx,order,payment,_args,method) {
        if(!authorized(ctx,order,'settle',method,payment)) throw Error(closed);
        return {success:true};
    },
    cancelPayment(ctx,order,payment,_args,method) {
        if(!authorized(ctx,order,'cancel',method,payment)) throw Error(closed);
        return {success:true};
    },
    createRefund(ctx,input,amount,order,payment,_args,method) {
        const fact=authorized(ctx,order,'refund',method,payment);
        if(!fact || fact.action!=='refund' || amount!==fact.amountMinor || input.reason!==fact.reason) {
            throw Error(refundClosed);
        }
        return {
            state:'Pending',
            metadata:{localRefundRequestId:fact.requestId,operationKey:fact.operationKey},
        };
    },
});

export const controlledRefundProcess:typeof defaultRefundProcess={
    transitions:{
        Pending:{to:['Pending','Settled','Failed']},
        Settled:{to:[]},
        Failed:{to:[]},
    },
    onTransitionStart(fromState,toState,{ctx,order,refund}) {
        const fact=projection.getStore();
        if(fromState==='Pending' && toState==='Pending' && fact?.action==='refund' && paymentEnabled() &&
            ctx.channel.code===fact.channel && String(order.id)===String(fact.orderId) &&
            String(refund.payment?.id ?? refund.paymentId)===String(fact.paymentId) &&
            refund.method===methodCode && refund.total===fact.amountMinor &&
            refund.metadata?.localRefundRequestId===fact.requestId) {
            return true;
        }
        const expectedAction=toState==='Settled'?'refund_settle':toState==='Failed'?'refund_fail':null;
        if(fromState==='Pending' && expectedAction && fact?.action===expectedAction && paymentEnabled() &&
            ctx.channel.code===fact.channel && String(order.id)===String(fact.orderId) &&
            String(refund.id)===String(fact.refundId) &&
            String(refund.payment?.id ?? refund.paymentId)===String(fact.paymentId) &&
            refund.method===methodCode && refund.total===fact.amountMinor &&
            refund.transactionId===fact.providerRefundId &&
            refund.metadata?.localRefundRequestId===fact.requestId) {
            return true;
        }
        return 'This refund transition requires a controlled refund operation.';
    },
};

export async function seedNativePaymentMethod(app:INestApplicationContext,ctx:RequestContext,additionalChannelId?:ID) {
    if(!paymentEnabled()) return;
    const repository=app.get(TransactionalConnection).getRepository(ctx,PaymentMethod);
    const service=app.get(PaymentMethodService);
    const methods=await repository.find({where:{code:methodCode},relations:{channels:true}});
    if(methods.length) {
        const [method]=methods;
        if(methods.length!==1 || !method.enabled || method.handler.code!==methodCode ||
            method.checker?.code!==methodCode || !method.channels.some(channel=>channel.id===ctx.channelId)) {
            throw Error('Conflicting local payment method');
        }
    }
    const method=methods[0]??await service.create(ctx,{
        code:methodCode,enabled:true,handler:{code:methodCode,arguments:[]},checker:{code:methodCode,arguments:[]},
        translations:[{languageCode:LanguageCode.en,name:'Controlled local card',description:'Local payment reconciliation'}],
    });
    if(additionalChannelId!=null && !method.channels?.some(channel=>String(channel.id)===String(additionalChannelId))) {
        await service.assignPaymentMethodsToChannel(ctx,{paymentMethodIds:[method.id],channelId:additionalChannelId});
    }
}

@Injectable()
export class NativePaymentProjection {
    constructor(private readonly orders:OrderService) {}

    // The worker holds the order and attempt locks and validates the provider and snapshot before entering here.
    async authorize(ctx:RequestContext,attempt:LocalPaymentAttempt):Promise<Payment> {
        const fact=this.scope(ctx,attempt,'authorize');
        const existing=await this.findPayment(ctx,attempt,fact);
        if(existing) {
            if(existing.state!=='Authorized' && existing.state!=='Settled') throw Error(closed);
            return existing;
        }
        const order=await projection.run(fact,()=>projectPaymentOrder(attempt.orderId,'authorize',
            ()=>this.orders.addPaymentToOrder(ctx,attempt.orderId,{method:methodCode,metadata:{}})));
        if(!(order instanceof Order) || order.state!=='PaymentAuthorized') throw Error('Native authorization projection failed');
        const payment=await this.findPayment(ctx,attempt,fact);
        if(!payment || payment.state!=='Authorized') throw Error('Native authorization projection failed');
        return payment;
    }

    async settle(ctx:RequestContext,attempt:LocalPaymentAttempt):Promise<Payment> {
        const fact=this.scope(ctx,attempt,'settle');
        const payment=await this.findPayment(ctx,attempt,fact);
        if(!payment || payment.state!=='Authorized' && payment.state!=='Settled') throw Error(closed);
        const changed=payment.state==='Settled'?payment:await projection.run(fact,()=>projectPaymentOrder(
            attempt.orderId,'settle',()=>this.orders.settlePayment(ctx,payment.id)));
        const order=await this.orders.findOne(ctx,attempt.orderId);
        if(!(changed instanceof Payment) || changed.state!=='Settled' || order?.state!=='PaymentSettled') {
            throw Error('Native settlement projection failed');
        }
        return changed;
    }

    async cancel(ctx:RequestContext,attempt:LocalPaymentAttempt):Promise<Payment|undefined> {
        const fact=this.scope(ctx,attempt,'cancel');
        const payment=await this.findPayment(ctx,attempt,fact);
        if(!payment) return;
        if(payment.state==='Cancelled') return payment;
        if(payment.state!=='Authorized') throw Error(closed);
        const changed=await projection.run(fact,()=>this.orders.cancelPayment(ctx,payment.id));
        if(!(changed instanceof Payment) || changed.state!=='Cancelled') throw Error('Native cancellation projection failed');
        return changed;
    }

    async cancelPlacedOrder(ctx:RequestContext,attempt:LocalPaymentAttempt):Promise<Order> {
        const fact=this.scope(ctx,attempt,'cancel');
        const payment=await this.findPayment(ctx,attempt,fact);
        const order=await this.orders.findOne(ctx,attempt.orderId);
        if(!order || payment?.state!=='Cancelled') throw Error(closed);
        if(order.state==='Cancelled') return order;
        if(order.state!=='PaymentAuthorized') throw Error(closed);
        const changed=await projectPaymentOrder(attempt.orderId,'cancel',
            ()=>this.orders.cancelOrder(ctx,{orderId:attempt.orderId,cancelShipping:true}));
        if(!(changed instanceof Order) || changed.state!=='Cancelled') throw Error('Native order cancellation failed');
        return changed;
    }

    async createPendingRefund(ctx:RequestContext,params:{
        orderId:ID;
        paymentId:ID;
        intentId:string;
        amountMinor:number;
        currency:'USD';
        channel:string;
        requestId:string;
        operationKey:string;
        reason:string;
        shippingMinor:number;
        lines:ReadonlyArray<LocalRefundLine>;
    }):Promise<Refund> {
        if(!paymentEnabled() || params.currency!=='USD' || !params.intentId ||
            params.channel!==ctx.channel.code || !Number.isSafeInteger(params.amountMinor) ||
            params.amountMinor<=0 || !Number.isSafeInteger(params.shippingMinor) ||
            params.shippingMinor<0 || !params.reason) {
            throw Error(refundClosed);
        }
        const fact:Authority={
            action:'refund',
            orderId:params.orderId,
            paymentId:params.paymentId,
            intentId:params.intentId,
            amountMinor:params.amountMinor,
            currency:'USD',
            channel:params.channel,
            requestId:params.requestId,
            operationKey:params.operationKey,
            reason:params.reason,
        };
        const created=await projection.run(fact,()=>this.orders.refundOrder(ctx,{
            paymentId:params.paymentId,
            amount:params.amountMinor,
            reason:params.reason,
            lines:params.lines.map(line=>({orderLineId:line.orderLineId,quantity:line.quantity})),
            shipping:params.shippingMinor,
            adjustment:0,
        }));
        if(!(created instanceof Refund)) {
            const message=typeof created==='object' && created && 'message' in created ?
                String(created.message) : 'Native refund creation failed';
            throw Error(message);
        }
        if(created.state!=='Pending' || created.total!==params.amountMinor ||
            String(created.payment?.id ?? created.paymentId)!==String(params.paymentId)) {
            throw Error('Native pending refund verification failed');
        }
        return created;
    }

    async settleRefund(ctx:RequestContext,request:LocalRefundRequest,providerRefundId:string):Promise<Refund> {
        return this.transitionRefund(ctx,request,providerRefundId,'Settled');
    }

    async failRefund(ctx:RequestContext,request:LocalRefundRequest,providerRefundId:string):Promise<Refund> {
        return this.transitionRefund(ctx,request,providerRefundId,'Failed');
    }

    private async transitionRefund(
        ctx:RequestContext,
        request:LocalRefundRequest,
        providerRefundId:string,
        targetState:'Settled'|'Failed',
    ):Promise<Refund> {
        if(!paymentEnabled() || request.environment!=='local' || request.account!==activePaymentAccount() ||
            request.currency!=='USD' || request.channel!==ctx.channel.code || !providerRefundId ||
            !Number.isSafeInteger(request.amountMinor) || request.amountMinor<=0) {
            throw Error(refundClosed);
        }
        const fact:Authority={
            action:targetState==='Settled'?'refund_settle':'refund_fail',
            orderId:request.orderId,
            paymentId:request.paymentId,
            refundId:request.refundId,
            amountMinor:request.amountMinor,
            currency:'USD',
            channel:request.channel,
            requestId:request.id,
            providerRefundId,
        };
        const updated=await projection.run(fact,()=>this.orders.transitionRefundToState(
            ctx,request.refundId,targetState,providerRefundId,
        ));
        if(!(updated instanceof Refund) || updated.state!==targetState || updated.transactionId!==providerRefundId) {
            throw Error('Native refund transition failed');
        }
        return updated;
    }

    private scope(ctx:RequestContext,attempt:LocalPaymentAttempt,action:'authorize'|'settle'|'cancel') {
        const {account,environment,orderId,intentId,amountMinor,currency,channel,paymentId}=attempt;
        if(!paymentEnabled() || account!==activePaymentAccount() || environment!=='local' || currency!=='USD' || !intentId ||
            channel!==ctx.channel.code || !Number.isSafeInteger(amountMinor) || amountMinor<=0) throw Error(closed);
        if(action==='settle' && paymentId==null) throw Error(closed);
        return {action,orderId,intentId,amountMinor,currency,channel,paymentId:paymentId??null} as const;
    }

    private async findPayment(
        ctx:RequestContext,
        attempt:LocalPaymentAttempt,
        fact:Extract<Authority,{action:'authorize'|'settle'|'cancel'}>,
    ) {
        const payments=await this.orders.getOrderPayments(ctx,attempt.orderId);
        const matches=payments.filter(payment=>payment.transactionId===fact.intentId);
        const [match]=matches;
        if(matches.length>1 || (fact.paymentId!=null && String(match?.id)!==String(fact.paymentId)) ||
            (match && (match.method!==methodCode || match.amount!==fact.amountMinor)) ||
            payments.some(payment=>payment!==match && payment.state!=='Cancelled')) throw Error(closed);
        return match;
    }
}
