const assert=require('node:assert/strict');
const {createHmac}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const {Client}=require('pg');
const Stripe=require('stripe');

const host='http://127.0.0.1:4320';
const stubUrl=process.env.STRIPE_API_BASE_URL;
const webhookSecret=process.env.STRIPE_WEBHOOK_SECRET;
const expectedAccount=process.env.STRIPE_ACCOUNT_ID;
const db=new Client({
    host:process.env.DB_HOST,
    port:Number(process.env.DB_PORT),
    database:process.env.DB_NAME,
    user:'commerce',
    password:process.env.DB_PASSWORD,
});

const contact={firstName:'Sandbox',lastName:'Stub',emailAddress:'sandbox-sdk@example.invalid'};
const address={fullName:'Sandbox Stub',streetLine1:'12 Fixture Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};

function refundPassword(site) {
    return createHmac('sha256',process.env['OPERATOR_'+site]).update('local-refund-operator-'+site).digest('hex');
}

async function stubControl(body) {
    const res=await fetch(stubUrl+'/_stub/control',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
    });
    assert.equal(res.status,200);
}

async function stubRequests() {
    const res=await fetch(stubUrl+'/_stub/requests');
    assert.equal(res.status,200);
    return (await res.json()).requests;
}

async function graphql(api,channel,query,variables={},auth) {
    const headers={'content-type':'application/json'};
    if(channel) headers['vendure-token']=process.env['CHANNEL_'+channel];
    if(auth) headers.authorization='Bearer '+auth;
    const response=await fetch(host+'/'+api+'-api',{
        method:'POST',headers,body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(12000),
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

async function prepareCart(postalCode='90001') {
    const cart={};
    const {product}=await shopData('{product(slug:"field-tee"){variants{id}}}',{},cart);
    await shopData('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id}}}',
        {id:product.variants[0].id},cart);
    await shopData('mutation($input:CreateCustomerInput!){setCustomerForOrder(input:$input){__typename}}',{input:contact},cart);
    await shopData('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',
        {input:{...address,postalCode}},cart);
    const {eligibleShippingMethods:[delivery]}=await shopData('{eligibleShippingMethods{id}}',{},cart);
    await shopData('mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',{ids:[delivery.id]},cart);
    const {localCheckoutQuote:quote}=await shopData('{localCheckoutQuote{ticket totalMinor}}',{},cart);
    assert.equal(quote.totalMinor,'4056');
    const {confirmLocalCheckoutQuote:confirmed}=await shopData(
        'mutation($ticket:String!){confirmLocalCheckoutQuote(ticket:$ticket){status confirmedQuoteVersion}}',
        {ticket:quote.ticket},cart);
    assert.equal(confirmed.status,'CONFIRMED');
    return {cart,quoteVersion:confirmed.confirmedQuoteVersion};
}

async function waitFor(check,label) {
    const deadline=Date.now()+40000;
    let lastError;
    while(Date.now()<deadline) {
        try {
            const val=await check();
            if(val) return val;
        } catch(error) {
            lastError=error;
        }
        await wait(300);
    }
    throw lastError ?? new Error('Timed out waiting for '+label);
}

async function sendSignedRefundWebhook(eventId,type,refundId,intentId,status) {
    const payload=JSON.stringify({
        object:'event',
        id:eventId,
        type,
        api_version:Stripe.API_VERSION,
        livemode:false,
        account:expectedAccount,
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
    });
    assert.equal(res.status,200);
}

async function verifyInterruptedIntent() {
    const flow=await prepareCart();
    const begin=async()=> (await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId}}',
        {input:{action:'BEGIN',quoteVersion:flow.quoteVersion}},flow.cart)).localPayment;
    await stubControl({action:'set_fault',target:'pi_padding',mode:151});
    await stubControl({action:'set_fault',target:'intent_create',mode:'timeout_after_commit'});
    const started=await begin();
    assert.equal(started.status,'PROCESSING');
    await db.query(`UPDATE local_payment_attempt SET "expiresAt"=NOW()-INTERVAL '1 minute',
        "reconcileAfter"=NOW() WHERE id=$1`,[started.attemptId]);
    const state=async()=> (await db.query(`SELECT a.state,a."closedAt",a."intentId",h."releasedAt"
        FROM local_payment_attempt a JOIN inventory_hold h ON h."quoteVersion"=a."quoteVersion" WHERE a.id=$1`,
        [started.attemptId])).rows[0];
    await waitFor(async()=> (await state()).state==='REVIEW_REQUIRED','expired unverified payment marked for review');
    assert.deepEqual(await state(),{state:'REVIEW_REQUIRED',closedAt:null,intentId:null,releasedAt:null});
    assert.equal((await begin()).status,'REVIEW_REQUIRED');

    // Reveal the committed intent, but only on page two. There is no completed authorization.
    await stubControl({action:'set_fault',target:'pi_padding',mode:55});
    await db.query('UPDATE local_payment_attempt SET "reconcileAfter"=NOW() WHERE id=$1',[started.attemptId]);
    await waitFor(async()=> (await state()).state==='CANCELED','late uncharged intent canceled');
    const result=await state();
    assert.ok(result.intentId && result.closedAt && result.releasedAt);
    const requests=await stubRequests();
    assert.equal(requests.filter(r=>r.method==='POST' && r.path==='/v1/payment_intents' &&
        r.params.metadata.localPaymentAttemptId===started.attemptId).length,1);
    assert.equal(requests.filter(r=>r.method==='POST' && r.path===`/v1/payment_intents/${result.intentId}/cancel`).length,1);
    assert.equal(requests.filter(r=>r.method==='POST' && r.path===`/v1/payment_intents/${result.intentId}/capture`).length,0);
    await stubControl({action:'set_fault',target:'pi_padding',mode:0});
    console.log('PASS expired payment with lost create response holds stock for review; paginated discovery cancels once before release');
}

async function verifyInterruptedRefund(payment,requestRefund) {
    const state=async id=> (await db.query(`SELECT q.state,q."providerRefundId",q."reconcileAfter",
        r.state AS "nativeState",r.total FROM local_refund_request q JOIN refund r ON r.id=q."refundId" WHERE q.id=$1`,[id])).rows[0];
    const writes=async key=> (await stubRequests()).filter(r=>r.method==='POST' && r.path==='/v1/refunds' && r.idempotencyKey===key);
    const wake=async(id,age=false)=>{
        await db.query(`UPDATE local_refund_request SET "reconcileAfter"=NOW(),
            "createdAt"=CASE WHEN $2 THEN NOW()-INTERVAL '25 hours' ELSE "createdAt" END WHERE id=$1`,[id,age]);
    };

    // Keep the normal Worker from dispatching until the local copy and old timestamps are staged.
    await stubControl({action:'set_fault',target:'re_list',mode:'unavailable'});
    const lost=await requestRefund('m1-recovery-lost',500);
    const endpoint=new URL(stubUrl);
    const stripe=new Stripe(process.env.STRIPE_SECRET_KEY,{
        host:endpoint.hostname,port:endpoint.port,protocol:'http',maxNetworkRetries:0,telemetry:false,
    });
    await stubControl({action:'set_fault',target:'refund_create',mode:'timeout_after_commit'});
    await assert.rejects(stripe.refunds.create({
        payment_intent:payment.intentId,amount:500,
        metadata:{localRefundRequestId:lost.id,operationKey:lost.operationKey},
    },{idempotencyKey:lost.operationKey}),error=>error.statusCode===504);
    await wake(lost.id,true);
    await waitFor(async()=> (await state(lost.id)).state==='REVIEW_REQUIRED','aged refund with unavailable Stripe list');
    assert.equal((await state(lost.id)).nativeState,'Pending');

    await stubControl({action:'set_fault',target:'re_padding',mode:105});
    await stubControl({action:'set_fault',target:'re_list',mode:'available'});
    await wake(lost.id);
    await waitFor(async()=> (await state(lost.id)).state==='SETTLED','old refund found on page two');
    assert.equal((await state(lost.id)).nativeState,'Settled');
    assert.equal((await writes(lost.operationKey)).length,1);

    await stubControl({action:'set_fault',target:'re_padding',mode:301});
    const uncertain=await requestRefund('m1-recovery-limited',1000);
    await waitFor(async()=> (await state(uncertain.id)).state==='REVIEW_REQUIRED','incomplete refund list retained for review');
    assert.equal((await writes(uncertain.operationKey)).length,0);
    assert.equal((await state(uncertain.id)).nativeState,'Pending');

    // A separately aged request with a genuinely empty match must also remain read-only,
    // even after the incomplete search becomes exhaustive.
    await stubControl({action:'set_fault',target:'re_list',mode:'unavailable'});
    const aged=await requestRefund('m1-recovery-expiry',500);
    await wake(aged.id,true);
    await stubControl({action:'set_fault',target:'re_padding',mode:0});
    await stubControl({action:'set_fault',target:'re_list',mode:'available'});
    await wake(aged.id);
    await wake(uncertain.id);
    await waitFor(async()=> {
        for(const request of [uncertain,aged]) {
            const row=await state(request.id);
            if(row.state!=='REVIEW_REQUIRED' || row.reconcileAfter.getTime()-Date.now()<60_000) return false;
        }
        return true;
    },'complete query still does not authorize replacement refunds');
    for(const request of [uncertain,aged]) {
        const row=await state(request.id);
        assert.equal(row.nativeState,'Pending');
        assert.equal(row.providerRefundId,null);
        assert.equal((await writes(request.operationKey)).length,0);
    }
    console.log('PASS aged and incomplete refund lookups retain native reservations without POST; a late page-two fact settles once');
}

async function main() {
    await db.connect();

    // 1. Account mismatch fails closed before creating any PaymentIntent
    await stubControl({action:'set_account',accountId:'acct_wrong999'});
    const mismatchCart=await prepareCart('90001');
    const mismatchBegin=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId}}',
        {input:{action:'BEGIN',quoteVersion:mismatchCart.quoteVersion}},mismatchCart.cart);
    assert.equal(mismatchBegin.localPayment.status,'PROCESSING');
    const createsBefore=(await stubRequests()).filter(r=>r.method==='POST' && r.path==='/v1/payment_intents');
    assert.equal(createsBefore.length,0);
    await stubControl({action:'set_account',accountId:expectedAccount});
    console.log('PASS mismatched Stripe account fails closed before creating any PaymentIntent');

    // 2. Verify localCheckoutFixture disabled in sandbox mode, and check publishable key exposed on checkout
    const checkoutInfo=await shopData('{localCheckoutPayment{enabled sandboxPublishableKey}}',{},mismatchCart.cart);
    assert.equal(checkoutInfo.localCheckoutPayment.enabled,true);
    assert.equal(checkoutInfo.localCheckoutPayment.sandboxPublishableKey,process.env.STRIPE_PUBLISHABLE_KEY);
    const fixtureDisabled=await shopData(
        'mutation($id:String!){localCheckoutFixture(attemptId:$id,decision:authorize){accepted credential}}',
        {id:mismatchBegin.localPayment.attemptId},mismatchCart.cart);
    assert.deepEqual(fixtureDisabled.localCheckoutFixture,{accepted:false,credential:null});

    // 3. 3DS payment flow + same-amount new quote version (90001 -> 90002) creates distinct PI & key
    const flow1=await prepareCart('90001');
    const begin1=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId amountMinor currency}}',
        {input:{action:'BEGIN',quoteVersion:flow1.quoteVersion}},flow1.cart);
    assert.deepEqual([begin1.localPayment.status,begin1.localPayment.amountMinor,begin1.localPayment.currency],
        ['READY','4056','USD']);

    const {rows:[attempt1]}=await db.query(
        'SELECT id,"intentId","quoteVersion" FROM local_payment_attempt WHERE id=$1',[begin1.localPayment.attemptId]);
    assert.match(attempt1.intentId,/^pi_stub/);

    // Prepare flow2 with 90001 then re-quote with postalCode 90002 (same USD 40.56 total) before BEGIN -> distinct quoteVersion, attempt & PI
    const flow2=await prepareCart('90001');
    await shopData('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',
        {input:{...address,postalCode:'90002'}},flow2.cart);
    const {localCheckoutQuote:quote2}=await shopData('{localCheckoutQuote{ticket totalMinor}}',{},flow2.cart);
    assert.equal(quote2.totalMinor,'4056');
    const {confirmLocalCheckoutQuote:confirmed2}=await shopData(
        'mutation($ticket:String!){confirmLocalCheckoutQuote(ticket:$ticket){status confirmedQuoteVersion}}',
        {ticket:quote2.ticket},flow2.cart);
    assert.equal(confirmed2.status,'CONFIRMED');
    assert.notEqual(confirmed2.confirmedQuoteVersion,flow2.quoteVersion);
    flow2.quoteVersion=confirmed2.confirmedQuoteVersion;

    const begin2=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId}}',
        {input:{action:'BEGIN',quoteVersion:flow2.quoteVersion}},flow2.cart);
    assert.equal(begin2.localPayment.status,'READY');
    assert.notEqual(begin2.localPayment.attemptId,begin1.localPayment.attemptId);

    const piCreates=(await stubRequests()).filter(r=>r.method==='POST' && r.path==='/v1/payment_intents');
    assert.equal(piCreates.length,2);
    assert.notEqual(piCreates[0].idempotencyKey,piCreates[1].idempotencyKey);
    assert.equal(piCreates[0].stripeVersion,Stripe.API_VERSION);
    assert.deepEqual([
        piCreates[0].params.amount,
        piCreates[0].params.currency,
        piCreates[0].params.confirmation_method,
        piCreates[0].params.capture_method,
        piCreates[0].params.allowed_payment_method_types,
    ],['4056','usd','automatic','manual',['card']]);
    assert.equal(piCreates[0].params.metadata.localPaymentAttemptId,begin1.localPayment.attemptId);
    assert.equal(piCreates[0].params.metadata.quoteVersion,flow1.quoteVersion);
    assert.equal(JSON.stringify(piCreates[0].params.metadata).includes('example.invalid'),false);
    console.log('PASS stripe-node sends exact USD PaymentIntent params with manual capture, version header, no PII, and distinct keys for same-amount quotes');

    // Confirm flow1 with 3DS, complete the issuer action, and recover a capture timeout after commit.
    const confirm3ds=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId nextRound clientSecret}}',
        {input:{action:'CONFIRM',attemptId:begin1.localPayment.attemptId,round:1,confirmationToken:'ctoken_3ds001'}},
        flow1.cart);
    assert.equal(confirm3ds.localPayment.status,'REQUIRES_ACTION');
    assert.equal(confirm3ds.localPayment.nextRound,2);
    assert.match(confirm3ds.localPayment.clientSecret,/^pi_stub.*_secret_3ds$/);

    // Ensure clientSecret is NOT stored in DB
    const {rows:[dbAttemptText]}=await db.query(
        'SELECT row_to_json(a)::text AS json FROM local_payment_attempt a WHERE id=$1',[begin1.localPayment.attemptId]);
    assert.equal(dbAttemptText.json.includes('_secret_'),false);

    // Round 2 before 3DS completes is ignored
    const earlyRound2=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status}}',
        {input:{action:'CONFIRM',attemptId:begin1.localPayment.attemptId,round:2}},flow1.cart);
    assert.equal(earlyRound2.localPayment.status,'REQUIRES_ACTION');

    const capturePath=`/v1/payment_intents/${attempt1.intentId}/capture`;
    assert.equal((await stubRequests()).filter(r=>r.path===capturePath).length,0);
    await stubControl({action:'set_fault',target:'capture',mode:'timeout_after_commit'});
    await stubControl({action:'complete_3ds',intentId:attempt1.intentId});

    const settled1=await waitFor(async()=>{
        const {rows:[row]}=await db.query(
            'SELECT "orderId","paymentId",state FROM local_payment_attempt WHERE id=$1',[begin1.localPayment.attemptId]);
        if(row?.state==='SETTLED' && row.paymentId!=null) return row;
    },'flow1 settled after capture timeout recovery');
    const paymentRequests=await stubRequests();
    assert.equal(paymentRequests.filter(r=>r.path===capturePath).length,1);
    const confirms=paymentRequests.filter(r=>r.path===`/v1/payment_intents/${attempt1.intentId}/confirm`);
    assert.equal(confirms.length,1);
    assert.equal(confirms[0].params.use_stripe_sdk,'true');
    console.log('PASS hosted 3DS proceeds without a second confirmation; capture timeout-after-commit settles once');

    // 4. Card decline flow on flow2 -> DECLINED -> Worker cancels uncaptured PI & releases inventory
    const declineRes=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status}}',
        {input:{action:'CONFIRM',attemptId:begin2.localPayment.attemptId,round:1,confirmationToken:'ctoken_decline001'}},
        flow2.cart);
    assert.equal(declineRes.localPayment.status,'DECLINED');
    await waitFor(async()=>{
        const {rows:[row]}=await db.query(
            'SELECT a.state,h."releasedAt" FROM local_payment_attempt a JOIN inventory_hold h ON h."quoteVersion"=a."quoteVersion" WHERE a.id=$1',
            [begin2.localPayment.attemptId]);
        return row?.state==='CANCELED' && Boolean(row.releasedAt);
    },'declined attempt canceled and inventory released');
    console.log('PASS card decline transitions to DECLINED and Worker cancels uncaptured PI + releases inventory');

    // 5. Refunds via Stripe SDK: 3 independent partial refunds (500 + 500 + 3056) with timeout-after-commit on first refund!
    const adminRes=await graphql('admin','A',
        'mutation($u:String!,$p:String!){login(username:$u,password:$p){__typename}}',
        {u:'refund-a@example.invalid',p:refundPassword('A')});
    assert.equal(adminRes.data.login.__typename,'CurrentUser');
    const refundToken=adminRes.token;

    await stubControl({action:'set_fault',target:'refund_create',mode:'timeout_after_commit'});
    const reqMut=`mutation RequestLocalRefund($input: RequestLocalRefundInput!) {
        requestLocalRefund(input: $input) {
            status request { id operationKey refundId }
        }
    }`;
    const r1=await graphql('admin','A',reqMut,{input:{
        paymentId:String(settled1.paymentId),clientRequestId:'m1-14a-r1-0001',amountMinor:500,reason:'Sandbox partial 1',
    }},refundToken);
    assert.equal(r1.data.requestLocalRefund.status,'CREATED');

    await waitFor(async()=>{
        const {rows:[row]}=await db.query(
            'SELECT state,"providerRefundId" FROM local_refund_request WHERE id=$1',
            [r1.data.requestLocalRefund.request.id]);
        return row?.state==='SETTLED' && /^re_stub/.test(row.providerRefundId ?? '');
    },'refund 1 settled after timeout-after-commit');

    const r2=await graphql('admin','A',reqMut,{input:{
        paymentId:String(settled1.paymentId),clientRequestId:'m1-14a-r2-0002',amountMinor:500,reason:'Sandbox partial 2',
    }},refundToken);
    const r3=await graphql('admin','A',reqMut,{input:{
        paymentId:String(settled1.paymentId),clientRequestId:'m1-14a-r3-0003',amountMinor:3056,reason:'Sandbox remainder',
    }},refundToken);
    assert.equal(r2.data.requestLocalRefund.status,'CREATED');
    assert.equal(r3.data.requestLocalRefund.status,'CREATED');

    await waitFor(async()=>{
        const {rows}=await db.query(
            'SELECT state,"providerRefundId" FROM local_refund_request WHERE "paymentId"=$1 ORDER BY "createdAt"',
            [settled1.paymentId]);
        return rows.length===3 && rows.every(row=>row.state==='SETTLED' && /^re_stub/.test(row.providerRefundId ?? ''));
    },'all 3 partial refunds settled');

    const {rows:nativeRefs}=await db.query(
        'SELECT state,total,"transactionId" FROM refund WHERE "paymentId"=$1 ORDER BY id',[settled1.paymentId]);
    assert.equal(nativeRefs.length,3);
    assert.equal(new Set(nativeRefs.map(r=>r.transactionId)).size,3);
    assert.deepEqual(nativeRefs.map(r=>[r.state,r.total]),[['Settled',500],['Settled',500],['Settled',3056]]);

    const refundCreates=(await stubRequests()).filter(r=>r.method==='POST' && r.path==='/v1/refunds');
    assert.equal(refundCreates.length,3);
    assert.equal(new Set(refundCreates.map(r=>r.idempotencyKey)).size,3);

    // 6. Pending -> failed refund webhook releases capacity on a fresh settled order
    const flow3=await prepareCart('90001');
    const begin3=await shopData('mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId}}',
        {input:{action:'BEGIN',quoteVersion:flow3.quoteVersion}},flow3.cart);
    await shopData('mutation($input:LocalPaymentInput!){localPayment(input:$input){status}}',
        {input:{action:'CONFIRM',attemptId:begin3.localPayment.attemptId,round:1,confirmationToken:'ctoken_ok001'}},flow3.cart);
    const settled3=await waitFor(async()=>{
        const {rows:[row]}=await db.query(
            'SELECT "orderId","paymentId","intentId",state FROM local_payment_attempt WHERE id=$1',[begin3.localPayment.attemptId]);
        if(row?.state==='SETTLED' && row.paymentId!=null) return row;
    },'flow3 settled');

    await stubControl({action:'set_fault',target:'refund_status',mode:'pending'});
    const rPending=await graphql('admin','A',reqMut,{input:{
        paymentId:String(settled3.paymentId),clientRequestId:'m1-14a-r4-0004',amountMinor:1000,reason:'Async fail test',
    }},refundToken);
    const req4Id=rPending.data.requestLocalRefund.request.id;
    const ref4Id=await waitFor(async()=>{
        const {rows:[row]}=await db.query(
            'SELECT state,"providerRefundId" FROM local_refund_request WHERE id=$1',[req4Id]);
        if(row?.state==='SUBMITTED' && row.providerRefundId) return row.providerRefundId;
    },'refund 4 pending submitted');

    await stubControl({action:'advance_refund',refundId:ref4Id,status:'failed',failure_reason:'declined'});
    await sendSignedRefundWebhook('evt_stub_ref_fail_1','refund.failed',ref4Id,settled3.intentId,'failed');
    await waitFor(async()=>{
        const {rows:[row]}=await db.query(
            'SELECT state,"failureReason" FROM local_refund_request WHERE id=$1',[req4Id]);
        return row?.state==='FAILED' && row.failureReason==='declined';
    },'refund 4 failed via webhook');

    await verifyInterruptedIntent();
    await verifyInterruptedRefund(settled3,async(clientRequestId,amountMinor)=>{
        const result=await graphql('admin','A',reqMut,{input:{
            paymentId:String(settled3.paymentId),clientRequestId,amountMinor,reason:'Refund recovery fixture',
        }},refundToken);
        assert.equal(result.data.requestLocalRefund.status,'CREATED');
        return result.data.requestLocalRefund.request;
    });

    // Verify no secret or client_secret leaked into DB
    const {rows:allSecrets}=await db.query(`
        SELECT count(*)::int AS count FROM (
            SELECT row_to_json(a)::text AS j FROM local_payment_attempt a
            UNION ALL SELECT row_to_json(o)::text FROM local_payment_operation o
            UNION ALL SELECT row_to_json(r)::text FROM local_refund_request r
            UNION ALL SELECT row_to_json(w)::text FROM stripe_webhook_receipt w
        ) t WHERE j LIKE '%sk_test_%' OR j LIKE '%whsec_%' OR j LIKE '%_secret_%'
    `);
    assert.equal(allSecrets[0].count,0);
    console.log('PASS timeout-first-query refund recovery, 3 independent re_stub IDs, signed webhook failure release, and zero DB secrets');
}

main().catch(error=>{
    console.error(error);
    process.exitCode=1;
}).finally(()=>db.end().catch(()=>{}));
