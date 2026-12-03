const assert=require('node:assert/strict');
const {createHmac}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const {Client}=require('pg');
const Stripe=require('stripe');

const stage=process.env.REFUND_TEST_STAGE;
assert.ok(['prepare','interrupted','verify'].includes(stage),'Unexpected REFUND_TEST_STAGE');

const host='http://127.0.0.1:4320';
const webhookSecret=process.env.LOCAL_WEBHOOK_SECRET;
const fixtureAccount='local-sandbox-fixture';
const db=new Client({
    host:process.env.DB_HOST,
    port:Number(process.env.DB_PORT),
    database:process.env.DB_NAME,
    user:'commerce',
    password:process.env.DB_PASSWORD,
});

const contact={firstName:'Refund',lastName:'Worker',emailAddress:'refund-worker@example.invalid'};
const address={fullName:'Refund Worker',streetLine1:'12 Fixture Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};

const SUMMARY_QUERY=`query LocalOrderRefunds($orderId: ID!) {
    localOrderRefunds(orderId: $orderId) {
        enabled orderId orderCode orderState currency shippingWithTaxMinor
        lines { orderLineId sku placedQuantity refundedQuantity remainingQuantity }
        payments {
            paymentId intentId currency capturedMinor settledMinor pendingMinor refundableMinor
            requests {
                id clientRequestId operationKey refundId nativeState state amountMinor shippingMinor reason
                providerRefundId providerStatus failureReason
                corrections { id providerRefundId previousStatus observedStatus reason }
            }
        }
    }
}`;

const REQUEST_MUTATION=`mutation RequestLocalRefund($input: RequestLocalRefundInput!) {
    requestLocalRefund(input: $input) {
        status message
        request {
            id clientRequestId operationKey refundId nativeState state amountMinor
        }
        payment {
            paymentId capturedMinor settledMinor pendingMinor refundableMinor
        }
    }
}`;

function refundPassword(site) {
    return createHmac('sha256',process.env['OPERATOR_'+site]).update('local-refund-operator-'+site).digest('hex');
}

async function graphql(api,channel,query,variables={},auth) {
    const headers={'content-type':'application/json'};
    if(channel) headers['vendure-token']=process.env['CHANNEL_'+channel];
    if(auth) headers.authorization='Bearer '+auth;
    const response=await fetch(host+'/'+api+'-api',{
        method:'POST',
        headers,
        body:JSON.stringify({query,variables}),
        signal:AbortSignal.timeout(12000),
    });
    const body=response.headers.get('content-type')?.includes('json') ? await response.json() : {};
    return {...body,status:response.status,token:response.headers.get('vendure-auth-token')};
}

async function shopData(query,variables={},cart={}) {
    const res=await graphql('shop','A',query,variables,cart.token);
    if(res.token) cart.token=res.token;
    assert.ok(!res.errors,res.errors?.[0]?.message ?? 'Shop operation failed');
    return res.data;
}

async function adminLogin(channel,username,password) {
    const res=await graphql('admin',channel,
        'mutation($u:String!,$p:String!){login(username:$u,password:$p){__typename}}',
        {u:username,p:password});
    assert.equal(res.data?.login?.__typename,'CurrentUser');
    assert.ok(res.token);
    return res.token;
}

async function createSettledOrder() {
    const cart={};
    const {product}=await shopData('{product(slug:"field-tee"){variants{id}}}',{},cart);
    await shopData('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id}}}',
        {id:product.variants[0].id},cart);
    await shopData('mutation($input:CreateCustomerInput!){setCustomerForOrder(input:$input){__typename}}',{input:contact},cart);
    await shopData('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',{input:address},cart);
    const {eligibleShippingMethods:[delivery]}=await shopData('{eligibleShippingMethods{id}}',{},cart);
    await shopData('mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',{ids:[delivery.id]},cart);
    const {localCheckoutQuote:quote}=await shopData('{localCheckoutQuote{ticket totalMinor}}',{},cart);
    assert.equal(quote.totalMinor,'4056');
    const {confirmLocalCheckoutQuote:confirmed}=await shopData(
        'mutation($ticket:String!){confirmLocalCheckoutQuote(ticket:$ticket){status confirmedQuoteVersion}}',
        {ticket:quote.ticket},cart);
    assert.equal(confirmed.status,'CONFIRMED');
    const {localPayment:started}=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId}}',
        {input:{action:'BEGIN',quoteVersion:confirmed.confirmedQuoteVersion}},cart);
    assert.equal(started.status,'READY');
    const {localCheckoutFixture:fixture}=await shopData(
        'mutation($id:String!){localCheckoutFixture(attemptId:$id,decision:authorize){accepted credential}}',
        {id:started.attemptId},cart);
    assert.ok(fixture.accepted && fixture.credential);
    const {localPayment:authorized}=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status}}',
        {input:{action:'CONFIRM',attemptId:started.attemptId,round:1,confirmationToken:fixture.credential}},cart);
    assert.equal(authorized.status,'REQUIRES_CAPTURE');

    const deadline=Date.now()+40000;
    while(Date.now()<deadline) {
        const {rows:[attempt]}=await db.query(
            'SELECT "orderId","paymentId","intentId",state FROM local_payment_attempt WHERE id=$1',[started.attemptId]);
        if(attempt?.state==='SETTLED' && attempt.paymentId!=null) {
            return {orderId:String(attempt.orderId),paymentId:String(attempt.paymentId),intentId:attempt.intentId};
        }
        await wait(250);
    }
    throw new Error('Timed out waiting for local payment settlement');
}

async function sendSignedRefundWebhook(eventId,type,refundId,intentId,status) {
    const payload=JSON.stringify({
        object:'event',
        id:eventId,
        type,
        api_version:Stripe.API_VERSION,
        livemode:false,
        account:fixtureAccount,
        data:{
            object:{
                object:'refund',
                id:refundId,
                payment_intent:intentId,
                status,
                livemode:false,
            },
        },
    });
    const signature=Stripe.webhooks.generateTestHeaderString({payload,secret:webhookSecret});
    const res=await fetch(host+'/payments/stripe',{
        method:'POST',
        headers:{'content-type':'application/json','stripe-signature':signature},
        body:payload,
        signal:AbortSignal.timeout(10000),
    });
    assert.equal(res.status,200);
}

async function createStateTable() {
    await db.query(`CREATE TABLE IF NOT EXISTS refund_worker_test_state (
        label text PRIMARY KEY,
        payload jsonb NOT NULL
    )`);
}

async function saveState(label,payload) {
    await db.query(
        'INSERT INTO refund_worker_test_state (label,payload) VALUES ($1,$2::jsonb) ON CONFLICT (label) DO UPDATE SET payload=$2::jsonb',
        [label,JSON.stringify(payload)],
    );
}

async function loadState(label) {
    const {rows:[row]}=await db.query('SELECT payload FROM refund_worker_test_state WHERE label=$1',[label]);
    assert.ok(row,'Missing state '+label);
    return row.payload;
}

async function stockSnapshot() {
    const {rows:levels}=await db.query('SELECT id,"stockOnHand","stockAllocated" FROM stock_level ORDER BY id');
    const {rows:[movements]}=await db.query('SELECT count(*)::int AS count FROM stock_movement');
    return {levels,movements:movements.count};
}

async function submitRefund(refundA,input) {
    const res=await graphql('admin','A',REQUEST_MUTATION,{input},refundA);
    assert.ok(!res.errors,res.errors?.[0]?.message ?? 'Refund request failed');
    return res.data.requestLocalRefund;
}

async function fetchSummary(refundA,orderId) {
    const res=await graphql('admin','A',SUMMARY_QUERY,{orderId},refundA);
    assert.ok(!res.errors,res.errors?.[0]?.message ?? 'Summary query failed');
    return res.data.localOrderRefunds;
}

async function waitFor(check,label) {
    const deadline=Date.now()+40000;
    let lastError;
    while(Date.now()<deadline) {
        try {
            const value=await check();
            if(value) return value;
        } catch(error) {
            lastError=error;
        }
        await wait(300);
    }
    throw lastError ?? new Error('Timed out waiting for '+label);
}

async function prepareStage() {
    const orders=[];
    for(let i=0; i<6; i++) orders.push(await createSettledOrder());
    const stock=await stockSnapshot();
    await createStateTable();
    await saveState('orders',{
        orderA:orders[0],
        orderB:orders[1],
        orderC:orders[2],
        orderD:orders[3],
        orderE:orders[4],
        orderF:orders[5],
        stock,
    });
    console.log('PASS settled 6 synthetic USD 40.56 orders for M1-14 refund worker verification');
}

async function interruptedStage() {
    const state=await loadState('orders');
    const refundA=await adminLogin('A','refund-a@example.invalid',refundPassword('A'));

    // Order A: two equal $5.00 partial refunds + $30.56 remainder = $40.56
    const a1=await submitRefund(refundA,{paymentId:state.orderA.paymentId,clientRequestId:'m1-14-a1-0001',amountMinor:500,reason:'Partial 1'});
    const a2=await submitRefund(refundA,{paymentId:state.orderA.paymentId,clientRequestId:'m1-14-a2-0002',amountMinor:500,reason:'Partial 2'});
    const a3=await submitRefund(refundA,{paymentId:state.orderA.paymentId,clientRequestId:'m1-14-a3-0003',amountMinor:3056,reason:'Remainder'});
    assert.equal(a1.status,'CREATED');
    assert.equal(a2.status,'CREATED');
    assert.equal(a3.status,'CREATED');

    // Order B: full refund with line + shipping
    const sumB=await fetchSummary(refundA,state.orderB.orderId);
    const b1=await submitRefund(refundA,{
        paymentId:state.orderB.paymentId,
        clientRequestId:'m1-14-b1-0001',
        amountMinor:4056,
        shippingMinor:600,
        lines:[{orderLineId:sumB.lines[0].orderLineId,quantity:1}],
        reason:'Full refund',
    });
    assert.equal(b1.status,'CREATED');

    // Order C: crash/timeout recovery after provider creates refund
    const c1=await submitRefund(refundA,{paymentId:state.orderC.paymentId,clientRequestId:'m1-14-c1-0001',amountMinor:1500,reason:'Crash recovery'});
    await db.query('INSERT INTO local_mock_refund_event (key,"requestId",sequence,result) VALUES ($1,$2,-1,$3::jsonb)',
        ['directive-'+c1.request.id,c1.request.id,JSON.stringify({mode:'fail_after_create'})]);

    // Order D: pending -> requires_action -> failed via signed webhook
    const d1=await submitRefund(refundA,{paymentId:state.orderD.paymentId,clientRequestId:'m1-14-d1-0001',amountMinor:1200,reason:'Async failure'});
    await db.query('INSERT INTO local_mock_refund_event (key,"requestId",sequence,result) VALUES ($1,$2,-1,$3::jsonb)',
        ['directive-'+d1.request.id,d1.request.id,JSON.stringify({mode:'pending'})]);

    // Order E: canceled via active polling (no webhook), releases capacity for subsequent full refund
    const e1=await submitRefund(refundA,{paymentId:state.orderE.paymentId,clientRequestId:'m1-14-e1-0001',amountMinor:1200,reason:'Canceled poll'});
    await db.query('INSERT INTO local_mock_refund_event (key,"requestId",sequence,result) VALUES ($1,$2,-1,$3::jsonb)',
        ['directive-'+e1.request.id,e1.request.id,JSON.stringify({mode:'canceled',failureReason:'provider_canceled'})]);

    // Order F: wrong_amount mismatch quarantined to REVIEW_REQUIRED
    const f1=await submitRefund(refundA,{paymentId:state.orderF.paymentId,clientRequestId:'m1-14-f1-0001',amountMinor:1000,reason:'Amount mismatch'});
    await db.query('INSERT INTO local_mock_refund_event (key,"requestId",sequence,result) VALUES ($1,$2,-1,$3::jsonb)',
        ['directive-'+f1.request.id,f1.request.id,JSON.stringify({mode:'wrong_amount'})]);

    await saveState('requests',{
        a:[a1.request,a2.request,a3.request],
        b:b1.request,
        c:c1.request,
        d:d1.request,
        e:e1.request,
        f:f1.request,
    });
    console.log('PASS queued 8 pending refund requests and deterministic failure/timeout directives while Worker stopped');
}

async function verifyStage() {
    const state=await loadState('orders');
    const reqs=await loadState('requests');
    const refundA=await adminLogin('A','refund-a@example.invalid',refundPassword('A'));

    // 1. Order A (3 independent partial refunds) and Order B (full refund) settle with distinct re_mock... IDs
    const sumA=await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderA.orderId);
        const p=s.payments[0];
        if(p.settledMinor===4056 && p.pendingMinor===0 && p.refundableMinor===0 &&
            p.requests.every(r=>r.state==='SETTLED' && r.nativeState==='Settled' && /^re_mock[a-f0-9]{32}$/.test(r.providerRefundId ?? ''))) {
            return s;
        }
    },'Order A three partial refunds settled');
    const aIds=sumA.payments[0].requests.map(r=>r.providerRefundId);
    assert.equal(new Set(aIds).size,3);
    const {rows:nativeA}=await db.query(
        'SELECT id,state,"transactionId",total FROM refund WHERE "paymentId"=$1 ORDER BY id',[state.orderA.paymentId]);
    assert.deepEqual(nativeA.map(r=>[r.state,r.total,r.transactionId]),
        [
            ['Settled',500,aIds[0]],
            ['Settled',500,aIds[1]],
            ['Settled',3056,aIds[2]],
        ]);

    await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderB.orderId);
        const p=s.payments[0];
        return p.settledMinor===4056 && p.refundableMinor===0 && p.requests[0].state==='SETTLED';
    },'Order B full refund settled');
    console.log('PASS three independent partial refunds (500 + 500 + 3056 = 4056) and full refund settled with unique provider IDs');

    // 2. Order C crash/timeout recovery: 1 mock refund created despite fail_after_create, settles without duplicate
    const sumC=await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderC.orderId);
        const r=s.payments[0].requests[0];
        if(r.state==='SETTLED' && r.nativeState==='Settled') return s;
    },'Order C crash recovery');
    const {rows:[cEvents]}=await db.query(
        'SELECT count(*)::int AS count FROM local_mock_refund_event WHERE "requestId"=$1 AND sequence>=0',[reqs.c.id]);
    assert.equal(cEvents.count,1);
    assert.equal(sumC.payments[0].settledMinor,1500);
    assert.equal(sumC.payments[0].refundableMinor,2556);
    console.log('PASS timeout after provider refund creation recovered without creating a second provider refund');

    // 3. Order D: pending -> requires_action (still holds capacity) -> failed via duplicate signed webhook (releases capacity)
    const sumDPending=await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderD.orderId);
        const r=s.payments[0].requests[0];
        if(r.state==='SUBMITTED' && r.providerStatus==='pending') return s;
    },'Order D pending');
    assert.equal(sumDPending.payments[0].pendingMinor,1200);
    assert.equal(sumDPending.payments[0].refundableMinor,2856);

    const {rows:[dEvent0]}=await db.query(
        'SELECT result FROM local_mock_refund_event WHERE "requestId"=$1 AND sequence=0',[reqs.d.id]);
    await db.query('INSERT INTO local_mock_refund_event (key,"requestId",sequence,result) VALUES ($1,$2,1,$3::jsonb)',
        ['d-action-'+reqs.d.id,reqs.d.id,JSON.stringify({...dEvent0.result,status:'requires_action'})]);
    await sendSignedRefundWebhook('evt_refund_action_1','refund.updated',dEvent0.result.id,state.orderD.intentId,'requires_action');

    const sumDAction=await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderD.orderId);
        const r=s.payments[0].requests[0];
        if(r.state==='SUBMITTED' && r.providerStatus==='requires_action') return s;
    },'Order D requires_action');
    assert.equal(sumDAction.payments[0].pendingMinor,1200);
    assert.equal(sumDAction.payments[0].refundableMinor,2856);

    await db.query('INSERT INTO local_mock_refund_event (key,"requestId",sequence,result) VALUES ($1,$2,2,$3::jsonb)',
        ['d-fail-'+reqs.d.id,reqs.d.id,JSON.stringify({...dEvent0.result,status:'failed',failure_reason:'expired_or_declined'})]);
    await sendSignedRefundWebhook('evt_refund_fail_1','refund.failed',dEvent0.result.id,state.orderD.intentId,'failed');
    await sendSignedRefundWebhook('evt_refund_fail_1','refund.failed',dEvent0.result.id,state.orderD.intentId,'failed');

    const sumDFailed=await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderD.orderId);
        const r=s.payments[0].requests[0];
        if(r.state==='FAILED' && r.nativeState==='Failed') return s;
    },'Order D failed and released');
    assert.equal(sumDFailed.payments[0].pendingMinor,0);
    assert.equal(sumDFailed.payments[0].refundableMinor,4056);
    assert.equal(sumDFailed.payments[0].requests[0].failureReason,'expired_or_declined');

    // 4. Order E: active polling observes canceled (without webhook), releases capacity, allows subsequent full refund
    const sumECanceled=await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderE.orderId);
        const r=s.payments[0].requests[0];
        if(r.state==='FAILED' && r.nativeState==='Failed') return s;
    },'Order E active poll release');
    assert.equal(sumECanceled.payments[0].refundableMinor,4056);
    const e2=await submitRefund(refundA,{paymentId:state.orderE.paymentId,clientRequestId:'m1-14-e2-0002',amountMinor:4056,reason:'Re-refund after release'});
    assert.equal(e2.status,'CREATED');
    await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderE.orderId);
        const p=s.payments[0];
        return p.settledMinor===4056 && p.pendingMinor===0 && p.refundableMinor===0 && p.requests.length===2 &&
            p.requests[1].state==='SETTLED' && p.requests[1].nativeState==='Settled';
    },'Order E second full refund settled');
    console.log('PASS pending/requires_action hold capacity; webhook failure and active canceled poll release capacity for re-refund');

    // 5. Order F: tampered provider amount quarantined to REVIEW_REQUIRED
    await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderF.orderId);
        const r=s.payments[0].requests[0];
        return r.state==='REVIEW_REQUIRED' && r.nativeState==='Pending';
    },'Order F amount mismatch quarantine');
    console.log('PASS provider amount mismatch quarantined to REVIEW_REQUIRED with conservative reservation preserved');

    // 6. Out-of-order stale webhook on Order A's first settled refund never downgrades it
    await sendSignedRefundWebhook('evt_refund_stale_1','refund.created',aIds[0],state.orderA.intentId,'pending');
    await sendSignedRefundWebhook('evt_refund_stale_2','refund.updated',aIds[0],state.orderA.intentId,'pending');
    await waitFor(async()=>{
        const {rows}=await db.query(
            'SELECT state FROM stripe_webhook_receipt WHERE "eventId" IN ($1,$2)',
            ['evt_refund_stale_1','evt_refund_stale_2']);
        return rows.length===2 && rows.every(r=>r.state==='PROCESSED');
    },'stale webhook processed without downgrade');
    const sumAAfterStale=await fetchSummary(refundA,state.orderA.orderId);
    assert.equal(sumAAfterStale.payments[0].requests[0].state,'SETTLED');
    assert.equal(sumAAfterStale.payments[0].requests[0].nativeState,'Settled');

    // 7. Late post-settlement reversal on Order A's second refund records 1 correction and preserves native Settled Refund
    const {rows:[a2Event0]}=await db.query(
        'SELECT result FROM local_mock_refund_event WHERE "requestId"=$1 AND sequence=0',[reqs.a[1].id]);
    await db.query('INSERT INTO local_mock_refund_event (key,"requestId",sequence,result) VALUES ($1,$2,1,$3::jsonb)',
        ['a2-rev-'+reqs.a[1].id,reqs.a[1].id,JSON.stringify({...a2Event0.result,status:'failed',failure_reason:'late_reversal'})]);
    await sendSignedRefundWebhook('evt_late_rev_1','refund.failed',aIds[1],state.orderA.intentId,'failed');
    await sendSignedRefundWebhook('evt_late_rev_2','refund.failed',aIds[1],state.orderA.intentId,'failed');

    const sumAReversed=await waitFor(async()=>{
        const s=await fetchSummary(refundA,state.orderA.orderId);
        const second=s.payments[0].requests[1];
        if(second.state==='REVIEW_REQUIRED' && second.corrections.length===1) return s;
    },'Order A late reversal correction');
    const reversed=sumAReversed.payments[0].requests[1];
    assert.equal(reversed.nativeState,'Settled');
    assert.equal(reversed.corrections[0].previousStatus,'succeeded');
    assert.equal(reversed.corrections[0].observedStatus,'failed');
    assert.equal(reversed.corrections[0].reason,'late_reversal');

    const {rows:revReceipts}=await db.query(
        'SELECT state,reason FROM stripe_webhook_receipt WHERE "eventId" IN ($1,$2)',
        ['evt_late_rev_1','evt_late_rev_2']);
    assert.deepEqual(revReceipts,[
        {state:'QUARANTINED',reason:'REFUND_REVIEW'},
        {state:'QUARANTINED',reason:'REFUND_REVIEW'},
    ]);

    // 8. Unknown refund webhook older than 24h is quarantined as UNKNOWN_REFUND
    await sendSignedRefundWebhook('evt_unknown_refund_1','refund.updated','re_unknown999',state.orderA.intentId,'succeeded');
    await db.query('UPDATE stripe_webhook_receipt SET "receivedAt"=now()-interval \'25 hours\' WHERE "eventId"=$1',
        ['evt_unknown_refund_1']);
    await waitFor(async()=>{
        const {rows:[row]}=await db.query(
            'SELECT state,reason FROM stripe_webhook_receipt WHERE "eventId"=$1',['evt_unknown_refund_1']);
        return row?.state==='QUARANTINED' && row?.reason==='UNKNOWN_REFUND';
    },'unknown refund webhook quarantined');

    // 9. Stock levels and stock movements remain completely unchanged
    assert.deepEqual(await stockSnapshot(),state.stock);
    console.log('PASS stale webhooks ignored, late reversal recorded without mutating Settled refund, unknown refund quarantined, stock unchanged');
}

async function main() {
    await db.connect();
    if(stage==='prepare') await prepareStage();
    else if(stage==='interrupted') await interruptedStage();
    else await verifyStage();
}

main().catch(error=>{
    console.error(error);
    process.exitCode=1;
}).finally(()=>db.end().catch(()=>{}));
