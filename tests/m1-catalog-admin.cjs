// Executed inside the private commerce container, with local credentials supplied by Compose.
const assert = require('node:assert/strict');
const {m1Catalog: expected} = require('./dist/commerce/fixtures/m1-catalog.js');

async function query(query, variables, token) {
    const headers = {'content-type':'application/json', 'vendure-token':process.env.CHANNEL_A};
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await fetch('http://127.0.0.1:4320/admin-api', {
        method:'POST', headers, body:JSON.stringify({query,variables}), signal:AbortSignal.timeout(5000),
    });
    const body = await res.json();
    assert.ok(res.ok && !body.errors, 'Admin fixture query failed');
    return {data:body.data, token:res.headers.get('vendure-auth-token')};
}

async function main() {
    const {token} = await query('mutation($u:String!,$p:String!){login(username:$u,password:$p){__typename}}',
        {u:'reader-a@example.invalid',p:process.env.OPERATOR_A});
    assert.ok(token, 'Channel A catalogue reader did not authenticate');
    const {data} = await query('query($sku:String!){productVariants(options:{filter:{sku:{eq:$sku}},take:2}){totalItems items{id sku name price currencyCode trackInventory product{id slug} stockLevels{id stockLocation{id name} stockOnHand stockAllocated}}}}',
        {sku:expected.sku}, token);
    assert.equal(data.productVariants.totalItems,1);
    const [item] = data.productVariants.items;
    assert.equal(item.price,3200);
    assert.equal(item.currencyCode,'USD');
    assert.equal(item.name,'Field Tee');
    assert.equal(item.product.slug,'field-tee');
    const onHand = item.stockLevels.filter(row => row.stockOnHand > 0);
    assert.equal(onHand.length,1);
    assert.deepEqual([onHand[0].stockLocation.name,onHand[0].stockOnHand,onHand[0].stockAllocated],
        ['Fixture stock A',12,0]);
    assert.deepEqual(expected.unitCost,{amountMinor:1100,currency:'USD',source:'synthetic:field-tee:procurement:v1'});
    const shop = await fetch('http://127.0.0.1:4320/shop-api', {
        method:'POST',headers:{'content-type':'application/json','vendure-token':process.env.CHANNEL_A},
        body:JSON.stringify({query:'{ __type(name:"ProductVariant") { fields { name } } }'}),signal:AbortSignal.timeout(5000),
    });
    assert.ok(shop.ok);
    const result = await shop.json();
    assert.ok(result.data.__type.fields.every(field=>!/(cost|margin)/i.test(field.name)));
    console.log(JSON.stringify(item));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
