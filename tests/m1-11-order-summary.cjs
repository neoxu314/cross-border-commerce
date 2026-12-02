const assert = require('node:assert/strict');
const {setTimeout: wait} = require('node:timers/promises');
const {randomBytes} = require('node:crypto');
const {Client} = require('pg');

const db = new Client({host:process.env.DB_HOST, port:Number(process.env.DB_PORT),
    database:process.env.DB_NAME, user:'commerce', password:process.env.DB_PASSWORD});
const address = {fullName:'Summary Fixture', streetLine1:'11 Fixture Way', city:'Testville',
    province:'CA', postalCode:'90001', countryCode:'US'};
const emailAddress = 'summary-fixture@example.invalid';
const summary = 'query($code:String!){orderByCode(code:$code){code state currencyCode totalWithTax orderPlacedAt}}';
const paymentResult = 'status attemptId';

async function request(query, variables={}, session={}, channel='A', api='shop') {
    const headers = {'content-type':'application/json'};
    if (channel) headers['vendure-token'] = process.env['CHANNEL_'+channel];
    if (session.token) headers.authorization = 'Bearer '+session.token;
    const response = await fetch('http://127.0.0.1:4320/'+api+'-api', {method:'POST', headers,
        body:JSON.stringify({query,variables}), signal:AbortSignal.timeout(10000)});
    if (response.headers.has('vendure-auth-token')) session.token = response.headers.get('vendure-auth-token');
    return {status:response.status, cache:response.headers.get('cache-control'),
        body:response.headers.get('content-type')?.includes('json') ? await response.json() : null};
}

async function shop(query, variables, session) {
    const {body} = await request(query,variables,session);
    assert.ok(body?.data && !body.errors, body?.errors?.[0]?.message ?? 'Shop response lacks data');
    return body.data;
}

async function checkout(variantId, session) {
    const {addItemToOrder:order} = await shop(
        'mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id code}}}',
        {id:variantId},session);
    assert.ok(order?.id && order.code);
    const modify = async (operation, query, variables) => {
        assert.equal((await shop(query,variables,session))[operation].__typename, 'Order');
    };
    await modify('setCustomerForOrder',
        'mutation($input:CreateCustomerInput!){setCustomerForOrder(input:$input){__typename}}',
        {input:{firstName:'Summary',lastName:'Fixture',emailAddress}});
    await modify('setOrderShippingAddress',
        'mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',{input:address});
    const {eligibleShippingMethods:[delivery]} = await shop('{eligibleShippingMethods{id}}',{},session);
    await modify('setOrderShippingMethod',
        'mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',{ids:[delivery.id]});
    const {localCheckoutQuote:quote} = await shop('{localCheckoutQuote{ticket totalMinor}}',{},session);
    assert.equal(quote.totalMinor,'4056');
    const {confirmLocalCheckoutQuote:confirmed} = await shop(
        'mutation($ticket:String!){confirmLocalCheckoutQuote(ticket:$ticket){status confirmedQuoteVersion}}',
        {ticket:quote.ticket},session);
    assert.equal(confirmed.status,'CONFIRMED');
    const mutation = 'mutation($input:LocalPaymentInput!){localPayment(input:$input){'+paymentResult+'}}';
    const {localPayment:attempt} = await shop(mutation,{input:{action:'BEGIN',quoteVersion:confirmed.confirmedQuoteVersion}},session);
    assert.equal(attempt.status,'READY');
    const {localCheckoutFixture:fixture} = await shop(
        'mutation($id:String!){localCheckoutFixture(attemptId:$id,decision:authorize){accepted credential}}',
        {id:attempt.attemptId},session);
    assert.ok(fixture.accepted);
    const {localPayment:authorized} = await shop(mutation,{input:{action:'CONFIRM',attemptId:attempt.attemptId,
        round:1,confirmationToken:fixture.credential}},session);
    assert.equal(authorized.status,'REQUIRES_CAPTURE');
    return {...order,attemptId:attempt.attemptId};
}

async function waitForOrder(order) {
    for (let i=0; i<120; i++) {
        const {rows:[state]} = await db.query('SELECT state,"orderPlacedAt" FROM "order" WHERE id=$1',[order.id]);
        if (state.state==='PaymentSettled') return state;
        await wait(250);
    }
    assert.fail('Mock order did not settle');
}

async function denied(code, session, channel='A') {
    const {body,cache} = await request(summary,{code},session,channel);
    assert.match(cache??'', /(?:^|,\s*)no-store(?:,|$)/);
    assert.equal(body.data?.orderByCode,null);
    assert.equal(body.errors?.length,1);
    const [{message,extensions}] = body.errors;
    return {message,code:extensions?.code};
}

async function main() {
    assert.equal(process.env.DB_NAME,'commerce_p1_mock');
    const original = {};
    const other = {};
    const {product} = await shop('{product(slug:"field-tee"){variants{id}}}');
    const variantId = product.variants[0].id;
    const first = await checkout(variantId,original);
    const second = await checkout(variantId,other);
    const settled = await waitForOrder(first);
    await waitForOrder(second);
    assert.ok(Date.now() - settled.orderPlacedAt.getTime() < 2 * 60 * 60 * 1000);
    const own = await shop(summary,{code:first.code},original);
    assert.deepEqual(own.orderByCode,{code:first.code,state:'PaymentSettled',currencyCode:'USD',
        totalWithTax:4056,orderPlacedAt:settled.orderPlacedAt.toISOString()});
    assert.equal((await shop(summary,{code:second.code},other)).orderByCode.code,second.code);
    assert.match((await request(summary,{code:first.code},original)).cache??'', /(?:^|,\s*)no-store(?:,|$)/);
    const unknown = await denied('synthetic-unknown-order', {...other});
    for (const [session,channel] of [[{...other},'A'], [{},'A'], [{...original},'B']]) {
        assert.deepEqual(await denied(first.code,session,channel),unknown);
    }
    assert.deepEqual(await denied(second.code,{...original}),unknown);
    assert.equal((await request(summary,{code:first.code},{...original},null)).status,403);
    const admin = {};
    const login = await request('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',
        {p:process.env.ADMIN_PASSWORD},admin,'A','admin');
    assert.equal(login.body.data?.login.__typename,'CurrentUser');
    assert.ok(admin.token);
    assert.deepEqual(await denied(first.code,admin),unknown);
    console.log('PASS two settled guests with the same email read only their own USD 40.56 order; anonymous, other channel and authenticated non-owner denied uniformly');

    const safe = 'query($code:String!){result:orderByCode(code:$code){...Allowed}} fragment Allowed on Order{state ... on Order{totalWithTax}}';
    assert.deepEqual((await shop(safe,{code:first.code},original)).result,{state:'PaymentSettled',totalWithTax:4056});
    for (const fields of ['id','shippingAddress{fullName}', 'billingAddress{fullName}', 'payments{id}',
        'customer{emailAddress}', 'lines{id}', 'internal:payments{id}', '... on Order{payments{id}}']) {
        const {body} = await request('query($code:String!){alias:orderByCode(code:$code){'+fields+'}}',
            {code:first.code},original);
        assert.match(body.errors?.[0]?.message??'', /Only order summary fields/);
        assert.ok(!body.data);
    }
    const unsafe = 'query($code:String!){...Root} fragment Root on Query{orderByCode(code:$code){...Details}} fragment Details on Order{shippingAddress{streetLine1}}';
    assert.match((await request(unsafe,{code:first.code},original)).body.errors?.[0]?.message??'',/Only order summary fields/);
    assert.deepEqual(await shop('query($id:ID!){order(id:$id){code}}',{id:first.id},original),{order:null});
    assert.deepEqual(await shop('{activeOrder{id}}',{},original),{activeOrder:null});
    const {addItemToOrder:replacement} = await shop(
        'mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id code}}}',
        {id:variantId},original);
    assert.notEqual(replacement.id,first.id);
    assert.deepEqual(await denied(replacement.code,{...original}),unknown);
    assert.deepEqual(await shop(summary,{code:first.code},original),own);
    console.log('PASS aliases and fragments cannot add private fields; direct ID lookup and unplaced cart rejected; placed summary survives a new cart');

    await db.query('UPDATE "order" SET "orderPlacedAt"=now()-interval \'25 hours\' WHERE id=$1',[first.id]);
    assert.deepEqual(await denied(first.code,{...original}),unknown);
    await db.query('UPDATE "order" SET "orderPlacedAt"=$2 WHERE id=$1',[first.id,settled.orderPlacedAt]);
    assert.deepEqual(await shop(summary,{code:first.code},original),own);
    const {rows:[stored]} = await db.query('SELECT id,expires FROM session WHERE token=$1',[original.token]);
    assert.ok(stored);
    await db.query('UPDATE session SET expires=now()-interval \'1 minute\' WHERE id=$1',[stored.id]);
    assert.deepEqual(await denied(first.code,{...original}),unknown);
    await db.query('UPDATE session SET expires=$2, invalidated=true WHERE id=$1',[stored.id,stored.expires]);
    assert.deepEqual(await denied(first.code,{...original}),unknown);
    const rotated = randomBytes(32).toString('hex');
    await db.query('UPDATE session SET invalidated=false, token=$2 WHERE id=$1',[stored.id,rotated]);
    assert.deepEqual(await denied(first.code,{...original}),unknown);
    assert.deepEqual(await shop(summary,{code:first.code},{token:rotated}),own);
    console.log('PASS summary expires after 24 hours; persisted session expiry, revocation and token rotation beat a cached session');

    const status = 'query($id:String!){localPaymentStatus(attemptId:$id){status}}';
    assert.equal((await shop(status,{id:second.attemptId},other)).localPaymentStatus.status,'SETTLED');
    await db.query('UPDATE session SET invalidated=true WHERE token=$1',[other.token]);
    assert.equal((await shop(status,{id:second.attemptId},{...other})).localPaymentStatus.status,'NOT_AVAILABLE');
    const {localCheckoutPayment} = await shop('{localCheckoutPayment{attempt{status}}}',{},{...other});
    assert.equal(localCheckoutPayment.attempt,null);
    console.log('PASS payment status and checkout details are suppressed for a revoked session');

    const result = await db.query('SELECT count(*)::int AS count FROM payment WHERE "orderId"=$1 AND state=$2',[first.id,'Settled']);
    assert.equal(result.rows[0].count,1);
    console.log('PASS repeated reads leave exactly one settled payment');
}

db.connect().then(main).catch(error => {console.error(error.message);process.exitCode=1;}).finally(()=>db.end());
