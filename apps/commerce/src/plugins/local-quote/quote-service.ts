import {Injectable} from '@nestjs/common';
import {Order,OrderService,ProductVariantService,StockLevelService,
    TaxRateService,TransactionalConnection,ZoneService,type RequestContext} from '@vendure/core';
import {m1Catalog} from '../../fixtures/m1-catalog';
import {completeAddress,knownTax,quoteFixture,routeCovers} from '../../fixtures/m1-quote';
import {guestCartAllowed,lockCartOrder} from '../guest-cart/cart-scope';
import {evaluate,fixtureAccount,fixtureRoute,policyVersion} from '../market/policy';
import {calculateFixtureAmounts} from './amounts';

type QuoteBlock = 'NO_CART'|'ADDRESS_REQUIRED'|'MARKET_CLOSED'|'ITEM_UNAVAILABLE'|'NO_ROUTE'|
    'SELECT_DELIVERY'|'UNKNOWN_TAX'|'PRICE_UNAVAILABLE';

const resultBase={currency:'USD',policyVersion:quoteFixture.version};

function blocked(reason:QuoteBlock) {
    return {...resultBase,status:'BLOCKED' as const,reason,itemsMinor:null,taxMinor:null,deliveryMinor:null,totalMinor:null};
}

@Injectable()
export class LocalQuoteService {
    constructor(
        private readonly orders:OrderService,
        private readonly connection:TransactionalConnection,
        private readonly variants:ProductVariantService,
        private readonly stock:StockLevelService,
        private readonly zones:ZoneService,
        private readonly taxRates:TaxRateService,
    ) {}

    async preview(ctx:RequestContext) {
        if (!guestCartAllowed(ctx)) return blocked('MARKET_CLOSED');
        const id=ctx.session?.activeOrderId;
        if(id==null) return blocked('NO_CART');
        await lockCartOrder(this.connection,ctx,id);
        return this.readQuote(ctx,id,'AddingItems');
    }

    async afterAllocation(ctx:RequestContext,orderId:Order['id'],authorized=false) {
        return this.readQuote(ctx,orderId,authorized?'PaymentAuthorized':'ArrangingPayment');
    }

    private async readQuote(ctx:RequestContext,orderId:Order['id'],state:'AddingItems'|'ArrangingPayment'|'PaymentAuthorized') {
        const order=await this.orders.findOne(ctx,orderId,['lines','lines.productVariant',
            'shippingLines','shippingLines.shippingMethod','surcharges']);
        if(!order || (state!=='PaymentAuthorized' && !order.active) || order.state!==state || !order.lines.length) {
            return blocked('NO_CART');
        }
        const address=order.shippingAddress;
        if(!completeAddress(address)) return blocked('ADDRESS_REQUIRED');

        const market=address.countryCode===quoteFixture.country &&
            address.province?.trim().toUpperCase()===quoteFixture.province ? 'sample-west':'sample-east';
        const line=order.lines[0];
        const marketPolicy=evaluate({
            environment:process.env.APP_ENV??'',channel:ctx.channel.code,market,
            currency:order.currencyCode,sku:line.productVariant.sku,route:fixtureRoute,
            account:fixtureAccount,method:'card',version:policyVersion,
        });
        if(!marketPolicy.sandboxValidUntil) return blocked('MARKET_CLOSED');

        const variant=await this.variants.findOne(ctx,line.productVariant.id,['product']);
        if(order.lines.length!==1 || variant?.sku!==m1Catalog.sku || !variant.enabled ||
            !variant.product?.enabled || m1Catalog.unitCost.currency!==order.currencyCode ||
            !m1Catalog.unitCost.source || m1Catalog.unitCost.amountMinor<=0) return blocked('ITEM_UNAVAILABLE');
        const stockLevels=await this.stock.getStockLevelsForVariant(ctx,variant.id);
        const source=stockLevels.find(level=>level.stockLocation.name===m1Catalog.stockLocation);
        if(!source || stockLevels.some(level=>level.stockLocation.id!==source.stockLocation.id && level.stockOnHand>0)) {
            return blocked('ITEM_UNAVAILABLE');
        }
        if(state==='AddingItems' && (source.stockOnHand-source.stockAllocated<line.quantity ||
            await this.variants.getSaleableStockLevel(ctx,variant)<line.quantity)) return blocked('ITEM_UNAVAILABLE');

        if(!routeCovers(address)) return blocked('NO_ROUTE');
        const eligible=await this.orders.getEligibleShippingMethods(ctx,order.id);
        const delivery=eligible.find(method=>method.code===quoteFixture.routeCode);
        if(!delivery) return blocked('NO_ROUTE');

        if(!knownTax(address)) return blocked('UNKNOWN_TAX');
        const zone=(await this.zones.findAll(ctx,{filter:{name:{eq:quoteFixture.taxZone}}})).items[0];
        if(!zone) return blocked('UNKNOWN_TAX');
        const tax=await this.taxRates.getApplicableTaxRate(ctx,zone.id,line.taxCategoryId);
        if(!tax.enabled || tax.name!==quoteFixture.taxName || tax.value*100!==quoteFixture.taxBasisPoints) {
            return blocked('UNKNOWN_TAX');
        }

        if(order.shippingLines.length!==1 || String(order.shippingLines[0].shippingMethod.id)!==String(delivery.id)) {
            return blocked('SELECT_DELIVERY');
        }
        const expected=calculateFixtureAmounts(variant.price,line.quantity);
        if(!expected || ctx.channel.pricesIncludeTax || order.couponCodes.length || order.surcharges.length ||
            delivery.price!==expected.delivery || delivery.priceWithTax!==expected.delivery) return blocked('PRICE_UNAVAILABLE');

        // A previously open cart can still have totals from the pre-quote fixture.
        const matches=(candidate:Order)=>candidate.subTotal===expected.items &&
            candidate.subTotalWithTax===expected.items+expected.tax && candidate.shippingWithTax===expected.delivery &&
            candidate.totalWithTax===expected.total && String(candidate.taxZoneId)===String(zone.id);
        const priced=state!=='AddingItems' || matches(order) ? order :
            await this.orders.applyPriceAdjustments(ctx,order,order.lines);
        if(!matches(priced)) return blocked('PRICE_UNAVAILABLE');

        // Vendure's address update and repricing saves can preserve the previous updatedAt.
        // Bind to PostgreSQL's row version so a change and reversal still invalidates old quotes.
        const {revision}=await this.connection.getRepository(ctx,Order).createQueryBuilder('quoteOrder')
            .select('CAST("quoteOrder".xmin AS text)','revision')
            .where('quoteOrder.id = :id',{id:order.id}).getRawOne<{revision:string}>() ?? {};
        if(!revision) return blocked('PRICE_UNAVAILABLE');

        const amounts={itemsMinor:String(priced.subTotal),
            taxMinor:String(priced.subTotalWithTax-priced.subTotal),deliveryMinor:String(priced.shippingWithTax),
            totalMinor:String(priced.totalWithTax)};
        return {
            ...resultBase,...amounts,status:'READY' as const,reason:null,
            orderId:order.id,revision,address,validUntil:marketPolicy.sandboxValidUntil,
            basis:{
                environment:'local',channel:ctx.channel.code,market,marketPolicyVersion:policyVersion,
                currency:order.currencyCode,currencyExponent:2,fx:null,discountMinor:'0',
                quotePolicyVersion:quoteFixture.version,termsVersion:quoteFixture.termsVersion,
                route:{code:quoteFixture.routeCode,id:String(delivery.id),stockLocationId:String(source.stockLocation.id)},
                tax:{zoneId:String(zone.id),rateId:String(tax.id),basisPoints:quoteFixture.taxBasisPoints,
                    rounding:'half-up',taxBase:'items-only'},
                lines:[{id:String(line.id),variantId:String(variant.id),sku:variant.sku,quantity:line.quantity,
                    unitMinor:String(variant.price),itemsMinor:amounts.itemsMinor,taxMinor:amounts.taxMinor}],
                ...amounts,
            },
        };
    }
}
