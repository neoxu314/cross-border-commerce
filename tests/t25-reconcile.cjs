// Run on stdin inside the isolated Commerce container. Print redacted facts only.
const assert=require('node:assert/strict');
const {createHmac}=require('node:crypto');
const {Client}=require('pg');
const Stripe=require('stripe');
const {sandboxEnabled,mockEnabled}=require('./dist/commerce/plugins/local-payment/payment-runtime');
const [action,...ids]=process.argv.slice(2);
assert(['deny','verify'].includes(action));
assert.equal(ids.length,action==='deny'?1:3);
assert(ids.every(id=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) && new Set(ids).size===ids.length);
assert(sandboxEnabled()||mockEnabled());

async function admin(site,token,query,variables) {
    const response=await fetch('http://127.0.0.1:4320/admin-api',{
        method:'POST',headers:{'content-type':'application/json','vendure-token':process.env['CHANNEL_'+site],
            ...(token?{authorization:'Bearer '+token}:{})},
        body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(8000),
    });
    return {body:await response.json(),token:response.headers.get('vendure-auth-token')};
}
function login(site) {
    const password=createHmac('sha256',process.env['OPERATOR_'+site]).update('local-refund-operator-'+site).digest('hex');
    return admin(site,null,'mutation($u:String!,$p:String!){login(username:$u,password:$p){... on CurrentUser{channels{code}}}}',
        {u:'refund-'+site.toLowerCase()+'@example.invalid',p:password});
}

async function run() {
    const db=new Client({host:'db',user:'commerce',database:process.env.DB_NAME,password:process.env.DB_PASSWORD});
    await db.connect();
    try {
        await db.query('BEGIN READ ONLY');
        if(action==='deny') {
            const {rows:[row]}=await db.query('SELECT "paymentId","orderId" FROM local_payment_attempt WHERE id=$1 AND channel=$2',[ids[0],'fixture-b']);
            assert(row?.paymentId);
            const {token,body}=await login('A');
            assert.equal(body.data.login.channels[0].code,'fixture-a');
            const result=await admin('A',token,'mutation($id:ID!){requestLocalRefund(input:{paymentId:$id,clientRequestId:"t25-negative-refund",amountMinor:2544,reason:"AT37 channel isolation"}){status}}',{id:row.paymentId});
            assert.equal(result.body.data?.requestLocalRefund?.status,'NOT_AVAILABLE');
            const summary=await admin('A',token,'query($id:ID!){localOrderRefunds(orderId:$id){enabled}}',{id:row.orderId});
            assert.equal(summary.body.data?.localOrderRefunds,null);
            console.log('PASS A refund operator cannot look up or refund the settled B order');
            return;
        }
        const stripe=sandboxEnabled()?new Stripe(process.env.STRIPE_SECRET_KEY,{timeout:15000,maxNetworkRetries:0,telemetry:false}):null;
        if(stripe) assert.equal((await stripe.accounts.retrieve(null)).id,process.env.STRIPE_ACCOUNT_ID);
        for(const [i,id] of ids.entries()) {
            const isB=i===1;
            const channel=isB?'fixture-b':'fixture-a';
            const cents=isB?2544:4056;
            const {rows:[row]}=await db.query(`
                SELECT a.*, p.state AS "paymentState",p.amount AS paid,p."transactionId",o."currencyCode",o.code,
                o."subTotalWithTax"+o."shippingWithTax" AS total,s.basis->'lines'->0->>'sku' AS sku,
                s.basis->>'channel' AS "quoteChannel", ch.code AS "orderChannel"
                FROM local_payment_attempt a JOIN payment p ON p.id=a."paymentId" AND p."orderId"=a."orderId"
                JOIN "order" o ON o.id=a."orderId" JOIN inventory_hold h ON h."quoteVersion"=a."quoteVersion"
                JOIN order_price_snapshot s ON s."quoteVersion"=h."quoteVersion"
                JOIN order_channels_channel oc ON oc."orderId"=o.id JOIN channel ch ON ch.id=oc."channelId"
                WHERE a.id=$1 AND ch.code=$2`,[id,channel]);
            assert(row&&row.state==='SETTLED'&&row.paymentState==='Settled'&&row.channel===channel&&row.quoteChannel===channel);
            assert.equal(row.sku,isB?'FIX-DESK':'FIX-TEE');
            assert.deepEqual([row.amountMinor,row.paid,row.total,row.currency,row.currencyCode],[cents,cents,cents,'USD','USD']);
            const {rows:refunds}=await db.query(`SELECT f.*,r.total,r."transactionId",r.state AS "nativeState" FROM local_refund_request f
                JOIN refund r ON r.id=f."refundId" AND r."paymentId"=f."paymentId" WHERE f."attemptId"=$1`,[id]);
            assert.equal(refunds.length,isB?1:0);
            if(isB) {
                const [refund]=refunds;
                assert.deepEqual([refund.channel,refund.amountMinor,refund.total,refund.state,refund.nativeState],
                    [channel,2544,2544,'SETTLED','Settled']);
                assert.equal(refund.providerRefundId,refund.transactionId);
            }
            if(stripe) {
                const intent=await stripe.paymentIntents.retrieve(row.intentId);
                assert(intent.livemode===false&&intent.status==='succeeded');
                assert.deepEqual([intent.amount_received,intent.currency,intent.metadata.localPaymentAttemptId,intent.metadata.channel],
                    [cents,'usd',id,channel]);
                assert.equal(intent.id,row.transactionId);
                const remoteRefunds=await stripe.refunds.list({payment_intent:intent.id,limit:10});
                assert.equal(remoteRefunds.data.length,isB?1:0);
                if(isB) assert.deepEqual([remoteRefunds.data[0].id,remoteRefunds.data[0].amount,remoteRefunds.data[0].currency,remoteRefunds.data[0].status],
                    [refunds[0].providerRefundId,2544,'usd','succeeded']);
                const required=isB?['payment_intent.succeeded','refund.created']:['payment_intent.succeeded'];
                for(const event of required) {
                    const {rowCount}=await db.query(`SELECT 1 FROM stripe_webhook_receipt
                        WHERE "intentId"=$1 AND "eventType"=$2 AND state='PROCESSED' LIMIT 1`,[row.intentId,event]);
                    assert.equal(rowCount,1);
                }
            }
            console.log('PASS '+channel+' order …'+row.code.slice(-6)+' · '+cents+' cents · PI …'+row.intentId.slice(-6)+
                (isB?' · B refund …'+refunds[0].providerRefundId.slice(-6):''));
        }
        const {rows:[counts]}=await db.query(`SELECT count(*)::int AS paid,count(DISTINCT "sessionId")::int AS sessions
            FROM local_payment_attempt WHERE state='SETTLED'`);
        assert(counts.paid===3&&counts.sessions>=2);
        const {rows:[stock]}=await db.query(`SELECT count(*)::int AS held FROM inventory_hold h
            JOIN local_payment_attempt a ON a."quoteVersion"=h."quoteVersion"
            JOIN stock_movement alloc ON alloc.id=h."allocationId"
            JOIN stock_location location ON location.id=alloc."stockLocationId"
            WHERE a.state='SETTLED' AND ((a.channel='fixture-a' AND location.name='Fixture stock A') OR
                  (a.channel='fixture-b' AND location.name='Fixture stock B'))`);
        assert.equal(stock.held,3);
        console.log('PASS '+(stripe?'Stripe Sandbox':'local Mock')+' · 3 USD orders, isolated stock and one B refund');
    } finally { await db.end(); }
}
run().catch(error=>{console.error('T-25 read-only checks failed · '+(error.code??error.name));process.exitCode=1;});
