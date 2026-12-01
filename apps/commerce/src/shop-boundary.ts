import type {RequestHandler} from 'express';
import {GraphQLError, type FieldNode, type ValidationContext} from 'graphql';

// The storefront and acceptance tools supply the channel explicitly, including introspection.
export const requireChannel: RequestHandler = (req, res, next) => {
    const channel = req.get('vendure-token');
    if (!channel || ![process.env.CHANNEL_A,process.env.CHANNEL_B].includes(channel) ||
        Object.hasOwn(req.query,'vendure-token')) {
        res.sendStatus(403);
        return;
    }
    next();
};

const cartMutations=new Set([
    'addItemToOrder','adjustOrderLine','removeOrderLine','setCustomerForOrder',
    'setOrderShippingAddress','setOrderShippingMethod',
    'confirmLocalCheckoutQuote','removeLocalCartLine','localPayment','localCheckoutFixture',
]);

export function localShopRules(ctx:ValidationContext) {
    return {Field(node:FieldNode) {
        const parent=ctx.getParentType()?.name;
        const name=node.name.value;
        if (parent==='Mutation' && !cartMutations.has(name)) {
            ctx.reportError(new GraphQLError('Shopping actions are closed for this operation.'));
        }
        if (parent==='Order' && name==='customer') {
            ctx.reportError(new GraphQLError('Customer details are unavailable.'));
        }
    }};
}

const nativeAdminPayment=new Set([
    'addManualPaymentToOrder','settlePayment','cancelPayment','refundOrder','settleRefund',
]);
const mockOrderWrites=new Set(['cancelOrder','addFulfillmentToOrder']);

export function localAdminPaymentRules(ctx:ValidationContext) {
    return {Field(node:FieldNode) {
        const name=node.name.value;
        const blocked=nativeAdminPayment.has(name) || (process.env.PAYMENT_MODE==='mock' && mockOrderWrites.has(name));
        if(ctx.getParentType()?.name==='Mutation' && blocked) {
            ctx.reportError(new GraphQLError('Native payment writes are closed in this environment.'));
        }
    }};
}
