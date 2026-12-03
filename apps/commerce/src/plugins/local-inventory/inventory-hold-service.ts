import {Injectable} from '@nestjs/common';
import {Allocation,Logger,Order,OrderService,Release,RequestContextService,StockLevelService,StockMovementService,
    TransactionalConnection,type ID,type RequestContext} from '@vendure/core';
import {IsNull} from 'typeorm';
import {guestCartAllowed,lockCartOrder} from '../guest-cart/cart-scope';
import {LocalQuoteConfirmationService} from '../local-quote/confirmation-service';
import {InventoryHold,type ReleaseReason} from './inventory-hold';
import {transitionInventoryOrder} from './inventory-order-process';
import {localSalesContexts} from '../../fixtures/m1-catalog';
import {LocalPaymentAttempt} from '../local-payment/payment-records';

const holdLifetimeMs=5*60*1000;
const review={status:'REVIEW_QUOTE' as const};
const unavailable={status:'UNAVAILABLE' as const};
const held=(hold:InventoryHold)=>({status:'HELD' as const,expiresAt:hold.expiresAt});
const released=(hold:InventoryHold)=>({status:'RELEASED' as const,reason:hold.releaseReason});

class RefusedHold extends Error {
    constructor(readonly outcome:typeof review|typeof unavailable) {
        super(outcome.status);
    }
}

@Injectable()
export class InventoryHoldService {
    constructor(
        private readonly connection:TransactionalConnection,
        private readonly quotes:LocalQuoteConfirmationService,
        private readonly orders:OrderService,
        private readonly levels:StockLevelService,
        private readonly movements:StockMovementService,
        private readonly contexts:RequestContextService,
    ) {}

    async reserve(ctx:RequestContext,quoteVersion:string) {
        const session=this.owner(ctx);
        if(!session) return review;
        try {
            return await this.connection.withTransaction(ctx,async tx=>{
                const order=await lockCartOrder(this.connection,tx,session.orderId);
                if(!order?.active) return review;
                const holds=this.connection.getRepository(tx,InventoryHold);
                const existing=await holds.findOneBy({quoteVersion,orderId:order.id,sessionId:session.id});
                if(existing) {
                    return !existing.releasedAt && existing.expiresAt.getTime()>Date.now() &&
                        order.state==='ArrangingPayment' ? held(existing) : review;
                }
                if(order.state!=='AddingItems' || order.customerId==null) return review;

                const {snapshot,unavailable:outOfStock}=await this.quotes.revalidate(tx,quoteVersion);
                if(!snapshot) return outOfStock?unavailable:review;
                const [line]=snapshot.basis.lines;
                const locationId=snapshot.basis.route.stockLocationId;
                const before=await this.lockSource(tx,line.variantId,locationId);
                if(!before || before.stockOnHand-before.stockAllocated<line.quantity) return unavailable;

                const allocations=this.connection.getRepository(tx,Allocation);
                const prior=await allocations.find({where:{orderLine:{id:line.id}},select:{id:true}});
                const transition=await transitionInventoryOrder(this.orders,tx,order.id,'ArrangingPayment');
                if(!(transition instanceof Order)) throw new RefusedHold(review);
                if(!await this.quotes.matchesAllocation(tx,snapshot)) throw new RefusedHold(review);

                const after=await this.lockSource(tx,line.variantId,locationId);
                const previousIds=new Set(prior.map(item=>String(item.id)));
                const newAllocations=(await allocations.find({where:{orderLine:{id:line.id}}}))
                    .filter(item=>!previousIds.has(String(item.id)));
                const [allocation]=newAllocations;
                if(newAllocations.length!==1 || allocation.quantity!==line.quantity ||
                    String(allocation.stockLocationId)!==locationId ||
                    !after || after.stockAllocated-before.stockAllocated!==line.quantity ||
                    after.stockOnHand!==before.stockOnHand ||
                    await this.remainingAllocation(tx,line.id,locationId)!==line.quantity) throw new RefusedHold(unavailable);

                const now=Date.now();
                if(now>=snapshot.expiresAt.getTime()) throw new RefusedHold(review);
                const hold=holds.create({quoteVersion,orderId:order.id,sessionId:session.id,allocationId:allocation.id,
                    heldAt:new Date(now),expiresAt:new Date(Math.min(now+holdLifetimeMs,snapshot.expiresAt.getTime()))});
                await holds.insert(hold);
                return held(hold);
            });
        } catch(error) {
            if(error instanceof RefusedHold) return error.outcome;
            throw error;
        }
    }

    async cancel(ctx:RequestContext,quoteVersion:string) {
        const session=this.owner(ctx);
        if(!session) return review;
        return this.finish(ctx,session.orderId,quoteVersion,'CANCELLED',session.id);
    }

    // Called with the order row locked before preparing a payment operation.
    async validForPayment(ctx:RequestContext,hold:InventoryHold,authorized=false) {
        if(hold.releasedAt || hold.expiresAt.getTime()<=Date.now() ||
            !await this.quotes.matchesAllocation(ctx,hold.snapshot,authorized)) return false;
        return this.allocationIntact(ctx,hold);
    }

    async allocationIntact(ctx:RequestContext,hold:InventoryHold,forCapture=true) {
        if(hold.releasedAt) return false;
        const [line]=hold.snapshot.basis.lines;
        const locationId=hold.snapshot.basis.route.stockLocationId;
        const level=await this.lockSource(ctx,line.variantId,locationId);
        const allocation=await this.connection.getRepository(ctx,Allocation).findOneBy({
            id:hold.allocationId,orderLine:{id:line.id},stockLocationId:locationId,
        });
        return !!level && !!allocation && level.stockAllocated>=line.quantity &&
            (!forCapture || level.stockOnHand>=level.stockAllocated) &&
            allocation.quantity===line.quantity && await this.remainingAllocation(ctx,line.id,locationId)===line.quantity;
    }

    async releaseCanceledPayment(ctx:RequestContext,hold:InventoryHold,reason:ReleaseReason,
        cancelPlaced?:()=>Promise<Order>) {
        if(!cancelPlaced) return this.finish(ctx,hold.orderId,hold.quoteVersion,reason);
        const [line]=hold.snapshot.basis.lines;
        const stockLocationId=hold.snapshot.basis.route.stockLocationId;
        const levels=await this.lockSource(ctx,line.variantId,stockLocationId);
        const releases=this.connection.getRepository(ctx,Release);
        const latest=()=>releases.findOne({where:{orderLine:{id:line.id},stockLocationId},order:{id:'DESC'}});
        const previous=await latest();
        const order=await cancelPlaced();
        const release=await latest();
        const after=await this.lockSource(ctx,line.variantId,stockLocationId);
        if(order.state!=='Cancelled' || !levels || !after || !release || release.id===previous?.id ||
            release.quantity!==line.quantity || levels.stockAllocated-after.stockAllocated!==line.quantity ||
            levels.stockOnHand!==after.stockOnHand || await this.remainingAllocation(ctx,line.id,stockLocationId)!==0) {
            throw Error('Placed order cancellation did not release the expected allocation');
        }
        return this.recordRelease(ctx,hold,reason,release.id);
    }

    async releaseExpired() {
        let checked=0;
        for(const ctx of await localSalesContexts(this.contexts)) checked+=await this.releaseExpiredInChannel(ctx);
        return {checked};
    }

    private async releaseExpiredInChannel(ctx:RequestContext) {
        const due=await this.connection.getRepository(ctx,InventoryHold).createQueryBuilder('hold')
            .innerJoin('hold.snapshot','quote')
            .where('hold.releasedAt IS NULL AND hold.expiresAt <= NOW()')
            .andWhere("quote.basis ->> 'channel' = :channel",{channel:ctx.channel.code})
            .andWhere(`NOT EXISTS (SELECT 1 FROM local_payment_attempt attempt
                WHERE attempt."quoteVersion" = hold."quoteVersion" AND (attempt."closedAt" IS NULL OR attempt.state='SETTLED'))`)
            .orderBy('hold.expiresAt','ASC').addOrderBy('hold.quoteVersion','ASC').take(50).getMany();
        for(const hold of due) {
            try {
                const result=await this.finish(ctx,hold.orderId,hold.quoteVersion,'EXPIRED');
                if(result.status!=='RELEASED') Logger.warn('Expired inventory still held for order '+hold.orderId,'InventoryHold');
            } catch {
                Logger.error('Inventory release could not complete for order '+hold.orderId,'InventoryHold');
            }
        }
        return due.length;
    }

    private finish(ctx:RequestContext,orderId:ID,version:string,reason:ReleaseReason,sessionId?:ID) {
        return this.connection.withTransaction(ctx,async tx=>{
            const order=await lockCartOrder(this.connection,tx,orderId);
            const holds=this.connection.getRepository(tx,InventoryHold);
            const hold=await holds.findOne({where:{quoteVersion:version,orderId},relations:{snapshot:true}});
            if(!order || !hold || hold.snapshot.basis.channel!==tx.channel.code ||
                (sessionId!=null && String(sessionId)!==String(hold.sessionId))) return review;
            if(hold.releasedAt) return released(hold);
            // In this local mode any native payment row means clearance can no longer be assumed.
            if(!order.active || order.state!=='ArrangingPayment' ||
                (reason==='EXPIRED' && hold.expiresAt.getTime()>Date.now()) ||
                await this.connection.getRepository(tx,LocalPaymentAttempt).existsBy({quoteVersion:version,closedAt:IsNull()}) ||
                (await this.orders.getOrderPayments(tx,orderId)).length) return held(hold);

            const [line]=hold.snapshot.basis.lines;
            const locationId=hold.snapshot.basis.route.stockLocationId;
            const before=await this.lockSource(tx,line.variantId,locationId);
            const allocation=await this.connection.getRepository(tx,Allocation).findOneBy({
                id:hold.allocationId,orderLine:{id:line.id},stockLocationId:locationId,
            });
            if(!allocation || allocation.quantity!==line.quantity || !before || before.stockAllocated<line.quantity ||
                await this.remainingAllocation(tx,line.id,locationId)!==line.quantity) {
                throw Error('Native allocation is inconsistent with inventory hold');
            }

            const releases=await this.movements.createReleasesForOrderLines(tx,[{orderLineId:line.id,quantity:line.quantity}]);
            const [release]=releases;
            const after=await this.lockSource(tx,line.variantId,locationId);
            if(releases.length!==1 || release.quantity!==line.quantity || String(release.stockLocationId)!==locationId ||
                !after || before.stockAllocated-after.stockAllocated!==line.quantity ||
                before.stockOnHand!==after.stockOnHand) throw Error('Native release is inconsistent with inventory hold');

            const transition=await transitionInventoryOrder(this.orders,tx,orderId,'AddingItems');
            if(!(transition instanceof Order)) throw Error('Order could not return to the editable cart state');
            return this.recordRelease(tx,hold,reason,release.id);
        });
    }

    private async recordRelease(ctx:RequestContext,hold:InventoryHold,reason:ReleaseReason,releaseId:ID) {
        const change={releasedAt:new Date(),releaseReason:reason,releaseId};
        await this.connection.getRepository(ctx,InventoryHold).update({quoteVersion:hold.quoteVersion},change);
        return released({...hold,...change});
    }

    private owner(ctx:RequestContext) {
        const session=ctx.session;
        if(!guestCartAllowed(ctx) || session?.activeOrderId==null || session.expires.getTime()<=Date.now()) return;
        return {id:session.id,orderId:session.activeOrderId};
    }

    private async lockSource(ctx:RequestContext,variantId:ID,locationId:string) {
        const levels=await this.levels.getLockedStockLevelsForVariant(ctx,variantId);
        return levels.find(level=>String(level.stockLocationId)===locationId);
    }

    private async remainingAllocation(ctx:RequestContext,orderLineId:ID,stockLocationId:ID) {
        const where={orderLine:{id:orderLineId},stockLocationId};
        const allocated=await this.connection.getRepository(ctx,Allocation).sum('quantity',where);
        const released=await this.connection.getRepository(ctx,Release).sum('quantity',where);
        return (allocated??0)-(released??0);
    }
}
