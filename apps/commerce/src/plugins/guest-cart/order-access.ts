import {IsNull, MoreThan, Not} from 'typeorm';
import {AnonymousSession, TransactionalConnection, type Injector, type Order,
    type OrderByCodeAccessStrategy, type RequestContext} from '@vendure/core';
import {LocalPaymentAttempt} from '../local-payment/payment-records';
import {guestCartAllowed} from './cart-scope';
import {m1Catalog} from '../../fixtures/m1-catalog';

const summaryLifetimeMs = 24 * 60 * 60 * 1000;

export async function findLiveGuestSession(connection:TransactionalConnection, ctx:RequestContext) {
    const session = ctx.session;
    if (!session || !guestCartAllowed(ctx) || !ctx.authorizedAsOwnerOnly) return;
    // Validate the persisted anonymous session so revocation and token changes take effect
    // even when Vendure still has a serialized copy in its session cache.
    return connection.getRepository(ctx, AnonymousSession).findOneBy({
        id:session.id, token:session.token, invalidated:false, expires:MoreThan(new Date()),
    });
}

export function isRecentGuestOrder(order:Order) {
    return !order.active && order.currencyCode === m1Catalog.currency && !!order.orderPlacedAt &&
        !!order.customer && !order.customer.user && order.orderPlacedAt.getTime() + summaryLifetimeMs > Date.now();
}

export class GuestOrderAccess implements OrderByCodeAccessStrategy {
    private connection!:TransactionalConnection;

    init(injector:Injector) {
        this.connection = injector.get(TransactionalConnection);
    }

    async canAccessOrder(ctx:RequestContext, order:Order) {
        if (!isRecentGuestOrder(order)) return false;
        const session = await findLiveGuestSession(this.connection, ctx);
        if (!session) return false;

        // The payment attempt already binds the checkout to its original session and
        // sales channel. Its native payment survives clearing or replacing the active cart.
        return this.connection.getRepository(ctx, LocalPaymentAttempt).existsBy({
            orderId:order.id, sessionId:session.id, channel:ctx.channel.code, environment:'local',
            currency:m1Catalog.currency, paymentId:Not(IsNull()),
        });
    }
}
