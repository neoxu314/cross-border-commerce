const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {gzipSync}=require('node:zlib');
const {Client}=require('pg');
const Stripe=require('stripe');

const db=new Client({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),database:process.env.DB_NAME,
    user:'commerce',password:process.env.DB_PASSWORD});
const url='http://127.0.0.1:4320/payments/stripe';
const secret=process.env.LOCAL_WEBHOOK_SECRET;
const marker=process.env.WEBHOOK_TEST_MARKER;
const fixtureAccount='local-sandbox-fixture';
const intent='mock_pi_6f6e2d37-a5e9-4e80-bb19-dc1ca08cb431';

function fixture(id,overrides={}) {
    return {object:'event',id,type:'payment_intent.succeeded',api_version:Stripe.API_VERSION,livemode:false,
        data:{object:{object:'payment_intent',id:intent,livemode:false,description:'模拟结账',
            client_secret:marker,metadata:{privateFixture:marker}}},...overrides};
}

function sign(payload,options={}) {
    return Stripe.webhooks.generateTestHeaderString({payload,secret,...options});
}

async function deliver(payload,signature,headers={}) {
    const response=await fetch(url,{method:'POST',body:payload,signal:AbortSignal.timeout(10000),
        headers:{'content-type':'application/json',...(signature?{'stripe-signature':signature}:{}),...headers}});
    const content=await response.text();
    assert.equal(content.includes(secret)||content.includes(marker),false);
    if(response.status===200) assert.deepEqual(JSON.parse(content),{received:true});
    return response.status;
}

function send(id,overrides) {
    const body=JSON.stringify(fixture(id,overrides));
    return deliver(body,sign(body));
}

async function receipts() {
    return (await db.query(`SELECT "environment","account","eventId","eventType","state","reason","intentId","refundId"
        FROM stripe_webhook_receipt ORDER BY "eventId"`)).rows;
}

async function nativeState() {
    return (await db.query(`SELECT
        (SELECT jsonb_agg(jsonb_build_array(id,state) ORDER BY id) FROM "order") AS orders,
        (SELECT count(*) FROM payment) AS payments,(SELECT count(*) FROM refund) AS refunds,
        (SELECT count(*) FROM inventory_hold) AS holds,(SELECT count(*) FROM stock_movement) AS movements`)).rows;
}

async function firstDelivery() {
    const native=await nativeState();
    const event=fixture('evt_raw');
    const body=JSON.stringify(event,null,2)+'\n';
    const signature=sign(body);
    assert.equal(await deliver(body),400);
    assert.equal(await deliver(body,sign(body,{secret:randomBytes(32).toString('hex')})),400);
    assert.equal(await deliver(JSON.stringify(event),signature),400);
    assert.equal(await deliver(Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(body)]),signature),400);
    assert.equal(await deliver(body,sign(body,{timestamp:Math.floor(Date.now()/1000)-600})),400);
    assert.equal(await deliver('{',sign('{')),400);
    assert.equal(await deliver(Buffer.from([0xc0,0xaf]),signature),400);
    assert.equal(await deliver(gzipSync(body),signature,{'content-encoding':'gzip'}),415);
    assert.equal(await deliver(' '.repeat(300*1024),signature),413);
    assert.equal((await receipts()).length,0);
    assert.equal(await deliver(body,signature),200);
    assert.equal((await receipts()).length,1);
    console.log('PASS raw UTF-8 bytes accepted; missing, wrong, stale and changed signatures or invalid bodies leave no receipt');

    const replies=await Promise.all(Array.from({length:12},()=>send('evt_duplicate')));
    assert.ok(replies.every(status=>status===200));
    const duplicate=(await receipts()).filter(row=>row.eventId==='evt_duplicate');
    assert.equal(duplicate.length,1);
    assert.equal(duplicate[0].intentId,intent);
    assert.equal(await send('evt_duplicate',{livemode:true}),200);
    assert.deepEqual((await receipts()).filter(row=>row.eventId==='evt_duplicate'),duplicate);
    console.log('PASS 12 concurrent deliveries get 200, with one row and an unchanged first receipt on replay');

    const unrelated={type:'customer.updated',data:{object:{object:'customer',email:marker}}};
    const refund={type:'refund.updated',data:{object:{object:'refund',id:'re_localfixture',payment_intent:intent,
        metadata:{privateFixture:marker}}}};
    assert.equal(await send('evt_live',{livemode:true}),200);
    assert.equal(await send('evt_objectmode',{data:{object:{object:'payment_intent',id:intent,livemode:true}}}),200);
    assert.equal(await send('evt_account',{account:'acct_other'}),200);
    assert.equal(await send('evt_context',{context:'acct_other'}),200);
    assert.equal(await send('evt_version',{api_version:'2024-06-20'}),200);
    assert.equal(await send('evt_shape',{data:{object:{object:'customer',id:intent}}}),200);
    assert.equal(await send('evt_ignored',unrelated),200);
    assert.equal(await send('evt_refund',{...refund,account:fixtureAccount}),200);

    const entries=await receipts();
    assert.equal(entries.length,10);
    assert.ok(entries.every(row=>row.environment==='local' && row.account===fixtureAccount));
    const projection=id=>{
        const {state,reason,intentId,refundId}=entries.find(row=>row.eventId===id);
        return [state,reason,intentId,refundId];
    };
    for(const [id,reason] of [
        ['evt_live','MODE_MISMATCH'],['evt_objectmode','MODE_MISMATCH'],['evt_account','ACCOUNT_MISMATCH'],
        ['evt_context','ACCOUNT_MISMATCH'],['evt_version','API_VERSION_MISMATCH'],['evt_shape','OBJECT_MISMATCH'],
    ]) assert.deepEqual(projection(id),['QUARANTINED',reason,null,null]);
    assert.deepEqual(projection('evt_ignored'),['IGNORED',null,null,null]);
    assert.deepEqual(projection('evt_refund'),['PENDING',null,intent,'re_localfixture']);
    const saved=(await db.query('SELECT row_to_json(receipt)::text AS json FROM stripe_webhook_receipt receipt')).rows;
    assert.equal(saved.some(row=>row.json.includes(marker)||row.json.includes(secret)),false);
    console.log('PASS mode, account, API version and object mismatches quarantined; refunds keep only minimal matching IDs');

    await db.query(`
        CREATE FUNCTION fail_webhook_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic inbox failure'; END $$;
        CREATE CONSTRAINT TRIGGER fail_webhook_fixture AFTER INSERT ON stripe_webhook_receipt
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW."eventId" = 'evt_retry') EXECUTE FUNCTION fail_webhook_fixture();
    `);
    try {
        assert.equal(await send('evt_retry'),503);
        assert.equal((await receipts()).some(row=>row.eventId==='evt_retry'),false);
    } finally {
        await db.query('DROP TRIGGER fail_webhook_fixture ON stripe_webhook_receipt; DROP FUNCTION fail_webhook_fixture()');
    }
    assert.equal(await send('evt_retry'),200);
    assert.equal((await receipts()).filter(row=>row.eventId==='evt_retry').length,1);
    assert.deepEqual(await nativeState(),native);
    console.log('PASS PostgreSQL insert failure returns 503 and writes nothing; redelivery returns 200 without order, stock or payment changes');
}

async function afterRestart() {
    const before=await receipts();
    assert.equal(before.length,11);
    assert.equal(before.filter(row=>row.state==='PENDING').length,4);
    assert.equal(await send('evt_retry'),200);
    assert.deepEqual(await receipts(),before);
    console.log('PASS API restart preserves all 11 receipts, and replay adds no rows');
}

async function main() {
    assert.match(secret,/^[a-f0-9]{64}$/);
    assert.match(marker,/^[a-f0-9]{64}$/);
    await db.connect();
    try {
        if(process.env.WEBHOOK_TEST_STAGE==='deliver') await firstDelivery();
        else if(process.env.WEBHOOK_TEST_STAGE==='recover') await afterRestart();
        else throw Error('Unknown webhook test stage');
    } finally {
        await db.end();
    }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
