// Run over stdin inside the private API container. Output contains only assertion names.
const assert = require('node:assert/strict');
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
    const tee=b.products.items.find(p=>p.slug==='field-tee').variants[0];
    assert.equal(tee.priceWithTax,4100);
    assert.equal(b.products.items.find(p=>p.slug==='desk-rest').variants[0].priceWithTax,1800);
    assert.notEqual(a.products.items[0].variants[0].stockLevel,tee.stockLevel);
    assert.deepEqual(a.activeChannel.availableLanguageCodes,['en']);
    assert.deepEqual(b.activeChannel.availableLanguageCodes,['en','fr']);
    assert.equal(a.activeChannel.defaultCurrencyCode,'USD');
    assert.notEqual(a.activeChannel.defaultShippingZone.name,b.activeChannel.defaultShippingZone.name);
    console.log('PASS channel catalogue, shared SKU 3200/4100, B-only SKU 1800, stock, zone, language and currency defaults');
    for(const op of ['{orders{totalItems}}','mutation { logout { success } }']) assert.ok((await shop(op)).errors);
    for(const [channel,value] of [['A',3200],['B',4100]]) {
        const search=await query('shop',channel,'{search(input:{term:"FIX-TEE",groupByProduct:false}){items{sku price{... on SinglePrice{value}}}}}');
        assert.deepEqual(search.data.search.items,[{sku:'FIX-TEE',price:{value}}]);
    }
    console.log('PASS indexed search returns only the active channel price for the shared SKU');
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
        ['A','sample-east','USD',true,false],['B','sample-west','USD',false,false],
        ['A','unknown','USD',false,false],['A','sample-west','XXX',false,false],
    ]) {
        const result=await query('shop',channel,'query($m:String!,$c:String!){marketPreview(market:$m,currency:$c){quoteAllowed sandboxEligible paymentEnabled}}',{m:market,c:currency});
        assert.deepEqual(result.data.marketPreview,{quoteAllowed:allowed,sandboxEligible:eligible,paymentEnabled:false});
    }
    console.log('PASS market/currency matrix and native payment rejection on the running API');
    console.log('PASS external shopper and internal operator without grants cannot use Admin; registered login closed');
}
main().catch(e=>{console.error(e.message);process.exitCode=1});

