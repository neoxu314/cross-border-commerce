const assert=require('node:assert/strict');
const {createHmac,randomUUID}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const {Client}=require('pg');
const {bootstrap,OrderService}=require('@vendure/core');
const {config}=require('./dist/commerce/config');

const host='http://127.0.0.1:4320';
const db=new Client({
    host:process.env.DB_HOST,
    port:Number(process.env.DB_PORT),
    database:process.env.DB_NAME,
    user:'commerce',
    password:process.env.DB_PASSWORD,
});

const contact={firstName:'Refund',lastName:'Fixture',emailAddress:'refund-backend@example.invalid'};
const address={fullName:'Refund Fixture',streetLine1:'12 Fixture Way',city:'Testville',province:'CA',
    postalCode:'90001',countryCode:'US'};

const SUMMARY_QUERY=`query LocalOrderRefunds($orderId: ID!) {
    localOrderRefunds(orderId: $orderId) {
        enabled orderId orderCode orderState currency shippingWithTaxMinor
        lines { orderLineId sku placedQuantity refundedQuantity remainingQuantity }
        payments {
            paymentId intentId currency capturedMinor settledMinor pendingMinor refundableMinor
            requests {
                id clientRequestId operationKey refundId nativeState state amountMinor shippingMinor reason
                lines { orderLineId quantity }
                providerRefundId failureReason createdAt
            }
        }
    }
}`;

const REQUEST_MUTATION=`mutation RequestLocalRefund($input: RequestLocalRefundInput!) {
    requestLocalRefund(input: $input) {
        status message
        request {
            id clientRequestId operationKey refundId nativeState state amountMinor shippingMinor reason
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

async function shopData(query,variables={},cart={},channel='A') {
    const res=await graphql('shop',channel,query,variables,cart.token);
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
            'SELECT "orderId","paymentId",state FROM local_payment_attempt WHERE id=$1',[started.attemptId]);
        if(attempt?.state==='SETTLED' && attempt.paymentId!=null) {
            return {orderId:String(attempt.orderId),paymentId:String(attempt.paymentId),attemptId:started.attemptId,cart};
        }
        await wait(250);
    }
    throw new Error('Timed out waiting for local payment settlement');
}

async function createAuthorizedOrderWithoutCapture() {
    const cart={};
    const {product}=await shopData('{product(slug:"field-tee"){variants{id}}}',{},cart);
    await shopData('mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){... on Order{id}}}',
        {id:product.variants[0].id},cart);
    await shopData('mutation($input:CreateCustomerInput!){setCustomerForOrder(input:$input){__typename}}',{input:contact},cart);
    await shopData('mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename}}',{input:address},cart);
    const {eligibleShippingMethods:[delivery]}=await shopData('{eligibleShippingMethods{id}}',{},cart);
    await shopData('mutation($ids:[ID!]!){setOrderShippingMethod(shippingMethodId:$ids){__typename}}',{ids:[delivery.id]},cart);
    const {localCheckoutQuote:quote}=await shopData('{localCheckoutQuote{ticket totalMinor}}',{},cart);
    const {confirmLocalCheckoutQuote:confirmed}=await shopData(
        'mutation($ticket:String!){confirmLocalCheckoutQuote(ticket:$ticket){status confirmedQuoteVersion}}',
        {ticket:quote.ticket},cart);
    const {localPayment:started}=await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status attemptId}}',
        {input:{action:'BEGIN',quoteVersion:confirmed.confirmedQuoteVersion}},cart);
    const {localCheckoutFixture:fixture}=await shopData(
        'mutation($id:String!){localCheckoutFixture(attemptId:$id,decision:authorize){accepted credential}}',
        {id:started.attemptId},cart);
    await shopData(
        'mutation($input:LocalPaymentInput!){localPayment(input:$input){status}}',
        {input:{action:'CONFIRM',attemptId:started.attemptId,round:1,confirmationToken:fixture.credential}},cart);
    const {rows:[attempt]}=await db.query(
        'SELECT "orderId","paymentId",state FROM local_payment_attempt WHERE id=$1',[started.attemptId]);
    return {orderId:String(attempt.orderId),attemptId:started.attemptId};
}

async function stockSnapshot() {
    const {rows:levels}=await db.query('SELECT id,"stockOnHand","stockAllocated" FROM stock_level ORDER BY id');
    const {rows:[movements]}=await db.query('SELECT count(*)::int AS count FROM stock_movement');
    return {levels,movements:movements.count};
}

async function main() {
    await db.connect();
    const order1=await createSettledOrder();
    const order2=await createSettledOrder();

    // Pause worker-side capture temporarily by inserting an uncaptured PaymentAuthorized order via direct attempt without reconcileAfter
    const authOnly=await createAuthorizedOrderWithoutCapture();
    await db.query('UPDATE local_payment_attempt SET "reconcileAfter"=NULL WHERE id=$1 AND state!=\'SETTLED\'',[authOnly.attemptId]);

    const refundA=await adminLogin('A','refund-a@example.invalid',refundPassword('A'));
    const refundB=await adminLogin('B','refund-b@example.invalid',refundPassword('B'));
    const readerA=await adminLogin('A','reader-a@example.invalid',process.env.OPERATOR_A);
    const owner=await adminLogin('A','local-owner',process.env.ADMIN_PASSWORD);

    // 1. Authorization & channel isolation checks
    const anon=await graphql('admin','A',SUMMARY_QUERY,{orderId:order1.orderId});
    assert.equal(anon.errors?.[0]?.extensions?.code,'FORBIDDEN');
    const shopAttempt=await graphql('admin','A',SUMMARY_QUERY,{orderId:order1.orderId},order1.cart.token);
    assert.equal(shopAttempt.errors?.[0]?.extensions?.code,'FORBIDDEN');
    const readerSummary=await graphql('admin','A',SUMMARY_QUERY,{orderId:order1.orderId},readerA);
    assert.equal(readerSummary.errors?.[0]?.extensions?.code,'FORBIDDEN');
    const readerMut=await graphql('admin','A',REQUEST_MUTATION,{
        input:{paymentId:order1.paymentId,clientRequestId:'reader-denied-01',amountMinor:500,reason:'Denied'},
    },readerA);
    assert.equal(readerMut.errors?.[0]?.extensions?.code,'FORBIDDEN');
    const crossChan=await graphql('admin','A',SUMMARY_QUERY,{orderId:order1.orderId},refundB);
    assert.ok(crossChan.errors?.length);
    const superWrongChannel=await graphql('admin','B',SUMMARY_QUERY,{orderId:order1.orderId},owner);
    assert.equal(superWrongChannel.data?.localOrderRefunds,null);
    const superDefaultChannel=await graphql('admin',null,SUMMARY_QUERY,{orderId:order1.orderId},owner);
    assert.equal(superDefaultChannel.data?.localOrderRefunds,null);

    // 2. Native Admin GraphQL bypass mutations blocked
    for(const [query,variables] of [
        ['mutation($id:ID!){refundOrder(input:{paymentId:$id,amount:100,reason:"bypass"}){__typename}}',{id:order1.paymentId}],
        ['mutation{settleRefund(input:{id:"1",transactionId:"bypass"}){__typename}}',{}],
        ['mutation($id:ID!){addManualPaymentToOrder(input:{orderId:$id,method:"manual"}){__typename}}',{id:order1.orderId}],
        ['mutation($id:ID!){settlePayment(id:$id){__typename}}',{id:order1.paymentId}],
        ['mutation($id:ID!){cancelPayment(id:$id){__typename}}',{id:order1.paymentId}],
        ['mutation($id:ID!){transitionPaymentToState(id:$id,state:"Settled"){__typename}}',{id:order1.paymentId}],
        ['mutation($id:ID!){modifyOrder(input:{orderId:$id,dryRun:true}){__typename}}',{id:order1.orderId}],
    ]) {
        const blocked=await graphql('admin','A',query,variables,owner);
        assert.match(blocked.errors?.[0]?.message ?? '',/Native payment writes are closed/);
    }
    console.log('PASS unauthorized callers, cross-channel operators, and native GraphQL payment/refund bypasses rejected');

    // 3. Invalid inputs & non-settled payment
    const {rows:[authPayment]}=await db.query('SELECT id FROM payment WHERE "orderId"=$1',[authOnly.orderId]);
    if(authPayment) {
        const uncaptured=await graphql('admin','A',REQUEST_MUTATION,{
            input:{paymentId:String(authPayment.id),clientRequestId:'uncaptured-01',amountMinor:500,reason:'Not settled'},
        },refundA);
        assert.equal(uncaptured.data?.requestLocalRefund.status,'NOT_AVAILABLE');
    }
    for(const input of [
        {paymentId:order1.paymentId,clientRequestId:'short',amountMinor:500,reason:'bad key'},
        {paymentId:order1.paymentId,clientRequestId:'invalid-amt-01',amountMinor:0,reason:'zero'},
        {paymentId:order1.paymentId,clientRequestId:'invalid-amt-02',amountMinor:-100,reason:'negative'},
        {paymentId:order1.paymentId,clientRequestId:'invalid-reason-01',amountMinor:500,reason:'   '},
        {paymentId:order1.paymentId,clientRequestId:'invalid-ship-01',amountMinor:400,shippingMinor:500,reason:'ship gt amt'},
    ]) {
        const bad=await graphql('admin','A',REQUEST_MUTATION,{input},refundA);
        assert.equal(bad.data?.requestLocalRefund.status,'INVALID_REQUEST');
    }

    const stockBefore=await stockSnapshot();

    // 4. First partial refund ($5.00), idempotent replay, conflict, and second distinct $5.00 partial refund
    const key1='m1-13-req-00000001';
    const r1=await graphql('admin','A',REQUEST_MUTATION,{
        input:{paymentId:order1.paymentId,clientRequestId:key1,amountMinor:500,reason:'Partial 1'},
    },refundA);
    assert.equal(r1.data.requestLocalRefund.status,'CREATED');
    assert.deepEqual([
        r1.data.requestLocalRefund.request.nativeState,
        r1.data.requestLocalRefund.request.state,
        r1.data.requestLocalRefund.payment.pendingMinor,
        r1.data.requestLocalRefund.payment.refundableMinor,
    ],['Pending','PENDING',500,3556]);

    const replay=await graphql('admin','A',REQUEST_MUTATION,{
        input:{paymentId:order1.paymentId,clientRequestId:key1,amountMinor:500,reason:'Partial 1'},
    },refundA);
    assert.equal(replay.data.requestLocalRefund.status,'EXISTING');
    assert.equal(replay.data.requestLocalRefund.request.id,r1.data.requestLocalRefund.request.id);
    assert.equal(replay.data.requestLocalRefund.request.operationKey,r1.data.requestLocalRefund.request.operationKey);
    assert.equal(replay.data.requestLocalRefund.request.refundId,r1.data.requestLocalRefund.request.refundId);

    const conflict=await graphql('admin','A',REQUEST_MUTATION,{
        input:{paymentId:order1.paymentId,clientRequestId:key1,amountMinor:600,reason:'Partial 1'},
    },refundA);
    assert.equal(conflict.data.requestLocalRefund.status,'CONFLICT');

    const key2='m1-13-req-00000002';
    const r2=await graphql('admin','A',REQUEST_MUTATION,{
        input:{paymentId:order1.paymentId,clientRequestId:key2,amountMinor:500,reason:'Partial 2'},
    },refundA);
    assert.equal(r2.data.requestLocalRefund.status,'CREATED');
    assert.notEqual(r2.data.requestLocalRefund.request.id,r1.data.requestLocalRefund.request.id);
    assert.notEqual(r2.data.requestLocalRefund.request.operationKey,r1.data.requestLocalRefund.request.operationKey);
    assert.notEqual(r2.data.requestLocalRefund.request.refundId,r1.data.requestLocalRefund.request.refundId);
    assert.deepEqual([
        r2.data.requestLocalRefund.payment.pendingMinor,
        r2.data.requestLocalRefund.payment.refundableMinor,
    ],[1000,3056]);

    const over=await graphql('admin','A',REQUEST_MUTATION,{
        input:{paymentId:order1.paymentId,clientRequestId:'m1-13-over-00001',amountMinor:3057,reason:'Over'},
    },refundA);
    assert.equal(over.data.requestLocalRefund.status,'EXCEEDS_REFUNDABLE');
    console.log('PASS single-counted Pending reservation, idempotency, conflict, distinct equal-amount refunds, and over-refund rejection');

    // 5. PostgreSQL concurrency: 8 simultaneous $20.00 requests (only 1 can succeed out of $30.56 remaining)
    const burst=await Promise.all(Array.from({length:8},(_,index)=>graphql('admin','A',REQUEST_MUTATION,{
        input:{
            paymentId:order1.paymentId,
            clientRequestId:`m1-13-burst-${index}-${randomUUID().slice(0,8)}`,
            amountMinor:2000,
            reason:'Concurrent burst '+index,
        },
    },refundA)));
    const createdBurst=burst.filter(res=>res.data?.requestLocalRefund.status==='CREATED');
    const exceededBurst=burst.filter(res=>res.data?.requestLocalRefund.status==='EXCEEDS_REFUNDABLE');
    assert.equal(createdBurst.length,1);
    assert.equal(exceededBurst.length,7);

    // 6. PostgreSQL concurrency: 6 simultaneous identical retries for the remaining $10.56
    const retryKey='m1-13-retry-remainder-01';
    const retries=await Promise.all(Array.from({length:6},()=>graphql('admin','A',REQUEST_MUTATION,{
        input:{
            paymentId:order1.paymentId,
            clientRequestId:retryKey,
            amountMinor:1056,
            reason:'Remaining balance',
        },
    },refundA)));
    const createdRetry=retries.filter(res=>res.data?.requestLocalRefund.status==='CREATED');
    const existingRetry=retries.filter(res=>res.data?.requestLocalRefund.status==='EXISTING');
    assert.equal(createdRetry.length,1);
    assert.equal(existingRetry.length,5);
    const sharedId=createdRetry[0].data.requestLocalRefund.request.id;
    assert.ok(retries.every(res=>res.data.requestLocalRefund.request.id===sharedId));

    const extraCent=await graphql('admin','A',REQUEST_MUTATION,{
        input:{paymentId:order1.paymentId,clientRequestId:'m1-13-extra-0001',amountMinor:1,reason:'Extra cent'},
    },refundA);
    assert.equal(extraCent.data.requestLocalRefund.status,'EXCEEDS_REFUNDABLE');

    const summary1=(await graphql('admin','A',SUMMARY_QUERY,{orderId:order1.orderId},refundA)).data.localOrderRefunds;
    assert.equal(summary1.payments.length,1);
    assert.deepEqual([
        summary1.payments[0].capturedMinor,
        summary1.payments[0].settledMinor,
        summary1.payments[0].pendingMinor,
        summary1.payments[0].refundableMinor,
        summary1.payments[0].requests.length,
    ],[4056,0,4056,0,4]);

    const {rows:[dbCounts]}=await db.query(`
        SELECT
            (SELECT count(*)::int FROM refund WHERE "paymentId"=$1 AND state='Pending') AS native_pending,
            (SELECT count(*)::int FROM local_refund_request WHERE "paymentId"=$1 AND state='PENDING') AS req_pending
    `,[order1.paymentId]);
    assert.deepEqual(dbCounts,{native_pending:4,req_pending:4});
    console.log('PASS PostgreSQL payment row lock enforces concurrency capacity and single-request idempotency');

    // 7. Order 2 full refund with line + shipping binding
    const summary2Before=(await graphql('admin','A',SUMMARY_QUERY,{orderId:order2.orderId},refundA)).data.localOrderRefunds;
    assert.equal(summary2Before.lines.length,1);
    assert.equal(summary2Before.lines[0].remainingQuantity,1);
    const full=await graphql('admin','A',REQUEST_MUTATION,{
        input:{
            paymentId:order2.paymentId,
            clientRequestId:'m1-13-full-order2-01',
            amountMinor:4056,
            shippingMinor:600,
            lines:[{orderLineId:summary2Before.lines[0].orderLineId,quantity:1}],
            reason:'Full order refund request',
        },
    },refundA);
    assert.equal(full.data.requestLocalRefund.status,'CREATED');
    assert.deepEqual([
        full.data.requestLocalRefund.payment.pendingMinor,
        full.data.requestLocalRefund.payment.refundableMinor,
    ],[4056,0]);
    const {rows:[refundLineCount]}=await db.query(
        'SELECT count(*)::int AS count FROM order_line_reference WHERE "refundId"=$1 AND discriminator=\'RefundLine\'',
        [full.data.requestLocalRefund.request.refundId]);
    assert.equal(refundLineCount.count,1);
    const summary2After=(await graphql('admin','A',SUMMARY_QUERY,{orderId:order2.orderId},refundA)).data.localOrderRefunds;
    assert.equal(summary2After.lines[0].remainingQuantity,0);

    // 8. Stock unchanged (refund requests do NOT restock or cancel orders)
    assert.deepEqual(await stockSnapshot(),stockBefore);
    console.log('PASS full line+shipping refund request leaves stock levels and stock movements untouched');

    // 9. Direct Vendure domain-service bypass checks (OrderService.refundOrder, settleRefund, transitionRefundToState)
    const order3=await createSettledOrder();
    const headlessConfig={
        ...config,
        apiOptions:{...config.apiOptions,hostname:'127.0.0.1',port:0},
        schedulerOptions:{tasks:[],runTasksInWorkerOnly:true},
        plugins:config.plugins.filter(plugin=>!['DashboardPlugin','DefaultSchedulerPlugin','DefaultJobQueuePlugin','DefaultSearchPlugin'].includes(plugin.name)),
    };
    const app=await bootstrap(headlessConfig);
    try {
        const orders=app.get(OrderService);
        const {RequestContextService,User}=require('@vendure/core');
        const ownerUser=await app.get(RequestContextService).create({
            apiType:'admin',
            channelOrToken:process.env.CHANNEL_A,
            user:await db.query('SELECT id FROM "user" WHERE identifier=\'local-owner\'').then(async r=>{
                const {TransactionalConnection}=require('@vendure/core');
                return app.get(TransactionalConnection).rawConnection.getRepository(User).findOneByOrFail({id:r.rows[0].id});
            }),
        });
        await assert.rejects(
            ()=>orders.refundOrder(ownerUser,{paymentId:order3.paymentId,amount:100,reason:'direct bypass',lines:[],shipping:0,adjustment:0}),
            /Refunds require their controlled operation/,
        );
        const pendingRefundId=r1.data.requestLocalRefund.request.refundId;
        await assert.rejects(
            ()=>orders.settleRefund(ownerUser,{id:pendingRefundId,transactionId:'direct-bypass'}),
            /controlled refund operation/,
        );
        await assert.rejects(
            ()=>orders.transitionRefundToState(ownerUser,pendingRefundId,'Settled','direct-bypass'),
            /controlled refund operation/,
        );
        console.log('PASS direct OrderService refund/settle/transition bypasses are blocked by handler and RefundProcess');
    } finally {
        await app.close();
    }
}

main().catch(error=>{
    console.error(error);
    process.exitCode=1;
}).finally(()=>db.end().catch(()=>{}));
