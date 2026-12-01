import {Injectable} from '@nestjs/common';
import {Allocation,ConfigService,ForbiddenError,Order,OrderInterceptorError,OrderService,ProductVariantService,Session,
    SessionService,TransactionalConnection,UserInputError,type ID,type Injector,type OrderInterceptor,
    type RequestContext,type WillAdjustOrderLineInput} from '@vendure/core';
import {guestCartAllowed,lockCartOrder} from '../guest-cart/cart-scope';
import {OrderScopedGuestCheckout} from '../guest-cart/guest-checkout';
import {InventoryHold} from './inventory-hold';

export class PreserveStockHistory implements OrderInterceptor {
    private connection!:TransactionalConnection;
    private variants!:ProductVariantService;

    init(injector:Injector) {
        this.connection=injector.get(TransactionalConnection);
        this.variants=injector.get(ProductVariantService);
    }

    async willRemoveItemFromOrder(ctx:RequestContext,_order:Order,line:{id:ID}) {
        if(await this.hasHistory(ctx,line.id)) {
            return 'Use the cart Remove action to preserve inventory history.';
        }
    }

    async willAdjustOrderLine(ctx:RequestContext,order:Order,{orderLine,quantity}:WillAdjustOrderLineInput) {
        if(!await this.hasHistory(ctx,orderLine.id)) return;
        const otherQuantity=order.lines.filter(line=>line.id!==orderLine.id && line.productVariantId===orderLine.productVariantId)
            .reduce((total,line)=>total+line.quantity,0);
        // Vendure deletes the line if stock constrains the requested quantity to zero.
        const available=await this.variants.getSaleableStockLevel(ctx,orderLine.productVariant,{lockStockLevels:true});
        if(quantity===0 || available<=otherQuantity) return 'Use the cart Remove action to preserve inventory history.';
    }

    private hasHistory(ctx:RequestContext,lineId:ID) {
        return this.connection.getRepository(ctx,Allocation).existsBy({orderLine:{id:lineId}});
    }
}

@Injectable()
export class CartLineRemoval {
    constructor(private readonly connection:TransactionalConnection,private readonly orders:OrderService,
        private readonly sessions:SessionService,private readonly config:ConfigService) {}

    async remove(ctx:RequestContext,lineId:ID) {
        const session=ctx.session;
        const sourceId=session?.activeOrderId;
        if(!guestCartAllowed(ctx) || !ctx.authorizedAsOwnerOnly || !session || sourceId==null) throw new ForbiddenError();
        const locked=await lockCartOrder(this.connection,ctx,sourceId);
        const storedSession=await this.connection.getRepository(ctx,Session).findOneBy({id:session.id});
        if(!locked?.active || locked.state!=='AddingItems' || !storedSession || storedSession.invalidated ||
            storedSession.expires.getTime()<=Date.now() || String(storedSession.activeOrderId)!==String(sourceId)) {
            throw new ForbiddenError();
        }
        const source=await this.orders.findOne(ctx,sourceId,['lines','customer','customer.user','shippingLines']);
        const selected=source?.lines.find(line=>String(line.id)===String(lineId));
        if(!source || !selected) throw new ForbiddenError();
        const allocations=await this.connection.getRepository(ctx,Allocation)
            .find({select:{id:true},where:{orderLine:{id:selected.id}}});
        if(!allocations.length) return this.orders.removeItemFromOrder(ctx,source.id,selected.id);

        const holds=await this.connection.getRepository(ctx,InventoryHold).findBy({orderId:source.id});
        const released=new Set(holds.filter(hold=>hold.releasedAt && hold.releaseId!=null)
            .map(hold=>String(hold.allocationId)));
        if(holds.some(hold=>!hold.releasedAt) || allocations.some(allocation=>!released.has(String(allocation.id))) ||
            (await this.orders.getOrderPayments(ctx,source.id)).length) {
            return new OrderInterceptorError({interceptorError:'Wait for the inventory hold to be released before editing this cart.'});
        }

        const checkout=this.config.orderOptions.guestCheckoutStrategy;
        if(!(checkout instanceof OrderScopedGuestCheckout)) throw new ForbiddenError();
        const replacement=await this.orders.create(ctx);
        const remaining=source.lines.filter(line=>line.id!==selected.id)
            .map(line=>({productVariantId:line.productVariantId,quantity:line.quantity,customFields:line.customFields}));
        if(remaining.length) {
            const {errorResults}=await this.orders.addItemsToOrder(ctx,replacement.id,remaining);
            if(errorResults.length) throw new UserInputError('The remaining items could not be restored. Review the cart and try again.');
        }

        const shipping=addressInput(source.shippingAddress);
        if(shipping) await this.orders.setShippingAddress(ctx,replacement.id,shipping);
        const billing=addressInput(source.billingAddress);
        if(billing) await this.orders.setBillingAddress(ctx,replacement.id,billing);
        const selectedMethods=source.shippingLines.map(line=>line.shippingMethodId).filter(id=>id!=null);
        if(remaining.length && selectedMethods.length) {
            const eligible=await this.orders.getEligibleShippingMethods(ctx,replacement.id);
            if(selectedMethods.every(id=>eligible.some(method=>String(method.id)===String(id)))) {
                const order=await this.orders.setShippingMethod(ctx,replacement.id,selectedMethods);
                if(!(order instanceof Order)) throw new UserInputError('The delivery method could not be restored.');
            }
        }
        await checkout.copyContactToReplacement(ctx,source,replacement);

        // Native cancellation of an active unpaid cart preserves its lines and creates no releases.
        const archived=await this.orders.cancelOrder(ctx,{orderId:source.id});
        if(!(archived instanceof Order)) throw new UserInputError('The previous cart could not be closed.');
        const current=await this.orders.findOne(ctx,replacement.id);
        if(!current) throw Error('Replacement cart could not be loaded');
        await this.sessions.setActiveOrder(ctx,session,current);
        return current;
    }
}

function addressInput(address:Order['shippingAddress']) {
    if(!address?.countryCode || address.streetLine1==null) return;
    return {
        countryCode:address.countryCode,fullName:address.fullName,company:address.company,
        streetLine1:address.streetLine1,streetLine2:address.streetLine2,city:address.city,
        province:address.province,postalCode:address.postalCode,phoneNumber:address.phoneNumber,
        customFields:address.customFields,
    };
}
