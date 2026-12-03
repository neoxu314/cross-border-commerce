import {DefaultActiveOrderStrategy, ForbiddenError, LanguageCode, Order, OrderService, Session, ShippingEligibilityChecker,
    TransactionalConnection, type Injector, type RequestContext} from '@vendure/core';
import {localCatalog} from '../../fixtures/m1-catalog';

import {routeCovers} from '../../fixtures/m1-quote';

export function guestCartAllowed(ctx: RequestContext) {
    return ctx.currencyCode===localCatalog(ctx.channel.code)?.currency &&
        !ctx.activeUserId && !!ctx.session;
}

export function lockCartOrder(connection:TransactionalConnection,ctx:RequestContext,orderId:Order['id']) {
    return connection.getRepository(ctx,Order).createQueryBuilder('cart')
        .select(['cart.id','cart.active','cart.state','cart.customerId']).setLock('pessimistic_write')
        .where('cart.id = :orderId',{orderId}).getOne();
}

export class LocalGuestOrders extends DefaultActiveOrderStrategy {
    private cartConnection!:TransactionalConnection;
    private cartOrders!:OrderService;

    override async init(injector:Injector) {
        await super.init(injector);
        this.cartConnection=injector.get(TransactionalConnection);
        this.cartOrders=injector.get(OrderService);
    }

    override async determineActiveOrder(ctx:RequestContext) {
        if(!guestCartAllowed(ctx)) return;
        const session=ctx.session;
        const orderId=session?.activeOrderId;
        const orders=this.cartConnection.getRepository(ctx,Order);
        // Vendure's transactional cart writes and quote confirmation take the same lock
        // before loading order lines, so either the edit or the confirmation can go first.
        if(!session || orderId==null) return;
        const writing=Boolean(orders.manager.queryRunner?.isTransactionActive);
        if(writing) {
            const locked=await lockCartOrder(this.cartConnection,ctx,orderId);
            if(locked?.state==='ArrangingPayment') throw new ForbiddenError();
        }
        // A request can still refer to the previous cart just after a replacement commits.
        // Do not clear the session's current cart based on that old request context.
        const order=await this.cartOrders.findOne(ctx,orderId,[]);
        if(!order || order.active) return order;
        const stored=await this.cartConnection.getRepository(ctx,Session).findOneBy({id:session.id});
        if(String(stored?.activeOrderId)===String(orderId)) return super.determineActiveOrder(ctx);
        if(writing) throw new ForbiddenError();
        return undefined;
    }

    override async createActiveOrder(ctx:RequestContext) {
        if (!guestCartAllowed(ctx)) throw new ForbiddenError();
        const orderId=ctx.session?.activeOrderId;
        if(orderId!=null && !await this.cartOrders.findOne(ctx,orderId,[])) throw new ForbiddenError();
        return super.createActiveOrder(ctx);
    }
}

export const deliveryChecker = new ShippingEligibilityChecker({
    code:'m1-synthetic-us',
    description:[{languageCode:LanguageCode.en,value:'Local synthetic US route'}],
    args:{},
    check:(ctx,order) => {
        const address=order.shippingAddress;
        return Boolean(localCatalog(ctx.channel.code)) && routeCovers(address) &&
            !!address.streetLine1?.trim() && !!address.city?.trim() && order.lines.length>0;
    },
});
