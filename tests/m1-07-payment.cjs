const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {Client}=require('pg');
const {bootstrapWorker,DefaultSearchPlugin}=require('@vendure/core');
const {config}=require('./dist/commerce/config');
const {issueMockConfirmation,MockIntentProvider}=require('./dist/commerce/plugins/local-payment/mock-intent');
const {issueQuoteTicket,readQuoteTicket}=require('./dist/commerce/plugins/local-quote/quote-proof');
const {InventoryHoldService}=require('./dist/commerce/plugins/local-inventory/inventory-hold-service');

const db=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),database:process.env.DB_NAME,
    user:'commerce',password:process.env.DB_PASSWORD});
const key=Buffer.from(process.env.GUEST_CONTACT_KEY,'hex');
const address={fullName:'Payment Fixture',streetLine1:'8 Fixture Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};
const resultFields='status attemptId quoteVersion currency amountMinor expiresAt nextRound';
const payment='mutation($input:LocalPaymentInput!){localPayment(input:$input){'+resultFields+'}}';
const readStatus='query($id:String!){localPaymentStatus(attemptId:$id){'+resultFields+'}}';
const quote='{localCheckoutQuote{ticket totalMinor status confirmedQuoteVersion}}';

async function send(query,variables={},session={},api='shop',channel='A') {
    const headers={'content-type':'application/json','vendure-token':process.env['CHANNEL_'+channel]};
    if(session.token) headers.authorization='Bearer '+session.token;
    const response=await fetch('http://127.0.0.1:4320/'+api+'-api',{
        method:'POST',headers,body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(12000),
    });
    if(response.headers.has('vendure-auth-token')) session.token=response.headers.get('vendure-auth-token');
    return response.json();
}

async function data(query,variables,session,api,channel) {
    const result=await send(query,variables,session,api,channel);
    assert.ok(!result.errors,result.errors?.[0]?.message??'GraphQL operation failed');
    return result.data;
}

async function begin(cart,quoteVersion) {
    return (await data(payment,{input:{action:'BEGIN',quoteVersion}},cart)).localPayment;
}

async function confirm(cart,attemptId,round,confirmationToken) {
    return (await data(payment,{input:{action:'CONFIRM',attemptId,round,confirmationToken}},cart)).localPayment;
}

async function changeAddress(cart,postalCode) {
    const result=await data('mutation($address:CreateAddressInput!){setOrderShippingAddress(input:$address){__typename}}',
        {address:{...address,postalCode}},cart);
    assert.equal(result.setOrderShippingAddress.__typename,'Order');
}

async function buyer() {
    const cart={};
    const {product}=await data('{product(slug:"field-tee"){variants{id}}}');
    const {addItemToOrder}=await data(
        'mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id}}}',
        {id:product.variants[0].id},cart);
    cart.orderId=addItemToOrder.id;
    const {setCustomerForOrder}=await data('mutation{setCustomerForOrder(input:{firstName:"Payment",lastName:"Fixture",emailAddress:"payment@example.invalid"}){__typename}}',{},cart);
    assert.equal(setCustomerForOrder.__typename,'Order');
    await changeAddress(cart,'90001');
    const {eligibleShippingMethods:[delivery]}=await data('{eligibleShippingMethods{id}}',{},cart);
    const {setOrderShippingMethod}=await data('mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',
        {ids:[delivery.id]},cart);
    assert.equal(setOrderShippingMethod.__typename,'Order');
    cart.variant=product.variants[0].id;
    cart.delivery=delivery.id;
    return cart;
}

async function confirmedQuote(cart,validMs) {
    const {localCheckoutQuote:preview}=await data(quote,{},cart);
    assert.equal(preview.totalMinor,'4056');
    assert.ok(preview.ticket);
    const deadline=validMs==null?undefined:Date.now()+validMs;
    const token=deadline==null?preview.ticket:issueQuoteTicket(key,'USD',deadline,readQuoteTicket(key,preview.ticket).fingerprint);
    const {confirmLocalCheckoutQuote:result}=await data(
        'mutation($token:String!){confirmLocalCheckoutQuote(ticket:$token){status confirmedQuoteVersion}}',{token},cart);
    assert.equal(result.status,'CONFIRMED');
    assert.ok(/^[0-9a-f]{64}$/.test(result.confirmedQuoteVersion));
    assert.equal((await data(quote,{},cart)).localCheckoutQuote.confirmedQuoteVersion,result.confirmedQuoteVersion);
    return {version:result.confirmedQuoteVersion,deadline};
}

async function adminSession() {
    const admin={};
    await data('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',
        {p:process.env.ADMIN_PASSWORD},admin,'admin');
    return admin;
}

async function operationCounts(id) {
    const {rows:[result]}=await db.query(`
        SELECT
            (SELECT count(*)::int FROM local_payment_operation WHERE "attemptId"=$1 AND kind='CREATE') AS creates,
            (SELECT count(*)::int FROM local_payment_operation WHERE "attemptId"=$1 AND kind='CONFIRM') AS confirms,
            (SELECT count(*)::int FROM local_mock_intent_event WHERE "attemptId"=$1 AND sequence=0) AS remote_creates,
            (SELECT count(*)::int FROM local_mock_intent_event WHERE "attemptId"=$1 AND sequence IN (1,3)) AS remote_confirms
    `,[id]);
    return result;
}

async function injectWriteFailure() {
    await db.query(`CREATE FUNCTION inventory_test_fail_payment_result() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'Fixture interrupts local result recording'; END; $$`);
    await db.query(`CREATE TRIGGER inventory_test_fail_payment_result BEFORE UPDATE ON local_payment_operation
        FOR EACH ROW EXECUTE FUNCTION inventory_test_fail_payment_result()`);
}

async function clearWriteFailure() {
    await db.query('DROP TRIGGER inventory_test_fail_payment_result ON local_payment_operation');
    await db.query('DROP FUNCTION inventory_test_fail_payment_result()');
}

async function pendingBuyer() {
    const {rows}=await db.query(`SELECT a.id,a."quoteVersion" AS version,a."orderId" AS "orderId",s.token
        FROM local_payment_attempt a JOIN session s ON s.id=a."sessionId" WHERE a.state='PROCESSING'`);
    assert.equal(rows.length,1);
    return rows[0];
}

async function create() {
    const cart=await buyer();
    const first=await confirmedQuote(cart);
    const parallel=await Promise.all(Array.from({length:4},()=>begin(cart,first.version)));
    const id=parallel[0].attemptId;
    assert.ok(parallel.every(result=>result.attemptId===id && result.status==='READY' &&
        result.currency==='USD' && result.amountMinor==='4056' && result.nextRound===1));
    assert.deepEqual(await operationCounts(id),{creates:1,confirms:0,remote_creates:1,remote_confirms:0});
    const {rows:[fact]}=await db.query('SELECT result FROM local_mock_intent_event WHERE "attemptId"=$1',[id]);
    assert.deepEqual([fact.result.amount,fact.result.currency,fact.result.livemode,fact.result.confirmation_method,
        fact.result.capture_method,fact.result.payment_method_types],[4056,'usd',false,'manual','manual',['card']]);
    assert.equal((await data(readStatus,{id},{})).localPaymentStatus.status,'NOT_AVAILABLE');
    assert.equal((await data(readStatus,{id},cart,'shop','B')).localPaymentStatus.status,'NOT_AVAILABLE');
    const other=await buyer();
    assert.equal((await begin(other,first.version)).status,'REVIEW_QUOTE');
    assert.ok((await send(payment,{input:{action:'BEGIN',quoteVersion:first.version,amount:1}},cart)).errors);
    assert.ok((await send('mutation{addPaymentToOrder(input:{method:"manual",metadata:{}}){__typename}}',{},cart)).errors);
    const admin=await adminSession();
    assert.ok((await send('mutation($id:ID!){addManualPaymentToOrder(input:{orderId:$id,method:"manual"}){__typename}}',
        {id:cart.orderId},admin,'admin')).errors);
    assert.equal((await data('mutation($id:ID!){transitionOrderToState(id:$id,state:"PaymentSettled"){__typename}}',
        {id:cart.orderId},admin,'admin')).transitionOrderToState.__typename,'OrderStateTransitionError');
    assert.ok((await send('mutation($id:ID!){adjustOrderLine(orderLineId:$id,quantity:2){__typename}}',{id:'1'},cart)).errors);
    console.log('PASS concurrent BEGIN reuses one manual USD 40.56 intent; request amount, foreign ownership and native Shop/Admin alternatives are denied');

    const expired=issueMockConfirmation(key,id,Date.now()-1,'authorize');
    assert.equal((await confirm(cart,id,1,expired)).status,'INVALID_REQUEST');
    assert.equal((await confirm(cart,id,1,'not-a-fixture-proof')).status,'INVALID_REQUEST');
    assert.equal((await confirm(cart,id,2)).status,'INVALID_REQUEST');
    const cancel=issueMockConfirmation(key,id,Date.now()+60000,'cancel');
    assert.equal((await confirm(cart,id,1,cancel)).status,'CANCELED');
    assert.equal((await confirm(cart,id,1,cancel)).status,'CANCELED');
    const {rows:[closed]}=await db.query(`SELECT a."closedAt",h."releasedAt",h."releaseId" FROM local_payment_attempt a
        JOIN inventory_hold h ON h."quoteVersion"=a."quoteVersion" WHERE a.id=$1`,[id]);
    assert.ok(closed.closedAt && closed.releasedAt && closed.releaseId);
    await changeAddress(cart,'90002');
    const next=await confirmedQuote(cart);
    assert.ok(first.version!==next.version);

    await injectWriteFailure();
    const incomplete=await begin(cart,next.version);
    assert.equal(incomplete.status,'PROCESSING');
    assert.ok(incomplete.attemptId!==id);
    assert.equal(incomplete.amountMinor,'4056');
    assert.deepEqual(await operationCounts(incomplete.attemptId),{creates:1,confirms:0,remote_creates:1,remote_confirms:0});
    console.log('PASS expired proof and early re-confirmation rejected; definitive cancellation releases once; same-price new version creates a separate attempt');
    console.log('PASS create provider result persists when local result recording is interrupted');
}

async function authenticate(app) {
    const cart=await pendingBuyer();
    await clearWriteFailure();
    const ready=await begin(cart,cart.version);
    assert.equal(ready.attemptId,cart.id);
    assert.equal(ready.status,'READY');
    assert.deepEqual(await operationCounts(cart.id),{creates:1,confirms:0,remote_creates:1,remote_confirms:0});
    console.log('PASS after Commerce restart, retry attaches the same created intent');
    const token=issueMockConfirmation(key,cart.id,Date.now()+60000,'action');
    const pending=await Promise.all(Array.from({length:3},()=>confirm(cart,cart.id,1,token)));
    assert.ok(pending.every(result=>result.status==='REQUIRES_ACTION' && result.nextRound===2));
    assert.equal((await confirm(cart,cart.id,2)).status,'REQUIRES_ACTION');
    assert.equal((await confirm(cart,cart.id,2,token)).status,'INVALID_REQUEST');
    const altered=issueMockConfirmation(key,cart.id,Date.now()+60000,'authorize');
    assert.equal((await confirm(cart,cart.id,1,altered)).status,'INVALID_REQUEST');
    assert.deepEqual(await operationCounts(cart.id),{creates:1,confirms:1,remote_creates:1,remote_confirms:1});
    await app.get(MockIntentProvider).completeAuthentication(cart.id);

    const staleCart=await buyer();
    const staleQuote=await confirmedQuote(staleCart);
    const stale=await begin(staleCart,staleQuote.version);
    const staleToken=issueMockConfirmation(key,stale.attemptId,Date.now()+60000,'action');
    assert.equal((await confirm(staleCart,stale.attemptId,1,staleToken)).status,'REQUIRES_ACTION');
    await app.get(MockIntentProvider).completeAuthentication(stale.attemptId);
    const admin=await adminSession();
    const {product}=await data('{product(slug:"field-tee"){variants{id}}}');
    const reprice=price=>data('mutation($id:ID!,$price:Money!){updateProductVariants(input:[{id:$id,price:$price}]){id}}',
        {id:product.variants[0].id,price},admin,'admin');
    await reprice(3300);
    assert.equal((await confirm(staleCart,stale.attemptId,2)).status,'REVIEW_QUOTE');
    assert.deepEqual(await operationCounts(stale.attemptId),{creates:1,confirms:1,remote_creates:1,remote_confirms:1});
    await reprice(3200);
    assert.equal((await confirm(staleCart,stale.attemptId,2)).status,'REVIEW_QUOTE');
    await injectWriteFailure();
    assert.equal((await confirm(cart,cart.id,2)).status,'PROCESSING');
    assert.deepEqual(await operationCounts(cart.id),{creates:1,confirms:2,remote_creates:1,remote_confirms:2});
    console.log('PASS authoritative authentication and same quote recheck are required; changed catalogue price blocks round two');
    console.log('PASS round-two confirmation outcome persists when local result recording is interrupted');
}

async function recover(app) {
    const cart=await pendingBuyer();
    await clearWriteFailure();
    const retry=await Promise.all([confirm(cart,cart.id,2),confirm(cart,cart.id,2)]);
    assert.ok(retry.every(result=>result.status==='REQUIRES_CAPTURE' && result.attemptId===cart.id));
    assert.deepEqual(await operationCounts(cart.id),{creates:1,confirms:2,remote_creates:1,remote_confirms:2});
    const {rows:[count]}=await db.query(`SELECT count(*)::int AS payments FROM payment`);
    assert.equal(count.payments,0);
    assert.equal((await data('{activeOrder{state}}',{},cart)).activeOrder.state,'ArrangingPayment');
    console.log('PASS after restart, round two reconciles one simulated authorization with no capture or native payment write');

    const declineCart=await buyer();
    const declineQuote=await confirmedQuote(declineCart);
    const decline=await begin(declineCart,declineQuote.version);
    const token=issueMockConfirmation(key,decline.attemptId,Date.now()+60000,'decline');
    assert.equal((await confirm(declineCart,decline.attemptId,1,token)).status,'DECLINED');

    const shortCart=await buyer();
    const short=await confirmedQuote(shortCart,3200);
    const started=await begin(shortCart,short.version);
    assert.equal(started.status,'READY');
    await wait(Math.max(0,short.deadline-Date.now()+30));
    const expired=issueMockConfirmation(key,started.attemptId,Date.now()+60000,'authorize');
    assert.equal((await begin(shortCart,short.version)).status,'REVIEW_QUOTE');
    assert.equal((await data(readStatus,{id:started.attemptId},shortCart)).localPaymentStatus.status,'REVIEW_QUOTE');
    assert.equal((await confirm(shortCart,started.attemptId,1,expired)).status,'REVIEW_QUOTE');
    await app.get(InventoryHoldService).releaseExpired();
    const {rows:[hold]}=await db.query('SELECT "releasedAt" FROM inventory_hold WHERE "quoteVersion"=$1',[short.version]);
    assert.equal(hold.releasedAt,null);
    assert.deepEqual(await operationCounts(started.attemptId),{creates:1,confirms:0,remote_creates:1,remote_confirms:0});
    console.log('PASS declined and expired flows prevent further confirmation and preserve unresolved inventory for reconciliation');

    const interruptedCart=await buyer();
    const fresh=await confirmedQuote(interruptedCart);
    const ready=await begin(interruptedCart,fresh.version);
    await db.query(`CREATE FUNCTION inventory_test_fail_provider() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'Fixture interrupts delivery before provider acceptance'; END; $$`);
    await db.query(`CREATE TRIGGER inventory_test_fail_provider BEFORE INSERT ON local_mock_intent_event
        FOR EACH ROW WHEN (NEW.sequence=1) EXECUTE FUNCTION inventory_test_fail_provider()`);
    const deadline=Date.now()+1600;
    const firstProof=issueMockConfirmation(key,ready.attemptId,deadline,'authorize');
    assert.equal((await confirm(interruptedCart,ready.attemptId,1,firstProof)).status,'PROCESSING');
    assert.deepEqual(await operationCounts(ready.attemptId),{creates:1,confirms:1,remote_creates:1,remote_confirms:0});
    await db.query('DROP TRIGGER inventory_test_fail_provider ON local_mock_intent_event');
    await db.query('DROP FUNCTION inventory_test_fail_provider()');
    await wait(Math.max(0,deadline-Date.now()+30));
    assert.equal((await confirm(interruptedCart,ready.attemptId,1)).status,'NEW_CONFIRMATION_REQUIRED');
    const secondProof=issueMockConfirmation(key,ready.attemptId,Date.now()+60000,'cancel');
    assert.equal((await confirm(interruptedCart,ready.attemptId,1,secondProof)).status,'CANCELED');
    assert.deepEqual(await operationCounts(ready.attemptId),{creates:1,confirms:1,remote_creates:1,remote_confirms:1});
    console.log('PASS interrupted delivery with an expired credential asks for a fresh confirmation and reuses the same round');

    const mismatchCart=await buyer();
    const mismatchQuote=await confirmedQuote(mismatchCart);
    await injectWriteFailure();
    const mismatch=await begin(mismatchCart,mismatchQuote.version);
    assert.equal(mismatch.status,'PROCESSING');
    await db.query(`UPDATE local_mock_intent_event SET result=jsonb_set(result,'{currency}','"eur"')
        WHERE "attemptId"=$1 AND sequence=0`,[mismatch.attemptId]);
    await clearWriteFailure();
    assert.equal((await begin(mismatchCart,mismatchQuote.version)).status,'REVIEW_REQUIRED');
    assert.deepEqual(await operationCounts(mismatch.attemptId),{creates:1,confirms:0,remote_creates:1,remote_confirms:0});
    console.log('PASS mismatched provider currency is quarantined after interruption and cannot authorize');
}

async function main() {
    for(let i=0;i<35;i++) {
        try { if((await fetch('http://127.0.0.1:4320/health',{signal:AbortSignal.timeout(1500)})).ok) break; }
        catch { if(i===34) throw Error('Commerce did not restart'); }
        await wait(300);
    }
    await db.connect();
    if(process.env.PAYMENT_TEST_STAGE==='create') return create();
    const worker=await bootstrapWorker({...config,schedulerOptions:{...config.schedulerOptions,tasks:[]},
        plugins:config.plugins.filter(plugin=>plugin!==DefaultSearchPlugin)});
    try {
        if(process.env.PAYMENT_TEST_STAGE==='authenticate') await authenticate(worker.app);
        else {
            assert.equal(process.env.PAYMENT_TEST_STAGE,'recover');
            await recover(worker.app);
        }
    } finally {
        await worker.app.close();
    }
}

main().catch(error=>{
    console.error(error.code?'Payment fixture database error ('+error.code+')':error.stack);
    process.exitCode=1;
}).finally(()=>db.end());
