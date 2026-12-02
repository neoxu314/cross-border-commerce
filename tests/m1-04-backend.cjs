const assert=require('node:assert/strict');
const cart={};
const quoteSelection='{localCheckoutQuote{status reason currency policyVersion itemsMinor taxMinor deliveryMinor totalMinor}}';
const address={fullName:'Guest Fixture',streetLine1:'1 Fixture Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};

async function send(query,variables={},session=cart,channel='A',api='shop') {
    const headers={'content-type':'application/json','vendure-token':process.env['CHANNEL_'+channel]};
    if(session.token) headers.authorization='Bearer '+session.token;
    const r=await fetch('http://127.0.0.1:4320/'+api+'-api',{
        method:'POST',headers,body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(8000),
    });
    if(r.headers.has('vendure-auth-token')) session.token=r.headers.get('vendure-auth-token');
    return r.json();
}

async function data(query,variables={},session=cart,channel='A',api='shop') {
    const result=await send(query,variables,session,channel,api);
    assert.ok(!result.errors, result.errors?.[0]?.message??'GraphQL operation failed');
    return result.data;
}

async function setAddress(input) {
    const result=await data('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',{input});
    assert.equal(result.setOrderShippingAddress.__typename,'Order');
}

async function selectRoute() {
    const {eligibleShippingMethods:[method]}=await data('{eligibleShippingMethods{id name}}');
    assert.ok(method);
    const result=await data('mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',{ids:[method.id]});
    assert.equal(result.setOrderShippingMethod.__typename,'Order');
}

async function expectBlocked(reason,session=cart,channel='A') {
    const {localCheckoutQuote:quote}=await data(quoteSelection,{},session,channel);
    assert.equal(quote.status,'BLOCKED');
    assert.equal(quote.reason,reason);
    for(const key of ['itemsMinor','taxMinor','deliveryMinor','totalMinor']) assert.equal(quote[key],null);
}

async function expectReady(items,tax,delivery,total) {
    const {localCheckoutQuote:quote}=await data(quoteSelection);
    assert.deepEqual(quote,{
        status:'READY',reason:null,currency:'USD',policyVersion:'m1-us-ca-v1',
        itemsMinor:String(items),taxMinor:String(tax),deliveryMinor:String(delivery),totalMinor:String(total),
    });
    const {activeOrder}=await data('{activeOrder{subTotal subTotalWithTax shippingWithTax totalWithTax}}');
    assert.deepEqual(activeOrder,{subTotal:items,subTotalWithTax:items+tax,shippingWithTax:delivery,totalWithTax:total});
}

async function main() {
    const {product}=await data('{product(slug:"field-tee"){id variants{id priceWithTax}}}',{}, {});
    assert.equal(product.variants[0].priceWithTax,3200);
    const variant=product.variants[0].id;
    const {addItemToOrder:order}=await data('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id lines{id}}}}',{id:variant});
    const line=order.lines[0].id;

    await expectBlocked('ADDRESS_REQUIRED');
    await setAddress(address);
    await expectBlocked('SELECT_DELIVERY');
    await selectRoute();
    await expectReady(3200,256,600,4056);
    await Promise.all([expectReady(3200,256,600,4056),expectReady(3200,256,600,4056)]);
    const quantity=async qty=>{
        const result=await data('mutation($id:ID!,$qty:Int!){adjustOrderLine(orderLineId:$id,quantity:$qty){__typename}}',{id:line,qty});
        assert.equal(result.adjustOrderLine.__typename,'Order');
    };
    await quantity(2);
    await expectReady(6400,512,600,7512);
    console.log('PASS USD cents 3200 + 256 + 600 = 4056; 6400 + 512 + 600 = 7512; concurrent repeat quotes and native totals agree');

    await setAddress({...address,postalCode:'90003'});
    await expectBlocked('UNKNOWN_TAX');
    await setAddress({...address,postalCode:'94105'});
    await expectBlocked('NO_ROUTE');
    await setAddress({...address,province:'NY',postalCode:'10001'});
    await expectBlocked('MARKET_CLOSED');
    await setAddress({...address,postalCode:'90002'});
    await selectRoute();
    await expectReady(6400,512,600,7512);
    assert.equal((await data('{activeOrder{id totalQuantity}}')).activeOrder.id,order.id);
    assert.equal((await data('{activeOrder{id totalQuantity}}')).activeOrder.totalQuantity,2);
    console.log('PASS missing address/route, unknown tax and browse-only market with no amount; cart survives and re-quotes');

    await expectBlocked('NO_CART',{});
    await expectBlocked('MARKET_CLOSED',cart,'B');
    assert.ok((await send('{localCheckoutQuote(amount:1){status}}')).errors);
    assert.ok((await send('mutation{setCurrencyCodeForOrder(currencyCode:EUR){__typename}}')).errors);
    assert.ok((await send('mutation{transitionOrderToState(state:"ArrangingPayment"){__typename}}')).errors);
    assert.ok((await send('mutation{addPaymentToOrder(input:{method:"test",metadata:{}}){__typename}}')).errors);
    const {__type}=await data('{__type(name:"LocalCheckoutQuote"){fields{name}}}');
    assert.ok(__type.fields.every(field=>!/cost|margin|address/i.test(field.name)));
    console.log('PASS session/channel ownership, no client amount, no public cost, currency/payment guards');

    const admin={};
    await data('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',{p:process.env.ADMIN_PASSWORD},admin,'A','admin');
    assert.ok(admin.token);
    const {taxRates}=await data('{taxRates{items{id name}}}',{},admin,'A','admin');
    const rate=taxRates.items.find(candidate=>candidate.name==='M1 synthetic goods tax');
    assert.ok(rate);
    const toggleTax=enabled=>data('mutation($id:ID!,$enabled:Boolean!){updateTaxRate(input:{id:$id,enabled:$enabled}){enabled}}',
        {id:rate.id,enabled},admin,'A','admin');
    await toggleTax(false);
    await expectBlocked('UNKNOWN_TAX');
    await toggleTax(true);

    const {shippingMethods}=await data('{shippingMethods{items{id code}}}',{},admin,'A','admin');
    const method=shippingMethods.items.find(candidate=>candidate.code==='m1-synthetic-standard');
    assert.ok(method);
    const setShippingPrice=rate=>data(
        'mutation($input:UpdateShippingMethodInput!){updateShippingMethod(input:$input){id}}',
        {input:{id:method.id,calculator:{code:'default-shipping-calculator',
            arguments:[{name:'rate',value:rate},{name:'includesTax',value:'exclude'},{name:'taxRate',value:'0'}]},
            translations:[{languageCode:'en',name:'Standard test delivery',description:'Synthetic route for local checkout testing.'}]}},admin,'A','admin');
    await setShippingPrice('0');
    await selectRoute();
    assert.equal((await data('{activeOrder{shippingWithTax}}')).activeOrder.shippingWithTax,0);
    await expectBlocked('PRICE_UNAVAILABLE');
    await setShippingPrice('600');
    await expectReady(6400,512,600,7512);
    console.log('PASS disabled source rate blocks; a stale pre-quote delivery amount refreshes only after fixture recovery');

    await data('mutation($id:ID!){updateProductVariants(input:[{id:$id,price:1007}]){price}}',{id:variant},admin,'A','admin');
    await quantity(3);
    await expectReady(3021,242,600,3863);
    console.log('PASS fractional-cent native recalculation 3021 + 242 + 600 = 3863');
    await data('mutation($id:ID!){updateProductVariants(input:[{id:$id,price:800000000}]){price}}',{id:variant},admin,'A','admin');
    await expectBlocked('PRICE_UNAVAILABLE');
    assert.equal((await data('{activeOrder{totalWithTax}}')).activeOrder.totalWithTax,3863);
    console.log('PASS overflow after repricing is blocked and the existing cart remains readable');
    await data('mutation($id:ID!){updateProduct(input:{id:$id,enabled:false}){enabled}}',{id:product.id},admin,'A','admin');
    await expectBlocked('ITEM_UNAVAILABLE');
    console.log('PASS an existing cart cannot quote a disabled SKU');
}

main().catch(e=>{console.error(e.stack);process.exitCode=1});
