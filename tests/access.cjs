// Run over stdin inside the private API container. Output contains only assertion names.
const assert = require('node:assert/strict');
const {createHmac} = require('node:crypto');
const endpoint='http://127.0.0.1:4320';
async function query(api,channel,query,variables={},auth) {
    const headers={'content-type':'application/json'};
    if(channel) headers['vendure-token']=process.env['CHANNEL_'+channel];
    if(auth) headers.authorization='Bearer '+auth;
    const r=await fetch(endpoint+'/'+api+'-api',{method:'POST',headers,body:JSON.stringify({query,variables})});
    const body=r.headers.get('content-type')?.includes('json') ? await r.json() : {};
    return {...body,status:r.status,token:r.headers.get('vendure-auth-token')};
}
async function main() {
    const shop=(q,v)=>query('shop','A',q,v);
    const disabled=await shop('mutation($reference:String!){localPayment(input:{action:BEGIN,quoteVersion:$reference}){status attemptId}}',
        {reference:'0'.repeat(64)});
    assert.deepEqual(disabled.data?.localPayment,{status:'DISABLED',attemptId:null});
    const webhook=await fetch(endpoint+'/payments/stripe',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(webhook.status,404);
    console.log('PASS payment and private webhook are disabled on the regular local stack');
    assert.equal((await query('shop',null,'{activeChannel{code}}')).status,403);
    const list='{products{items{slug variants{sku priceWithTax stockLevel}}} activeChannel{code defaultLanguageCode availableLanguageCodes defaultCurrencyCode availableCurrencyCodes defaultShippingZone{name}}}';
    const a=(await shop(list)).data;
    const b=(await query('shop','B',list)).data;
    assert.deepEqual(a.products.items.map(p=>p.slug),['field-tee']);
    assert.equal(a.products.items[0].variants[0].priceWithTax,3200);
    assert.deepEqual(b.products.items.map(p=>p.slug),['desk-rest']);
    assert.equal(b.products.items[0].variants[0].priceWithTax,1800);
    assert.deepEqual(a.activeChannel.availableLanguageCodes,['en']);
    assert.deepEqual(b.activeChannel.availableLanguageCodes,['en','fr']);
    assert.equal(a.activeChannel.defaultCurrencyCode,'USD');
    assert.notEqual(a.activeChannel.defaultShippingZone.name,b.activeChannel.defaultShippingZone.name);
    console.log('PASS channel catalogue, A-only SKU 3200, B-only SKU 1800, stock, zone, language and currency defaults');
    for(const op of ['{orders{totalItems}}','mutation { logout { success } }']) assert.ok((await shop(op)).errors);
    for(const [channel,sku,value] of [['A','FIX-TEE',3200],['B','FIX-DESK',1800]]) {
        const keyword='query($term:String!){search(input:{term:$term,groupByProduct:false}){items{sku price{... on SinglePrice{value}}}}}';
        const search=await query('shop',channel,keyword,{term:sku});
        assert.deepEqual(search.data.search.items,[{sku,price:{value}}]);
        const other=await query('shop',channel,keyword,{term:channel==='A'?'FIX-DESK':'FIX-TEE'});
        assert.deepEqual(other.data.search.items,[]);
    }
    console.log('PASS indexed search returns only the active channel SKU and price');
    const guest=await shop('{activeOrder{id}}');
    assert.equal(guest.data.activeOrder,null);assert.ok(guest.token);
    assert.ok((await query('admin','A','{orders{totalItems}}',{},guest.token)).errors);
    console.log('PASS native anonymous guest created with no order, Admin denied, excluded Shop mutations blocked');
    const readers={};
    for(const c of ['A','B']){
        const result=await query('admin',c,'mutation($u:String!,$p:String!){login(username:$u,password:$p){... on CurrentUser{channels{code}}}}',
            {u:'reader-'+c.toLowerCase()+'@example.invalid',p:process.env['OPERATOR_'+c]});
        assert.deepEqual(result.data.login.channels.map(x=>x.code),['fixture-'+c.toLowerCase()]);
        readers[c]=result.token;
    }
    const orders='{orders(options:{filter:{state:{eq:"Draft"}}}){items{id code totalWithTax} totalItems}}';
    assert.equal((await query('admin','A',orders,{},readers.A)).data.orders.totalItems,0);
    const rows=(await query('admin','B',orders,{},readers.B)).data.orders;
    assert.equal(rows.totalItems,1);assert.equal(rows.items[0].totalWithTax,1800);
    for(const [c,t] of [['A',readers.B],['B',readers.A],[null,readers.B]]) assert.ok((await query('admin',c,orders,{},t)).errors);
    for(const c of ['A','B']){
        const other=await query('shop',c,'query($c:String!){orderByCode(code:$c){id}}',{c:rows.items[0].code});
        assert.ok(!other.data?.orderByCode);
    }
    console.log('PASS scoped readers see only own orders, default and opposite channels denied, order code alone denied');
    assert.ok((await query('admin','A',orders)).errors);
    const signIn=await shop('mutation{login(username:"fixture@example.invalid",password:"disabled"){__typename}}');
    assert.match(signIn.errors[0].message,/Shopping actions are closed/);
    for(const identity of ['external-shopper','internal-operator']){
        assert.ok((await query('admin','A',orders,{},identity+'-ungranted')).errors);
    }
    const payment=await shop('mutation{addPaymentToOrder(input:{method:"fixture",metadata:{}}){__typename}}');
    assert.match(payment.errors[0].message,/Shopping actions are closed/);
    for(const [channel,market,currency,allowed,eligible] of [
        ['A','sample-west','USD',true,true],['A','sample-west','EUR',true,false],
        ['A','sample-east','USD',true,false],['B','sample-west','USD',false,false],['B','sample-desk-west','USD',true,true],
        ['A','unknown','USD',false,false],['A','sample-west','XXX',false,false],
    ]) {
        const result=await query('shop',channel,'query($m:String!,$c:String!){marketPreview(market:$m,currency:$c){quoteAllowed sandboxEligible paymentEnabled}}',{m:market,c:currency});
        assert.deepEqual(result.data.marketPreview,{quoteAllowed:allowed,sandboxEligible:eligible,paymentEnabled:false});
    }
    console.log('PASS market/currency matrix and native payment rejection on the running API');
    console.log('PASS external shopper and internal operator without grants cannot use Admin; registered login closed');
    const refundOperators={};
    for(const c of ['A','B']) {
        const password=createHmac('sha256',process.env['OPERATOR_'+c]).update('local-refund-operator-'+c).digest('hex');
        const result=await query('admin',c,'mutation($u:String!,$p:String!){login(username:$u,password:$p){... on CurrentUser{channels{code}}}}',
            {u:'refund-'+c.toLowerCase()+'@example.invalid',p:password});
        assert.deepEqual(result.data.login.channels.map(x=>x.code),['fixture-'+c.toLowerCase()]);
        refundOperators[c]=result.token;
    }
    const missingSummary=await query('admin','A','query{localOrderRefunds(orderId:"999999"){enabled}}',{},refundOperators.A);
    assert.equal(missingSummary.data?.localOrderRefunds,null);
    const disabledRefund=await query('admin','A',
        'mutation{requestLocalRefund(input:{paymentId:"1",clientRequestId:"access-test-01",amountMinor:100,reason:"test"}){status}}',
        {},refundOperators.A);
    assert.equal(disabledRefund.data?.requestLocalRefund.status,'DISABLED');
    const readerDeniedQuery=await query('admin','A','query{localOrderRefunds(orderId:"1"){enabled}}',{},readers.A);
    assert.equal(readerDeniedQuery.errors?.[0]?.extensions?.code,'FORBIDDEN');
    const readerDeniedMutation=await query('admin','A',
        'mutation{requestLocalRefund(input:{paymentId:"1",clientRequestId:"access-test-02",amountMinor:100,reason:"test"}){status}}',
        {},readers.A);
    assert.equal(readerDeniedMutation.errors?.[0]?.extensions?.code,'FORBIDDEN');
    const crossChannel=await query('admin','A','query{localOrderRefunds(orderId:"1"){enabled}}',{},refundOperators.B);
    assert.ok(crossChannel.errors?.length);
    for(const op of [
        'mutation{transitionPaymentToState(id:"1",state:"Settled"){__typename}}',
        'mutation{modifyOrder(input:{orderId:"1",dryRun:true}){__typename}}',
    ]) {
        const blocked=await query('admin','A',op,{},refundOperators.A);
        assert.match(blocked.errors?.[0]?.message ?? '',/Native payment writes are closed/);
    }
    console.log('PASS controlled refund operators, reader FORBIDDEN boundary, and blocked native Admin mutations hold');
}
main().catch(e=>{console.error(e.message);process.exitCode=1});

