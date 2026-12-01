import {AsyncLocalStorage} from 'node:async_hooks';
import type {ID,OrderProcess,OrderService,OrderState,RequestContext,StockAllocationStrategy} from '@vendure/core';

type Transition = {orderId:string; from:OrderState; to:OrderState};
const inventoryTransition=new AsyncLocalStorage<Transition>();

function permitted(orderId:ID,from:OrderState,to:OrderState) {
    const authorized=inventoryTransition.getStore();
    return authorized?.orderId===String(orderId) && authorized.from===from && authorized.to===to;
}

export function transitionInventoryOrder(orders:OrderService,ctx:RequestContext,orderId:ID,
    to:'ArrangingPayment'|'AddingItems') {
    const from=to==='ArrangingPayment'?'AddingItems':'ArrangingPayment';
    return inventoryTransition.run({orderId:String(orderId),from,to},()=>orders.transitionToState(ctx,orderId,to));
}

const paymentTransitions={
    authorize:{from:'ArrangingPayment',to:'PaymentAuthorized'},
    settle:{from:'PaymentAuthorized',to:'PaymentSettled'},
    cancel:{from:'PaymentAuthorized',to:'Cancelled'},
} as const;

export function projectPaymentOrder<T>(orderId:ID,action:keyof typeof paymentTransitions,work:()=>Promise<T>) {
    return inventoryTransition.run({orderId:String(orderId),...paymentTransitions[action]},work);
}

export const inventoryOrderProcess:OrderProcess<OrderState>={
    onTransitionStart(from,to,{order}) {
        if((from==='ArrangingPayment' || from==='PaymentAuthorized' || to==='ArrangingPayment' ||
            to==='PaymentAuthorized' || to==='PaymentSettled') &&
            !permitted(order.id,from,to)) return 'This order transition requires a controlled checkout.';
    },
};

export const inventoryAllocationStrategy:StockAllocationStrategy={
    shouldAllocateStock(_ctx,from,to,order) {
        return from==='AddingItems' && to==='ArrangingPayment' && permitted(order.id,from,to);
    },
};
