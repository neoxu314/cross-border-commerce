import {Injectable,type INestApplicationContext} from '@nestjs/common';
import {LanguageCode,Order,OrderService,Payment,PaymentMethod,PaymentMethodEligibilityChecker,
    PaymentMethodHandler,PaymentMethodService,TransactionalConnection,type ID,type RequestContext} from '@vendure/core';
import {AsyncLocalStorage} from 'node:async_hooks';
import {projectPaymentOrder} from '../local-inventory/inventory-order-process';
import {mockAccount,mockEnabled} from './mock-intent';
import type {LocalPaymentAttempt} from './payment-records';

const methodCode='local-controlled-card';
const closed='Native payment projection requires a verified local payment fact';
type Authority={
    action:'authorize'|'settle'|'cancel';
    orderId:ID;
    intentId:string;
    amountMinor:number;
    currency:LocalPaymentAttempt['currency'];
    channel:string;
    paymentId:ID|null;
};
const projection=new AsyncLocalStorage<Authority>();

function authorized(ctx:RequestContext,order:Order,action:Authority['action'],method:PaymentMethod,
    payment?:Payment) {
    const fact=projection.getStore();
    if(!mockEnabled() || !fact || fact.action!==action || method.code!==methodCode ||
        String(order.id)!==String(fact.orderId) || order.currencyCode!==fact.currency ||
        ctx.channel.code!==fact.channel) return;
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
    createRefund() {
        throw Error('Refunds require their controlled operation');
    },
});

export async function seedNativePaymentMethod(app:INestApplicationContext,ctx:RequestContext) {
    if(!mockEnabled()) return;
    const repository=app.get(TransactionalConnection).getRepository(ctx,PaymentMethod);
    const methods=await repository.find({where:{code:methodCode},relations:{channels:true}});
    if(methods.length) {
        const [method]=methods;
        if(methods.length!==1 || !method.enabled || method.handler.code!==methodCode ||
            method.checker?.code!==methodCode || !method.channels.some(channel=>channel.id===ctx.channelId)) {
            throw Error('Conflicting local payment method');
        }
        return;
    }
    await app.get(PaymentMethodService).create(ctx,{
        code:methodCode,enabled:true,handler:{code:methodCode,arguments:[]},checker:{code:methodCode,arguments:[]},
        translations:[{languageCode:LanguageCode.en,name:'Controlled local card',description:'Local payment reconciliation'}],
    });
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

    private scope(ctx:RequestContext,attempt:LocalPaymentAttempt,action:Authority['action']):Authority {
        const {account,environment,orderId,intentId,amountMinor,currency,channel,paymentId}=attempt;
        if(!mockEnabled() || account!==mockAccount || environment!=='local' || currency!=='USD' || !intentId ||
            channel!==ctx.channel.code || !Number.isSafeInteger(amountMinor) || amountMinor<=0) throw Error(closed);
        if(action==='settle' && paymentId==null) throw Error(closed);
        return {action,orderId,intentId,amountMinor,currency,channel,paymentId:paymentId??null};
    }

    private async findPayment(ctx:RequestContext,attempt:LocalPaymentAttempt,fact:Authority) {
        const payments=await this.orders.getOrderPayments(ctx,attempt.orderId);
        const matches=payments.filter(payment=>payment.transactionId===fact.intentId);
        const [match]=matches;
        if(matches.length>1 || (fact.paymentId!=null && String(match?.id)!==String(fact.paymentId)) ||
            (match && (match.method!==methodCode || match.amount!==fact.amountMinor)) ||
            payments.some(payment=>payment!==match && payment.state!=='Cancelled')) throw Error(closed);
        return match;
    }
}
