const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {Client}=require('pg');
const Stripe=require('stripe');
const {issueQuoteTicket,readQuoteTicket}=require('./dist/commerce/plugins/local-quote/quote-proof');

const host='http://127.0.0.1:4320';
const secret=process.env.LOCAL_WEBHOOK_SECRET;
const db=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),
    database:process.env.DB_NAME,user:'commerce',password:process.env.DB_PASSWORD});
const cases=['notified','silent','interrupted','wrongAmount','unallocated','notAuthorized','placedExpired','missingFact','expired'];
const amount=4056;
const contact={firstName:'Worker',lastName:'Fixture',emailAddress:'payment-worker@example.invalid'};
const address={fullName:'Worker Fixture',streetLine1:'10 Fixture Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};
const payment='mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId amountMinor currency}}';

async function request(query,variables={},cart={},api='shop') {
    const headers={'content-type':'application/json','vendure-token':process.env.CHANNEL_A};
    if(cart.token) headers.authorization='Bearer '+cart.token;
    const response=await fetch(host+'/'+api+'-api',{method:'POST',headers,body:JSON.stringify({query,variables}),
        signal:AbortSignal.timeout(12000)});
    if(response.headers.has('vendure-auth-token')) cart.token=response.headers.get('vendure-auth-token');
    return response.json();
}

async function data(query,variables,cart) {
    const result=await request(query,variables,cart);
    assert.ok(!result.errors,result.errors?.[0]?.message??'Shop operation failed');
    return result.data;
}

async function createAttempt(shortLifetime) {
    const cart={};
    const {product}=await data('{product(slug:"field-tee"){variants{id}}}');
    const {addItemToOrder}=await data('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id}}}',
        {id:product.variants[0].id},cart);
    assert.ok(addItemToOrder.id);
    const {setCustomerForOrder}=await data(
        'mutation($input:CreateCustomerInput!){setCustomerForOrder(input:$input){__typename}}',{input:contact},cart);
    assert.equal(setCustomerForOrder.__typename,'Order');
    const {setOrderShippingAddress}=await data(
        'mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',{input:address},cart);
    assert.equal(setOrderShippingAddress.__typename,'Order');
    const {eligibleShippingMethods:[delivery]}=await data('{eligibleShippingMethods{id}}',{},cart);
    const {setOrderShippingMethod}=await data(
        'mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',{ids:[delivery.id]},cart);
    assert.equal(setOrderShippingMethod.__typename,'Order');

    const {localCheckoutQuote:quote}=await data('{localCheckoutQuote{ticket totalMinor}}',{},cart);
    assert.equal(quote.totalMinor,String(amount));
    let ticket=quote.ticket;
    let expiresAt;
    if(shortLifetime) {
        const key=Buffer.from(process.env.GUEST_CONTACT_KEY,'hex');
        expiresAt=Date.now()+shortLifetime;
        ticket=issueQuoteTicket(key,'USD',expiresAt,readQuoteTicket(key,ticket).fingerprint);
    }
    const {confirmLocalCheckoutQuote:confirmed}=await data(
        'mutation($ticket:String!){confirmLocalCheckoutQuote(ticket:$ticket){status confirmedQuoteVersion}}',{ticket},cart);
    assert.equal(confirmed.status,'CONFIRMED');
    const {localPayment:started}=await data(payment,{input:{action:'BEGIN',quoteVersion:confirmed.confirmedQuoteVersion}},cart);
    assert.equal(started.status,'READY');
    const {rows:[attempt]}=await db.query('SELECT id,"orderId","intentId","quoteVersion" FROM local_payment_attempt WHERE id=$1',
        [started.attemptId]);
    assert.ok(attempt.intentId);
    return {...attempt,expiresAt,cart};
}

async function authorize({id,cart}) {
    const {localCheckoutFixture:fixture}=await data(
        'mutation($id:String!){localCheckoutFixture(attemptId:$id,decision:authorize){accepted credential}}',
        {id},cart);
    assert.ok(fixture.accepted && fixture.credential);
    const {localPayment:authorized}=await data(payment,{input:{action:'CONFIRM',attemptId:id,
        round:1,confirmationToken:fixture.credential}},cart);
    assert.deepEqual([authorized.status,authorized.currency,authorized.amountMinor],['REQUIRES_CAPTURE','USD',String(amount)]);
}

async function rowsByCase() {
    const {rows}=await db.query('SELECT id,"orderId","intentId","quoteVersion" FROM local_payment_attempt ORDER BY "orderId"');
    assert.equal(rows.length,cases.length);
    return Object.fromEntries(cases.map((name,index)=>[name,rows[index]]));
}

async function snapshot(attempt) {
    const {rows:[current]}=await db.query(`
        SELECT a.state,a."paymentId",o.state AS "orderState",h."releasedAt",h."releaseReason",h."releaseId",
            COALESCE((SELECT json_agg(json_build_object('id',p.id,'state',p.state,'amount',p.amount,
                'transactionId',p."transactionId",'method',p.method) ORDER BY p.id)
                FROM payment p WHERE p."orderId"=o.id),'[]') AS payments,
            (SELECT count(*)::int FROM local_payment_operation op WHERE op."attemptId"=a.id AND op.kind='CAPTURE') AS captures,
            (SELECT count(*)::int FROM local_payment_operation op
                JOIN local_mock_intent_event evt ON evt.key=op.key
                WHERE op."attemptId"=a.id AND op.kind='CAPTURE') AS "providerCaptures",
            (SELECT count(*)::int FROM local_payment_operation op
                JOIN local_mock_intent_event evt ON evt.key=op.key
                WHERE op."attemptId"=a.id AND op.kind='CANCEL') AS "providerCancels",
            (SELECT result FROM local_mock_intent_event evt WHERE evt."attemptId"=a.id ORDER BY sequence DESC LIMIT 1) AS fact,
            (SELECT count(*)::int FROM history_entry history
                WHERE history."orderId"=o.id AND history.type='ORDER_STATE_TRANSITION'
                AND history.data::jsonb->>'to'='PaymentSettled') AS settlements,
            (SELECT count(*)::int FROM stock_movement move JOIN order_line line ON line.id=move."orderLineId"
                WHERE line."orderId"=o.id AND move.type='RELEASE') AS releases,
            EXISTS (SELECT 1 FROM stock_movement release
                JOIN stock_movement allocation ON allocation.id=h."allocationId"
                JOIN order_line line ON line.id=release."orderLineId"
                WHERE release.id=h."releaseId" AND release.type='RELEASE' AND release.quantity=allocation.quantity
                AND release."orderLineId"=allocation."orderLineId" AND release."stockLocationId"=allocation."stockLocationId"
                AND line."orderId"=o.id) AS "releaseLinked"
        FROM local_payment_attempt a JOIN "order" o ON o.id=a."orderId"
        JOIN inventory_hold h ON h."quoteVersion"=a."quoteVersion" WHERE a.id=$1`,[attempt.id]);
    assert.ok(current);
    return current;
}

async function receipts(attempt) {
    const {rows}=await db.query('SELECT "eventId",state FROM stripe_webhook_receipt WHERE "intentId"=$1 ORDER BY "eventId"',
        [attempt.intentId]);
    return rows;
}

async function notice(attempt,id,type) {
    const payload=JSON.stringify({object:'event',id,type,api_version:Stripe.API_VERSION,livemode:false,
        data:{object:{object:'payment_intent',id:attempt.intentId,livemode:false}}});
    const signature=Stripe.webhooks.generateTestHeaderString({payload,secret});
    const response=await fetch(host+'/payments/stripe',{method:'POST',body:payload,signal:AbortSignal.timeout(10000),
        headers:{'content-type':'application/json','stripe-signature':signature}});
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{received:true});
}

async function eventually(label,read,check,timeout=45000) {
    const end=Date.now()+timeout;
    do {
        const actual=await read();
        if(check(actual)) return actual;
        await wait(200);
    } while(Date.now()<end);
    throw Error('Worker timed out: '+label);
}

async function assertSettled(attempt) {
    const result=await eventually('full settlement',()=>snapshot(attempt),r=>r.state==='SETTLED');
    assert.equal(result.orderState,'PaymentSettled');
    assert.equal(result.payments.length,1);
    const [payment]=result.payments;
    assert.equal(result.paymentId,payment.id);
    assert.deepEqual([payment.state,payment.amount,payment.transactionId,payment.method],
        ['Settled',amount,attempt.intentId,'local-controlled-card']);
    assert.deepEqual([result.captures,result.providerCaptures,result.providerCancels,result.releases,result.settlements],
        [1,1,0,0,1]);
    assert.deepEqual([result.fact.status,result.fact.amount_received,result.fact.amount_capturable],['succeeded',amount,0]);
    return result;
}

async function prepare() {
    const fixtures={};
    for(const name of cases) {
        const attempt=fixtures[name]=await createAttempt(name==='expired'?4000:undefined);
        if(name!=='notAuthorized') await authorize(attempt);
    }
    const {notified,interrupted,wrongAmount,unallocated,notAuthorized,placedExpired,expired}=fixtures;
    assert.ok([interrupted.orderId,placedExpired.orderId].every(Number.isSafeInteger));
    await db.query(`
        CREATE FUNCTION assert_worker_capture_claim() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NOT EXISTS (SELECT 1 FROM local_payment_operation op
                JOIN local_payment_attempt a ON a.id=op."attemptId"
                JOIN payment p ON p.id=a."paymentId"
                WHERE op.key=NEW.key AND op.kind='CAPTURE' AND op.round=0 AND p.state='Authorized') THEN
                RAISE EXCEPTION 'synthetic provider requires a committed authorized capture claim';
            END IF;
            IF EXISTS (SELECT 1 FROM local_payment_attempt WHERE id=NEW."attemptId" AND "orderId"=${placedExpired.orderId}) THEN
                RAISE EXCEPTION 'synthetic provider rejects this capture before commit';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER assert_worker_capture_claim BEFORE INSERT ON local_mock_intent_event
        FOR EACH ROW WHEN (NEW.result->>'status' = 'succeeded') EXECUTE FUNCTION assert_worker_capture_claim();

        CREATE FUNCTION fail_worker_fixture_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic native settlement failure'; END $$;
        CREATE CONSTRAINT TRIGGER fail_worker_fixture_settlement AFTER INSERT OR UPDATE ON payment
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW."orderId" = ${interrupted.orderId} AND NEW.state = 'Settled')
        EXECUTE FUNCTION fail_worker_fixture_settlement();
    `);
    await db.query(`UPDATE local_mock_intent_event SET result=jsonb_set(result,'{amount}',to_jsonb(4055))
        WHERE "attemptId"=$1 AND result->>'status'='requires_capture'`,[wrongAmount.id]);
    // The provider no longer returns an object for a known authorization.
    // Its missing result is not proof that this stock can be released.
    await db.query('DELETE FROM local_mock_intent_event WHERE "attemptId"=$1',[fixtures.missingFact.id]);
    await db.query('UPDATE local_payment_attempt SET "expiresAt"=now() WHERE id=$1',[fixtures.missingFact.id]);
    // Corrupt only the synthetic repository-owned hold reference; the native allocation data is untouched.
    await db.query(`UPDATE inventory_hold SET "allocationId"=(
        SELECT "allocationId" FROM inventory_hold WHERE "quoteVersion"=$1) WHERE "quoteVersion"=$2`,
    [notified.quoteVersion,unallocated.quoteVersion]);

    await notice(notified,'evt_worker_succeeded','payment_intent.succeeded');
    await Promise.all(Array.from({length:8},()=>notice(notified,'evt_worker_authorized','payment_intent.amount_capturable_updated')));
    await notice(notAuthorized,'evt_worker_unconfirmed_succeeded','payment_intent.succeeded');
    assert.equal((await receipts(notified)).length,2);
    const before=await snapshot(notified);
    assert.deepEqual([before.state,before.orderState,before.captures,before.payments.length],
        ['REQUIRES_CAPTURE','ArrangingPayment',0,0]);
    const bypass=await request('mutation{addPaymentToOrder(input:{method:"local-controlled-card",metadata:{}}){__typename}}',
        {},notified.cart);
    assert.match(bypass.errors[0].message,/Shopping actions are closed/);
    await wait(Math.max(0,expired.expiresAt-Date.now()+40));
    console.log('PASS signed duplicate and out-of-order notices only enter the inbox until the Worker verifies provider facts');
}

async function assertAdminGuard(attempt) {
    const admin={};
    const login=await request('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',
        {p:process.env.ADMIN_PASSWORD},admin,'admin');
    assert.equal(login.data?.login.__typename,'CurrentUser');
    assert.ok(typeof admin.token==='string');
    const {rows:[line]}=await db.query('SELECT id FROM order_line WHERE "orderId"=$1',[attempt.orderId]);
    const operations=[
        ['mutation($id:ID!){cancelOrder(input:{orderId:$id,cancelShipping:true}){__typename}}',attempt.orderId],
        ['mutation($id:ID!){addFulfillmentToOrder(input:{lines:[{orderLineId:$id,quantity:1}],'+
            'handler:{code:"manual-fulfillment",arguments:[]}}){__typename}}',line.id],
    ];
    for(const [query,id] of operations) {
        const result=await request(query,{id},admin,'admin');
        assert.match(result.errors[0].message,/Native payment writes are closed/);
    }
}

async function expirePlacedClaim(attempt) {
    const before=await eventually('authorized order with uncommitted capture',()=>snapshot(attempt),
        r=>r.orderState==='PaymentAuthorized' && r.captures===1);
    assert.deepEqual([before.providerCaptures,before.providerCancels,before.fact.status,before.releases],
        [0,0,'requires_capture',0]);
    assert.deepEqual(before.payments.map(p=>[p.state,p.amount]),[['Authorized',amount]]);
    // Advance the test deadline on repository-owned rows while taking the same order lock as the Worker.
    const result=await db.query(`
        WITH locked_order AS (SELECT id FROM "order" WHERE id=$1 FOR UPDATE),
        expired_attempt AS (
            UPDATE local_payment_attempt a SET "expiresAt"=now()-interval '1 second'
            FROM locked_order o WHERE a."orderId"=o.id AND a.id=$2 AND a."closedAt" IS NULL
            RETURNING a."quoteVersion"
        )
        UPDATE inventory_hold h SET "expiresAt"=now()-interval '1 second'
        FROM expired_attempt a WHERE h."quoteVersion"=a."quoteVersion"
    `,[attempt.orderId,attempt.id]);
    assert.equal(result.rowCount,1);
}

function assertPlacedCancellation(result) {
    assert.deepEqual([result.state,result.orderState,result.fact.status,result.releaseReason],
        ['CANCELED','Cancelled','canceled','EXPIRED']);
    assert.deepEqual([result.captures,result.providerCaptures,result.providerCancels,result.releases,result.settlements],
        [1,0,1,1,0]);
    assert.ok(result.releasedAt && result.releaseId && result.releaseLinked);
    assert.deepEqual(result.payments.map(p=>[p.id,p.state,p.amount]),[[result.paymentId,'Cancelled',amount]]);
}

async function checkProviderReadDoesNotLockOrder(attempt) {
    const key='local-mock-intent:'+attempt.id;
    await db.query('SELECT pg_advisory_lock(hashtext($1))',[key]);
    try {
        await db.query('UPDATE local_payment_attempt SET "reconcileAfter"=now() WHERE id=$1',[attempt.id]);
        await eventually('worker waiting for provider read',async()=>{
            const {rows}=await db.query('SELECT pid FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))');
            return rows.length;
        },count=>count>0);
        await db.query('SELECT id FROM "order" WHERE id=$1 FOR UPDATE NOWAIT',[attempt.orderId]);
    } finally {
        await db.query('SELECT pg_advisory_unlock(hashtext($1))',[key]);
    }
    console.log('PASS slow provider lookup leaves the commerce order unlocked');
}

async function interrupted() {
    const fixtures=await rowsByCase();
    const {notified,silent,interrupted,wrongAmount,unallocated,notAuthorized,placedExpired,expired}=fixtures;
    const blocked=await eventually('provider capture before local failure',()=>snapshot(interrupted),
        r=>r.providerCaptures===1);
    assert.equal(blocked.fact.amount_received,amount);
    assert.equal(blocked.captures,1);
    assert.equal(blocked.orderState,'PaymentAuthorized');
    assert.equal(blocked.settlements,0);
    assert.deepEqual(blocked.payments.map(p=>[p.state,p.amount]),[['Authorized',amount]]);
    assert.equal(blocked.state,'PROCESSING');
    console.log('PASS provider captured once after native authorization; a failed database commit left local settlement unfinished');
    await assertAdminGuard(interrupted);
    console.log('PASS unsigned direct Shop payment, Admin cancellation and fulfillment cannot bypass the Worker guard');
    await expirePlacedClaim(placedExpired);

    await assertSettled(notified);
    await assertSettled(silent);
    assert.equal((await receipts(silent)).length,0);
    await notice(notified,'evt_worker_late_failed','payment_intent.payment_failed');
    await eventually('late notice consumed',()=>receipts(notified),
        r=>r.length===3 && r.every(receipt=>receipt.state==='PROCESSED'));
    await assertSettled(notified);
    console.log('PASS duplicate, early success, late failure and missing notifications converge on one USD 40.56 settlement each');

    const unconfirmed=await snapshot(notAuthorized);
    assert.equal(unconfirmed.orderState,'ArrangingPayment');
    assert.equal(unconfirmed.fact.status,'requires_payment_method');
    assert.deepEqual([unconfirmed.captures,unconfirmed.providerCaptures,unconfirmed.payments.length,unconfirmed.settlements],
        [0,0,0,0]);
    console.log('PASS a signed success notice alone cannot authorize or settle an unconfirmed payment');

    await checkProviderReadDoesNotLockOrder(notAuthorized);
    const unknown=await eventually('missing provider fact',()=>snapshot(fixtures.missingFact),r=>r.state==='REVIEW_REQUIRED');
    assert.deepEqual([unknown.captures,unknown.releases,unknown.settlements,unknown.payments.length],[0,0,0,0]);
    console.log('PASS missing provider object for a known authorization retains stock for review');
    const mismatch=await eventually('mismatched amount quarantined',()=>snapshot(wrongAmount),r=>r.state==='REVIEW_REQUIRED');
    assert.deepEqual([mismatch.captures,mismatch.providerCaptures,mismatch.payments.length],[0,0,0]);
    const invalidHold=await eventually('mismatched allocation prevented capture',()=>snapshot(unallocated),
        r=>r.state==='REVIEW_REQUIRED'||r.state==='CANCELED');
    assert.deepEqual([invalidHold.captures,invalidHold.providerCaptures],[0,0]);
    const released=await eventually('expired hold released',()=>snapshot(expired),r=>r.releases===1);
    assert.deepEqual([released.captures,released.providerCaptures,released.providerCancels,released.fact.status],[0,0,1,'canceled']);
    assert.equal(released.state,'CANCELED');
    assert.ok(released.releasedAt && released.releaseId);
    assert.equal(released.releaseReason,'EXPIRED');
    console.log('PASS wrong amount and mismatched allocation never dispatch capture; expired authorization cancels and releases once');
    const canceled=await eventually('placed order with expired authorization canceled',()=>snapshot(placedExpired),
        r=>r.state==='CANCELED');
    assertPlacedCancellation(canceled);
    console.log('PASS expired native authorization with an uncommitted capture cancels payment and order with one linked release');
}

async function recover() {
    const {notified,silent,interrupted,placedExpired,expired}=await rowsByCase();
    await assertSettled(interrupted);
    await assertSettled(notified);
    await assertSettled(silent);
    const released=await snapshot(expired);
    assert.equal(released.releases,1);
    assert.equal(released.providerCancels,1);
    assertPlacedCancellation(await snapshot(placedExpired));
    console.log('PASS Worker restart reconciles the prior capture into a single native payment without a second capture or release');
}

async function main() {
    assert.match(secret,/^[a-f0-9]{64}$/);
    assert.equal(process.env.DB_NAME,'commerce_p1_mock');
    await db.connect();
    try {
        switch(process.env.WORKER_TEST_STAGE) {
            case 'prepare': return await prepare();
            case 'interrupted': return await interrupted();
            case 'restore':
                await db.query('DROP TRIGGER fail_worker_fixture_settlement ON payment; DROP FUNCTION fail_worker_fixture_settlement()');
                return;
            case 'recovered': return await recover();
            default: throw Error('Unknown Worker test stage');
        }
    } finally {
        await db.end();
    }
}
main().catch(error=>{
    console.error(error.code?'Worker fixture database error ('+error.code+')':error.stack);
    process.exitCode=1;
});
