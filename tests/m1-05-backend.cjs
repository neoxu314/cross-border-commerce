const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {Client}=require('pg');
const {issueQuoteTicket,readQuoteTicket}=require('./dist/commerce/plugins/local-quote/quote-proof');

const db=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),database:process.env.DB_NAME,
    user:'commerce',password:process.env.DB_PASSWORD});
const key=Buffer.from(process.env.GUEST_CONTACT_KEY,'hex');
const cart={};
const address={fullName:'Guest Fixture',streetLine1:'1 Fixture Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};
const preview='{localCheckoutQuote{status reason currency itemsMinor taxMinor deliveryMinor totalMinor ticket expiresAt confirmedUntil}}';
const confirmMutation='mutation($ticket:String!){confirmLocalCheckoutQuote(ticket:$ticket){status}}';

async function send(query,variables={},session=cart,channel='A',api='shop') {
    const headers={'content-type':'application/json','vendure-token':process.env['CHANNEL_'+channel]};
    if(session.token) headers.authorization='Bearer '+session.token;
    const r=await fetch('http://127.0.0.1:4320/'+api+'-api',{
        method:'POST',headers,body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(12000),
    });
    if(r.headers.has('vendure-auth-token')) session.token=r.headers.get('vendure-auth-token');
    return r.json();
}

async function data(query,variables,session,channel,api) {
    const result=await send(query,variables,session,channel,api);
    assert.ok(!result.errors,result.errors?.[0]?.message??'GraphQL operation failed');
    return result.data;
}

async function quote(session=cart) {
    return (await data(preview,{},session)).localCheckoutQuote;
}

async function confirm(ticket,session=cart,channel='A') {
    return (await data(confirmMutation,{ticket},session,channel)).confirmLocalCheckoutQuote.status;
}

async function shipping(input,session=cart) {
    const result=await data('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',{input},session);
    assert.equal(result.setOrderShippingAddress.__typename,'Order');
}

async function prepare(variant,session=cart) {
    const result=await data('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id lines{id}}}}',
        {id:variant},session);
    const order=result.addItemToOrder;
    const incomplete=await quote(session);
    assert.equal(incomplete.reason,'ADDRESS_REQUIRED');
    assert.equal(incomplete.ticket,null);
    await shipping(address,session);
    const {eligibleShippingMethods:[method]}=await data('{eligibleShippingMethods{id}}',{},session);
    const selected=await data('mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',
        {ids:[method.id]},session);
    assert.equal(selected.setOrderShippingMethod.__typename,'Order');
    return order;
}

async function snapshots() {
    return (await db.query('SELECT * FROM order_price_snapshot ORDER BY "confirmedAt", "quoteVersion"')).rows;
}

async function waitForOrderLocks(count) {
    for(let i=0;i<120;i++) {
        await db.query('SELECT pg_stat_clear_snapshot()');
        const {rows:[row]}=await db.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FOR UPDATE%'");
        if(row.waiting>=count) return;
        await wait(25);
    }
    assert.fail('Expected '+count+' requests waiting for the PostgreSQL order lock');
}

async function main() {
    await db.connect();
    const {product}=await data('{product(slug:"field-tee"){variants{id}}}',{}, {});
    const variant=product.variants[0].id;
    const order=await prepare(variant);
    const other={};
    await prepare(variant,other);
    const first=await quote();
    assert.deepEqual([first.currency,first.itemsMinor,first.taxMinor,first.deliveryMinor,first.totalMinor],
        ['USD','3200','256','600','4056']);
    assert.ok(first.ticket && Date.parse(first.expiresAt)>Date.now());
    assert.equal(first.confirmedUntil,null);
    assert.equal((await snapshots()).length,0);
    const {fingerprint}=readQuoteTicket(key,first.ticket);
    const expired=issueQuoteTicket(key,'USD',Date.now()-1,fingerprint);
    const wrongCurrency=issueQuoteTicket(key,'EUR',Date.parse(first.expiresAt),fingerprint);
    const altered=first.ticket.slice(0,-1)+(first.ticket.endsWith('0')?'1':'0');
    for(const ticket of [expired,wrongCurrency,altered,'invalid']) assert.equal(await confirm(ticket),'REVIEW_QUOTE');
    assert.equal(await confirm(first.ticket,other),'REVIEW_QUOTE');
    assert.equal(await confirm(first.ticket,cart,'B'),'REVIEW_QUOTE');
    assert.ok((await send('mutation($t:String!){confirmLocalCheckoutQuote(ticket:$t,amount:1){status}}',{t:first.ticket})).errors);
    assert.equal((await snapshots()).length,0);
    console.log('PASS previews write no snapshot; signed expiry, wrong currency, tampering, cross-session/channel and client amount are rejected');

    const anotherTab=await quote();
    const statuses=await Promise.all([confirm(first.ticket),confirm(first.ticket),confirm(anotherTab.ticket)]);
    assert.ok(statuses.every(status=>status==='CONFIRMED'));
    const saved=await snapshots();
    assert.equal(saved.length,1);
    const [original]=saved;
    assert.equal(String(original.orderId),order.id);
    assert.ok(original.confirmedAt<original.expiresAt);
    assert.match(original.addressDigest,/^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(original).includes(address.streetLine1));
    assert.deepEqual([original.basis.itemsMinor,original.basis.taxMinor,original.basis.deliveryMinor,original.basis.totalMinor],
        ['3200','256','600','4056']);
    assert.equal(original.basis.lines[0].quantity,1);
    assert.equal(original.basis.channel,'fixture-a');
    assert.equal(original.basis.currency,'USD');
    assert.equal((await quote()).confirmedUntil,original.expiresAt.toISOString());
    assert.equal((await quote()).ticket,null);
    await assert.rejects(db.query('UPDATE order_price_snapshot SET basis = basis'),/price snapshots are immutable/);
    console.log('PASS parallel double-click and separate tab give one immutable PostgreSQL row with correct line, tax, route and total');

    await shipping({...address,streetLine1:'2 Fixture Way'});
    const moved=await quote();
    assert.equal(moved.totalMinor,'4056');
    assert.equal(moved.confirmedUntil,null);
    assert.equal(await confirm(first.ticket),'REVIEW_QUOTE');
    assert.equal(await confirm(moved.ticket),'CONFIRMED');
    const [,movedSaved]=await snapshots();
    assert.ok(movedSaved.addressDigest!==original.addressDigest,'Street address change updates the scoped address digest');
    assert.ok(movedSaved.revision!==original.revision,'Street address change updates the native cart revision');
    await shipping(address);
    assert.equal(await confirm(first.ticket),'REVIEW_QUOTE');
    const restored=await quote();
    assert.equal(restored.confirmedUntil,null);
    assert.equal(restored.totalMinor,'4056');
    console.log('PASS same-ZIP address edit and change-back invalidate both previous price confirmation and old ticket');

    await db.query('BEGIN');
    let edit;
    let concurrentConfirm;
    try {
        await db.query('SELECT id FROM "order" WHERE id=$1 FOR UPDATE',[order.id]);
        edit=data('mutation($line:ID!){adjustOrderLine(orderLineId:$line,quantity:2){__typename}}',{line:order.lines[0].id});
        await waitForOrderLocks(1);
        concurrentConfirm=confirm(restored.ticket);
        await waitForOrderLocks(2);
    } finally {
        await db.query('ROLLBACK');
    }
    assert.equal((await edit).adjustOrderLine.__typename,'Order');
    assert.equal(await concurrentConfirm,'REVIEW_QUOTE');
    assert.equal((await snapshots()).length,2);
    const resized=await quote();
    assert.deepEqual([resized.itemsMinor,resized.taxMinor,resized.deliveryMinor,resized.totalMinor],['6400','512','600','7512']);
    console.log('PASS row lock orders a native quantity edit ahead of concurrent confirmation; no stale row is inserted');

    const shortExpiry=Date.now()+1800;
    const short=issueQuoteTicket(key,'USD',shortExpiry,readQuoteTicket(key,resized.ticket).fingerprint);
    assert.equal(await confirm(short),'CONFIRMED');
    await wait(Math.max(0,shortExpiry-Date.now()+30));
    assert.equal(await confirm(short),'REVIEW_QUOTE');
    const renewal=await quote();
    assert.equal(renewal.confirmedUntil,null);
    assert.equal(renewal.totalMinor,'7512');
    assert.equal(await confirm(renewal.ticket),'CONFIRMED');
    const history=await snapshots();
    assert.equal(history.length,4);
    assert.ok(JSON.stringify(history[0])===JSON.stringify(original));
    assert.ok(history[2].quoteVersion!==history[3].quoteVersion && history[2].revision===history[3].revision);
    assert.ok(history[2].basis.totalMinor==='7512' && history[3].basis.totalMinor==='7512');
    const {activeOrder}=await data('{activeOrder{id state totalWithTax}}');
    assert.deepEqual(activeOrder,{id:order.id,state:'AddingItems',totalWithTax:7512});
    const {rows:[sideEffects]}=await db.query(
        'SELECT (SELECT count(*)::int FROM payment) AS payments, (SELECT sum("stockAllocated")::int FROM stock_level) AS allocated');
    assert.deepEqual(sideEffects,{payments:0,allocated:0});
    assert.ok((await send('mutation{setCurrencyCodeForOrder(currencyCode:EUR){__typename}}')).errors);
    assert.ok((await send('mutation{transitionOrderToState(state:"ArrangingPayment"){__typename}}')).errors);
    assert.ok((await send('mutation{addPaymentToOrder(input:{method:"test",metadata:{}}){__typename}}')).errors);
    console.log('PASS expired confirmation requires a new quote version even at the same price; old rows remain; no payment or stock allocation');

    const admin={};
    await data('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',
        {p:process.env.ADMIN_PASSWORD},admin,'A','admin');
    await data('mutation($id:ID!){updateProductVariants(input:[{id:$id,price:3300}]){price}}',
        {id:variant},admin,'A','admin');
    assert.equal(await confirm(renewal.ticket),'REVIEW_QUOTE');
    const repriced=await quote();
    assert.deepEqual([repriced.itemsMinor,repriced.taxMinor,repriced.deliveryMinor,repriced.totalMinor],
        ['6600','528','600','7728']);
    assert.equal(repriced.confirmedUntil,null);
    assert.ok(JSON.stringify(await snapshots())===JSON.stringify(history));
    console.log('PASS current catalogue price is rechecked on old-ticket retry; new USD 77.28 quote leaves historical values intact');
}

main().catch(error=>{console.error(error.stack);process.exitCode=1}).finally(()=>db.end());
