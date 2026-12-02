const test=require('node:test');
const assert=require('node:assert/strict');
const {Order, OrderLine, TaxRate}=require('@vendure/core');
const {canReprice,matchesNativeQuote}=require('../dist/commerce/plugins/local-quote/amounts');
const {completeAddress,routeCovers,knownTax}=require('../dist/commerce/fixtures/m1-quote');

const tax=new TaxRate({name:'Synthetic goods tax',value:8});
function nativeOrder(price,quantity) {
    const line=new OrderLine({listPrice:price,listPriceIncludesTax:false,quantity,adjustments:[],taxLines:[tax.apply(price)]});
    return new Order({lines:[line],taxZoneId:1,subTotal:line.linePrice,subTotalWithTax:line.linePriceWithTax,
        shipping:600,shippingWithTax:600});
}

test('quotes use native order line rounding and the native total, including fractional cents',()=>{
    for(const [price,quantity,total] of [[3200,1,4056],[3200,2,7512],[1007,3,3863]]) {
        const order=nativeOrder(price,quantity);
        assert.equal(order.totalWithTax,total);
        assert.equal(canReprice(price,quantity,tax),true);
        assert.equal(matchesNativeQuote(order,price,1,tax),true);
    }
});

test('quote rejects out-of-scope, stale and overflowing native amounts',()=>{
    for(const [price,quantity] of [[10.2,1],[-1,1],[0,1],[3200,0],[3200,1.5],[2147483647,2]]) {
        assert.equal(matchesNativeQuote(nativeOrder(price,quantity),price,1,tax),false);
        assert.equal(canReprice(price,quantity,tax),false);
    }
    const order=nativeOrder(3200,1);
    assert.equal(matchesNativeQuote(order,3100,1,tax),false);
    assert.equal(matchesNativeQuote(order,3200,2,tax),false);
    order.lines[0].taxLines[0].description='Different tax';
    assert.equal(matchesNativeQuote(order,3200,1,tax),false);
});

test('a route, a covered tax postcode, and a complete address are independently checked',()=>{
    const address={fullName:'Guest Fixture',streetLine1:'1 Fixture Way',city:'Testville',province:'CA',postalCode:'90001',countryCode:'US'};
    assert.equal(completeAddress(address),true);
    assert.equal(completeAddress({...address,streetLine1:' '}),false);
    assert.equal(routeCovers({...address,postalCode:'94105'}),false);
    assert.equal(routeCovers({...address,postalCode:'90003'}),true);
    assert.equal(knownTax({...address,postalCode:'90003'}),false);
    assert.equal(knownTax({...address,postalCode:'90002-1234'}),true);
});
