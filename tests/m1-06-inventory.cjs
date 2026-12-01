const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {Client}=require('pg');
const {ConfigService,EventBus,OrderService,OrderStateTransitionEvent,ProductVariantService,RequestContext,RequestContextService,
    DefaultSearchPlugin,SessionService,bootstrapWorker}=require('@vendure/core');
const {QueryFailedError}=require('typeorm');
const {config}=require('./dist/commerce/config');
const {InventoryHoldService}=require('./dist/commerce/plugins/local-inventory/inventory-hold-service');
const {issueQuoteTicket,readQuoteTicket}=require('./dist/commerce/plugins/local-quote/quote-proof');

const db=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),database:process.env.DB_NAME,
    user:'commerce',password:process.env.DB_PASSWORD});
const key=Buffer.from(process.env.GUEST_CONTACT_KEY,'hex');
const shipping={fullName:'Inventory Fixture',streetLine1:'4 Test Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};
const quote='{localCheckoutQuote{ticket totalMinor status confirmedUntil}}';
const remove='mutation($line:ID!){removeLocalCartLine(orderLineId:$line){__typename ... on Order{id lines{id quantity productVariant{sku}}}}}';

async function send(query,variables={},session={},api='shop',channel='A') {
    const headers={'content-type':'application/json','vendure-token':process.env['CHANNEL_'+channel]};
    if(session.token) headers.authorization='Bearer '+session.token;
    const response=await fetch('http://127.0.0.1:4320/'+api+'-api',{
        method:'POST',headers,body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(10000),
    });
    if(response.headers.has('vendure-auth-token')) session.token=response.headers.get('vendure-auth-token');
    return response.json();
}

async function data(query,variables,session,api,channel) {
    const result=await send(query,variables,session,api,channel);
    assert.ok(!result.errors,result.errors?.[0]?.message??'GraphQL operation failed');
    return result.data;
}

async function setAddress(cart,input) {
    const result=await data('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',
        {input},cart);
    assert.equal(result.setOrderShippingAddress.__typename,'Order');
}

async function context(app,cart,channel='A') {
    const base=await app.get(RequestContextService).create({apiType:'shop',channelOrToken:process.env['CHANNEL_'+channel]});
    const session=await app.get(SessionService).getSessionFromToken(cart.token);
    assert.ok(session);
    return new RequestContext({apiType:'shop',channel:base.channel,session,languageCode:base.languageCode,
        isAuthorized:false,authorizedAsOwnerOnly:true});
}

async function buyer(app,variant) {
    const cart={};
    const {addItemToOrder:order}=await data('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id lines{id}}}}',
        {id:variant},cart);
    const {setCustomerForOrder:contact}=await data(
        'mutation{setCustomerForOrder(input:{firstName:"Inventory",lastName:"Fixture",emailAddress:"guest@example.invalid"}){__typename}}',
        {},cart);
    assert.equal(contact.__typename,'Order');
    await setAddress(cart,shipping);
    const {eligibleShippingMethods:[method]}=await data('{eligibleShippingMethods{id}}',{},cart);
    const {setOrderShippingMethod:selected}=await data('mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',
        {ids:[method.id]},cart);
    assert.equal(selected.__typename,'Order');
    return {cart,order,ctx:await context(app,cart)};
}

async function confirm(buyer,short=false) {
    const {localCheckoutQuote:current}=await data(quote,{},buyer.cart);
    assert.equal(current.totalMinor,'4056');
    assert.ok(current.ticket);
    const expiresAt=short ? Date.now()+5000 : readQuoteTicket(key,current.ticket).expiresAt;
    const ticket=short ? issueQuoteTicket(key,'USD',expiresAt,readQuoteTicket(key,current.ticket).fingerprint) : current.ticket;
    const {confirmLocalCheckoutQuote:result}=await data(
        'mutation($t:String!){confirmLocalCheckoutQuote(ticket:$t){status}}',{t:ticket},buyer.cart);
    assert.equal(result.status,'CONFIRMED');
    const {rows:[last]}=await db.query('SELECT "quoteVersion" FROM order_price_snapshot WHERE "orderId"=$1 ORDER BY "confirmedAt" DESC LIMIT 1',
        [buyer.order.id]);
    return {version:last.quoteVersion,expiresAt};
}

async function stock() {
    const {rows:[level]}=await db.query(`
        SELECT sl.id,sl."stockOnHand" AS hand,sl."stockAllocated" AS allocated
        FROM stock_level sl JOIN stock_location location ON location.id=sl."stockLocationId"
        JOIN product_variant variant ON variant.id=sl."productVariantId"
        WHERE location.name='Fixture stock A' AND variant.sku='FIX-TEE'
    `);
    return level;
}

async function counts() {
    const {rows:[result]}=await db.query(`
        SELECT
            (SELECT count(*)::int FROM stock_movement WHERE type='ALLOCATION') AS allocations,
            (SELECT count(*)::int FROM stock_movement WHERE type='RELEASE') AS releases,
            (SELECT count(*)::int FROM inventory_hold WHERE "releasedAt" IS NULL) AS active,
            (SELECT count(*)::int FROM payment) AS payments
    `);
    return result;
}

async function state(buyer) {
    return (await data('{activeOrder{state}}',{},buyer.cart)).activeOrder.state;
}

async function stockWaiters() {
    for(let i=0;i<160;i++) {
        await db.query('SELECT pg_stat_clear_snapshot()');
        const {rows:[result]}=await db.query(`SELECT count(*)::int AS waiters FROM pg_stat_activity
            WHERE wait_event_type='Lock' AND query LIKE '%stock_level%' AND query LIKE '%FOR UPDATE%'`);
        if(result.waiters>=2) return;
        await wait(25);
    }
    assert.fail('Both checkout transactions must queue on the PostgreSQL stock-level lock');
}

async function adminSession() {
    const admin={};
    await data('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',
        {p:process.env.ADMIN_PASSWORD},admin,'admin');
    return admin;
}

async function adminSetup() {
    const admin=await adminSession();
    const {product}=await data('{product(slug:"field-tee"){variants{id}}}');
    const variant=product.variants[0].id;
    const {stockLocations}=await data('{stockLocations{items{id name}}}',{},admin,'admin');
    const location=stockLocations.items.find(item=>item.name==='Fixture stock A');
    await data('mutation($input:[UpdateProductVariantInput!]!){updateProductVariants(input:$input){id}}',
        {input:[{id:variant,trackInventory:'TRUE',stockLevels:[{stockLocationId:location.id,stockOnHand:1}]}]},admin,'admin');
    return {admin,variant};
}

async function reserveAndCancel(app) {
    const service=app.get(InventoryHoldService);
    const {admin,variant}=await adminSetup();
    const first=await buyer(app,variant);
    const second=await buyer(app,variant);
    const stale=await confirm(first);
    Object.assign(second,await confirm(second));
    assert.equal((await service.reserve(first.ctx,second.version)).status,'REVIEW_QUOTE');
    assert.equal((await service.reserve(await context(app,first.cart,'B'),stale.version)).status,'REVIEW_QUOTE');
    const direct=await data('mutation($id:ID!){transitionOrderToState(id:$id,state:"ArrangingPayment"){__typename}}',
        {id:first.order.id},admin,'admin');
    assert.equal(direct.transitionOrderToState.__typename,'OrderStateTransitionError');
    await setAddress(first.cart,{...shipping,streetLine1:'5 Test Way'});
    assert.equal((await service.reserve(first.ctx,stale.version)).status,'REVIEW_QUOTE');
    Object.assign(first,await confirm(first));
    assert.deepEqual(await counts(),{allocations:0,releases:0,active:0,payments:0});

    let forcePriceChange=true;
    app.get(EventBus).registerBlockingEventHandler({
        event:OrderStateTransitionEvent,id:'test-inventory-price-recheck',
        async handler({ctx,toState,order}) {
            if(forcePriceChange && toState==='ArrangingPayment' && String(order.id)===first.order.id) {
                forcePriceChange=false;
                await app.get(ProductVariantService).update(ctx,[{id:Number(variant),price:3300}]);
            }
        },
    });
    assert.equal((await service.reserve(first.ctx,first.version)).status,'REVIEW_QUOTE');
    assert.equal(forcePriceChange,false);
    assert.deepEqual(await counts(),{allocations:0,releases:0,active:0,payments:0});
    assert.equal(await state(first),'AddingItems');
    assert.equal((await stock()).allocated,0);
    console.log('PASS substituted session/channel and stale quote rejected; repricing during native transition rolls back state and allocation');

    const initial=await stock();
    assert.deepEqual([initial.hand,initial.allocated],[1,0]);
    await db.query('BEGIN');
    let contenders;
    try {
        await db.query('SELECT id FROM stock_level WHERE id=$1 FOR UPDATE',[initial.id]);
        contenders=Promise.all([service.reserve(first.ctx,first.version),service.reserve(second.ctx,second.version)]);
        await stockWaiters();
    } finally {
        await db.query('ROLLBACK');
    }
    const results=await contenders;
    assert.deepEqual(results.map(result=>result.status).sort(),['HELD','UNAVAILABLE']);
    const winner=results[0].status==='HELD'?first:second;
    const other=winner===first?second:first;
    const winnerResult=results.find(result=>result.status==='HELD');
    assert.ok(winnerResult.expiresAt.getTime()<=winner.expiresAt);
    assert.deepEqual(await counts(),{allocations:1,releases:0,active:1,payments:0});
    assert.deepEqual([(await stock()).hand,(await stock()).allocated],[1,1]);
    assert.equal(await state(winner),'ArrangingPayment');
    assert.equal(await state(other),'AddingItems');
    const same=await service.reserve(winner.ctx,winner.version);
    assert.deepEqual(same,winnerResult);
    console.log('PASS both sessions wait on the same real stock lock; one native allocation, same expiry on retry, on-hand 1 and available 0');

    for(const query of [
        'mutation($line:ID!){adjustOrderLine(orderLineId:$line,quantity:2){__typename}}',
        'mutation($line:ID!){removeOrderLine(orderLineId:$line){__typename}}',
        remove,
    ]) assert.ok((await send(query,{line:winner.order.lines[0].id},winner.cart)).errors);
    const addressEdit=await send('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',
        {input:{...shipping,streetLine1:'6 Test Way'}},winner.cart);
    assert.ok(addressEdit.errors);
    const escape=await data('mutation($id:ID!){transitionOrderToState(id:$id,state:"AddingItems"){__typename}}',
        {id:winner.order.id},admin,'admin');
    assert.equal(escape.transitionOrderToState.__typename,'OrderStateTransitionError');
    assert.ok((await send('mutation{transitionOrderToState(state:"ArrangingPayment"){__typename}}',{},winner.cart)).errors);
    assert.equal((await service.cancel(other.ctx,winner.version)).status,'REVIEW_QUOTE');
    const orders=app.get(OrderService);
    const getPayments=orders.getOrderPayments;
    try {
        orders.getOrderPayments=async()=>[{state:'Authorized'}];
        assert.equal((await service.cancel(winner.ctx,winner.version)).status,'HELD');
        assert.deepEqual(await counts(),{allocations:1,releases:0,active:1,payments:0});
    } finally {
        orders.getOrderPayments=getPayments;
    }
    console.log('PASS frozen cart and direct native transition guards; mocked native payment presence retains the hold');

    const cancellations=await Promise.all(Array.from({length:3},()=>service.cancel(winner.ctx,winner.version)));
    assert.ok(cancellations.every(result=>result.status==='RELEASED' && result.reason==='CANCELLED'));
    assert.deepEqual(await counts(),{allocations:1,releases:1,active:0,payments:0});
    assert.deepEqual([(await stock()).hand,(await stock()).allocated],[1,0]);
    assert.equal(await state(winner),'AddingItems');
    await setAddress(winner.cart,{...shipping,streetLine1:'7 Test Way'});
    assert.equal((await service.reserve(winner.ctx,winner.version)).status,'REVIEW_QUOTE');
    console.log('PASS three concurrent cancellations create one release, restore availability and allow a fresh quote on the same order');

    const short=await confirm(winner,true);
    assert.equal((await service.reserve(winner.ctx,short.version)).status,'HELD');
    await wait(Math.max(0,short.expiresAt-Date.now()+30));
    assert.equal((await service.reserve(winner.ctx,short.version)).status,'REVIEW_QUOTE');
    assert.deepEqual(await counts(),{allocations:2,releases:1,active:1,payments:0});
    assert.equal(await state(winner),'ArrangingPayment');
    console.log('PASS expired hold is durable while the Worker is stopped; old quote cannot extend it');
}

async function recover(app) {
    const service=app.get(InventoryHoldService);
    for(let i=0;i<40 && (await counts()).active;i++) await wait(1000);
    assert.deepEqual(await counts(),{allocations:2,releases:2,active:0,payments:0});
    const {rows:[history]}=await db.query(`
        SELECT o.state, h."releaseReason" AS reason, a.quantity AS allocated, r.quantity AS released
        FROM inventory_hold h JOIN "order" o ON o.id=h."orderId"
        JOIN stock_movement a ON a.id=h."allocationId" JOIN stock_movement r ON r.id=h."releaseId"
        WHERE h."releaseReason"='EXPIRED'
    `);
    assert.deepEqual(history,{state:'AddingItems',reason:'EXPIRED',allocated:1,released:1});
    assert.deepEqual([(await stock()).hand,(await stock()).allocated],[1,0]);
    await Promise.all([service.releaseExpired(),service.releaseExpired()]);
    assert.deepEqual(await counts(),{allocations:2,releases:2,active:0,payments:0});
    const {rows:[expiredCart]}=await db.query(`
        SELECT s.token,q.basis->'lines'->0->>'id' AS line
        FROM inventory_hold h JOIN order_price_snapshot q ON q."quoteVersion"=h."quoteVersion"
        JOIN session s ON s."activeOrderId"=h."orderId" WHERE h."releaseReason"='EXPIRED'
    `);
    assert.ok(expiredCart);
    const expiredRemoval=await data(remove,{line:expiredCart.line},expiredCart);
    assert.equal(expiredRemoval.removeLocalCartLine.__typename,'Order');
    assert.deepEqual(expiredRemoval.removeLocalCartLine.lines,[]);
    assert.deepEqual(await counts(),{allocations:2,releases:2,active:0,payments:0});
    const {product}=await data('{product(slug:"field-tee"){variants{id}}}');
    const later=await buyer(app,product.variants[0].id);
    const current=await confirm(later);
    assert.equal((await service.reserve(later.ctx,current.version)).status,'HELD');
    assert.equal((await service.cancel(later.ctx,current.version)).status,'RELEASED');
    assert.deepEqual(await counts(),{allocations:3,releases:3,active:0,payments:0});
    assert.deepEqual([(await stock()).hand,(await stock()).allocated],[1,0]);
    console.log('PASS deployed Worker restart releases overdue hold once; repeated sweeps do nothing and a new buyer can hold the same unit');
    console.log('PASS the released line can be removed after expiry with no additional inventory movement');
    await testCartRemoval(app,later);
}

async function testCartRemoval(app,later) {
    const {cart,order}=later;
    const line=order.lines[0].id;
    const source=await stockHistory();
    const otherCart={};
    const {product}=await data('{product(slug:"field-tee"){id variants{id}}}');
    await data('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){__typename}}',
        {id:product.variants[0].id},otherCart);
    assert.ok((await send(remove,{line},otherCart)).errors?.length);

    const legacy=await data('mutation($line:ID!){removeOrderLine(orderLineId:$line){__typename}}',{line},cart);
    assert.equal(legacy.removeOrderLine.__typename,'OrderInterceptorError');
    const zero=await data('mutation($line:ID!){adjustOrderLine(orderLineId:$line,quantity:0){__typename}}',{line},cart);
    assert.equal(zero.adjustOrderLine.__typename,'OrderInterceptorError');

    const admin=await adminSession();
    const {stockLocations}=await data('{stockLocations{items{id name}}}',{},admin,'admin');
    const location=stockLocations.items.find(item=>item.name==='Fixture stock A');
    const setVariantStock=(id,stockOnHand)=>data(
        'mutation($input:[UpdateProductVariantInput!]!){updateProductVariants(input:$input){id}}',
        {input:[{id,stockLevels:[{stockLocationId:location.id,stockOnHand}]}]},admin,'admin');
    await setVariantStock(product.variants[0].id,0);
    const noStock=await data('mutation($line:ID!){adjustOrderLine(orderLineId:$line,quantity:1){__typename}}',{line},cart);
    assert.equal(noStock.adjustOrderLine.__typename,'OrderInterceptorError');
    await setVariantStock(product.variants[0].id,1);
    const {createProduct:retainedProduct}=await data('mutation($input:CreateProductInput!){createProduct(input:$input){id}}',
        {input:{translations:[{languageCode:'en',name:'Retained fixture item',slug:'retained-fixture-item',description:'Synthetic fixture'}]}},admin,'admin');
    const {createProductVariants:[variant]}=await data('mutation($input:[CreateProductVariantInput!]!){createProductVariants(input:$input){id}}',
        {input:[{productId:retainedProduct.id,sku:'FIX-CART-KEEP',price:1400,trackInventory:'TRUE',
            stockLevels:[{stockLocationId:location.id,stockOnHand:3}],
            translations:[{languageCode:'en',name:'Retained fixture variant'}]}]},admin,'admin');
    const added=await data('mutation($variant:ID!){addItemToOrder(productVariantId:$variant,quantity:2){__typename}}',
        {variant:variant.id},cart);
    assert.equal(added.addItemToOrder.__typename,'Order');

    await setVariantStock(variant.id,0);
    const {rows:[{count:ordersBefore}]}=await db.query('SELECT count(*)::int AS count FROM "order"');
    assert.ok((await send(remove,{line},cart)).errors?.length);
    const {rows:[{count:ordersAfter}]}=await db.query('SELECT count(*)::int AS count FROM "order"');
    assert.equal(ordersAfter,ordersBefore);
    const preserved=(await data('{activeOrder{id lines{id}}}',{},cart)).activeOrder;
    assert.equal(preserved.id,order.id);
    assert.equal(preserved.lines.length,2);
    await setVariantStock(variant.id,3);

    const attempts=await Promise.all([send(remove,{line},cart),send(remove,{line},cart)]);
    const successful=attempts.map(result=>result.data?.removeLocalCartLine).filter(result=>result?.__typename==='Order');
    assert.equal(successful.length,1);
    assert.ok(attempts.some(result=>result.errors?.length));
    const [replacement]=successful;
    assert.notEqual(replacement.id,order.id);
    assert.deepEqual(replacement.lines.map(item=>[item.productVariant.sku,item.quantity]),[['FIX-CART-KEEP',2]]);
    const legacyStrategy=app.get(ConfigService).orderOptions.activeOrderStrategy;
    assert.equal(await legacyStrategy.determineActiveOrder(later.ctx),undefined);
    const {activeOrder,guestContactSaved}=await data(
        '{guestContactSaved activeOrder{id shippingAddress{postalCode} shippingLines{shippingMethod{name}}}}',{},cart);
    assert.equal(activeOrder.id,replacement.id);
    assert.equal(activeOrder.shippingAddress.postalCode,'90001');
    assert.equal(activeOrder.shippingLines[0].shippingMethod.name,'Standard test delivery');
    assert.equal(guestContactSaved,true);

    const {rows:[archived]}=await db.query('SELECT state,active FROM "order" WHERE id=$1',[order.id]);
    assert.deepEqual(archived,{state:'Cancelled',active:false});
    const {rows:contacts}=await db.query(`SELECT "customerId","customFieldsGuestcontact" AS encoded,
        "customFieldsGuestcontactdigest" AS digest FROM "order" WHERE id IN ($1,$2)`,[order.id,replacement.id]);
    assert.equal(contacts.length,2);
    assert.ok(contacts[0].customerId!==contacts[1].customerId &&
        contacts[0].encoded!==contacts[1].encoded && contacts[0].digest===contacts[1].digest);
    assert.ok(JSON.stringify(await stockHistory())===JSON.stringify(source));
    assert.deepEqual([(await stock()).hand,(await stock()).allocated],[1,0]);
    assert.ok((await send(remove,{line},cart)).errors?.length);

    const normal=await data(remove,{line:replacement.lines[0].id},cart);
    assert.equal(normal.removeLocalCartLine.id,replacement.id);
    assert.deepEqual(normal.removeLocalCartLine.lines,[]);
    assert.equal((await data('{activeOrder{id}}',{},cart)).activeOrder.id,replacement.id);
    console.log('PASS released line removal retains stock, quote, delivery and protected contact history; one replacement under concurrency; ordinary remove retains the cart');
    console.log('PASS removal rolls back when a remaining item cannot be restored; original cart and session stay usable');
}

async function stockHistory() {
    const {rows}=await db.query(`
        SELECT h."quoteVersion",h."orderId",h."allocationId",h."releaseId",a."orderLineId" AS allocation_line,
            r."orderLineId" AS release_line,s.basis
        FROM inventory_hold h JOIN order_price_snapshot s ON s."quoteVersion"=h."quoteVersion"
        JOIN stock_movement a ON a.id=h."allocationId" JOIN stock_movement r ON r.id=h."releaseId"
        ORDER BY h."allocationId"
    `);
    return rows;
}

async function browserHold(app) {
    const {rows}=await db.query(`
        SELECT s.token,q."quoteVersion"
        FROM order_price_snapshot q JOIN session s ON s."activeOrderId"=q."orderId"
    `);
    assert.equal(rows.length,1);
    const [fixture]=rows;
    const ctx=await context(app,{token:fixture.token});
    const service=app.get(InventoryHoldService);
    assert.equal((await service.reserve(ctx,fixture.quoteVersion)).status,'HELD');
    assert.equal((await service.cancel(ctx,fixture.quoteVersion)).status,'RELEASED');
}

async function main() {
    await db.connect();
    // Only the deployed processes schedule expiry and index search. The temporary service
    // context must not start fire-and-forget search queue writes as its connection closes.
    const worker=await bootstrapWorker({
        ...config,
        schedulerOptions:{...config.schedulerOptions,tasks:[]},
        plugins:config.plugins.filter(plugin=>plugin!==DefaultSearchPlugin),
    });
    try {
        if(process.env.INVENTORY_TEST_STAGE==='reserve') await reserveAndCancel(worker.app);
        else if(process.env.INVENTORY_TEST_STAGE==='browser-hold') await browserHold(worker.app);
        else {
            assert.equal(process.env.INVENTORY_TEST_STAGE,'recover');
            await recover(worker.app);
        }
    } finally {
        await worker.app.close();
    }
}

main().catch(error=>{
    if(error instanceof QueryFailedError) console.error('Inventory test database query failed ('+(error.driverError?.code??'connection')+')');
    else console.error(error.stack);
    process.exitCode=1;
}).finally(()=>db.end());
