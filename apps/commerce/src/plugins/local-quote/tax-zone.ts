import type {Channel,Order,RequestContext,TaxZoneStrategy,Zone} from '@vendure/core';
import {knownTax,quoteFixture} from '../../fixtures/m1-quote';
import {m1Catalog} from '../../fixtures/m1-catalog';

export class FixtureTaxZone implements TaxZoneStrategy {
    determineTaxZone(_ctx:RequestContext,zones:Zone[],channel:Channel,order?:Order) {
        if(channel.code===m1Catalog.channel && order && knownTax(order.shippingAddress)) {
            return zones.find(zone=>zone.name===quoteFixture.taxZone)??channel.defaultTaxZone;
        }
        return channel.defaultTaxZone;
    }
}
