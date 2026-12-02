import {OrderLine, type Order, type TaxRate, type ID} from '@vendure/core';
import {quoteFixture} from '../../fixtures/m1-quote';

const maxAmountMinor = 2147483647;

function validLine(unitPrice:number, quantity:number) {
    return Number.isSafeInteger(unitPrice) && unitPrice > 0 && Number.isSafeInteger(quantity) && quantity > 0;
}

// Repricing persists its result. Check PostgreSQL capacity with Vendure's own line
// calculation before letting it write an editable cart with a changed catalogue price.
export function canReprice(unitPrice:number, quantity:number, tax:TaxRate) {
    if (!validLine(unitPrice, quantity)) return false;
    const proposed = new OrderLine({listPrice:unitPrice, listPriceIncludesTax:false, quantity,
        adjustments:[], taxLines:[tax.apply(unitPrice)]});
    return proposed.linePriceWithTax <= maxAmountMinor - quoteFixture.shippingMinor;
}

// Vendure owns rounding and cart totals. Check that the priced order still uses
// the approved single-SKU, tax-exclusive fixture before issuing a quote.
export function matchesNativeQuote(order:Order, unitPrice:number, zoneId:ID, tax:TaxRate) {
    const [line] = order.lines;
    if (!line || order.lines.length !== 1 || !validLine(unitPrice, line.quantity) || unitPrice !== line.listPrice ||
        line.listPriceIncludesTax || line.adjustments.length || line.taxLines.length !== 1) return false;

    const [appliedTax] = line.taxLines;
    return String(order.taxZoneId) === String(zoneId) &&
        appliedTax.description === tax.name && appliedTax.taxRate === tax.value &&
        order.subTotal === line.linePrice && order.subTotalWithTax === line.linePriceWithTax &&
        order.shipping === quoteFixture.shippingMinor && order.shippingWithTax === order.shipping &&
        Number.isSafeInteger(order.totalWithTax) && order.totalWithTax > 0 && order.totalWithTax <= maxAmountMinor;
}
