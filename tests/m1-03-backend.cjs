const assert=require('node:assert/strict');
const {Client}=require('pg');
const {createDecipheriv,createHmac}=require('node:crypto');
const database={host:process.env.DB_HOST,port:Number(process.env.DB_PORT),user:'commerce',
    database:process.env.DB_NAME,password:process.env.DB_PASSWORD};
const db=new Client(database);

async function query(channel,session,query,variables={}) {
    const headers={'content-type':'application/json','vendure-token':process.env['CHANNEL_'+channel]};
    if(session.token) headers.authorization='Bearer '+session.token;
    const r=await fetch('http://127.0.0.1:4320/shop-api',{
        method:'POST',headers,body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(6000),
    });
    if(r.headers.has('vendure-auth-token')) session.token=r.headers.get('vendure-auth-token');
    return r.json();
}
const enrolled='registered-shopper@example.invalid';
async function snapshotRegistered() {
    const {rows}=await db.query(`select c.id,c."firstName",c."lastName",c."userId",u.verified,
        (select json_agg(a order by a.id) from address a where a."customerId"=c.id) as addresses
        from customer c join "user" u on u.id=c."userId" where c."emailAddress"=$1`,[enrolled]);
    assert.equal(rows.length,1);assert.equal(rows[0].verified,true);assert.equal(rows[0].addresses.length,1);
    return rows[0];
}
async function customerFor(id) {
    const {rows}=await db.query(`select o."customFieldsGuestcontact" as email_box,o."customFieldsGuestcontactdigest" as email_digest,
        c.id,c."userId",c."emailAddress" from "order" o join customer c on c.id=o."customerId" where o.id=$1`,[id]);
    assert.equal(rows.length,1);return rows[0];
}
async function main() {
    await db.connect();
    const saved=await snapshotRegistered();
    const users=(await db.query('select count(*) from "user"')).rows[0].count;
    const candidate=(await query('A',{},'{product(slug:"field-tee"){variants{id}}}')).data.product.variants[0].id;
    const add='mutation($id:ID!){addItemToOrder(productVariantId:$id,quantity:1){__typename ... on Order{id lines{id}}}}';
    const contact='mutation($email:String!){setCustomerForOrder(input:{firstName:"Cart",lastName:"Guest",emailAddress:$email}){__typename ... on Order{id}}}';
    const a={}, another={};
    const orders=[];
    for(const [session,email] of [[a,enrolled],[another,'new-shopper@example.invalid']]) {
        const first=(await query('A',session,add,{id:candidate})).data.addItemToOrder;
        assert.equal(first.__typename,'Order');
        const attach=async()=> {
            const result=await query('A',session,contact,{email});
            assert.ok(!result.errors,result.errors?.[0]?.message??'Native contact operation failed');
            assert.deepEqual(result.data.setCustomerForOrder,{__typename:'Order',id:first.id});
        };
        await attach();
        const stored=await customerFor(first.id);
        assert.equal(stored.userId,null);
        assert.match(stored.emailAddress,/^[a-f0-9]{64}@orders\.example\.invalid$/);
        assert.match(stored.email_box,/^v1\./);
        assert.ok(!stored.email_box.includes(email));
        const [,iv,tag,encrypted]=stored.email_box.split('.');
        const key=createHmac('sha256',Buffer.from(process.env.GUEST_CONTACT_KEY,'hex'))
            .update(JSON.stringify(['contact-encryption','v1'])).digest();
        const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(iv,'base64url'));
        decipher.setAAD(Buffer.from(JSON.stringify(['local','fixture-a',first.id])));
        decipher.setAuthTag(Buffer.from(tag,'base64url'));
        assert.equal(Buffer.concat([decipher.update(Buffer.from(encrypted,'base64url')),decipher.final()]).toString(),email);
        assert.match(stored.email_digest,/^[a-f0-9]{64}$/);
        await Promise.all([attach(),attach()]);
        assert.deepEqual(await customerFor(first.id),stored);
        orders.push({first,stored});
    }
    assert.notEqual(orders[0].stored.id,orders[1].stored.id);
    assert.deepEqual(await snapshotRegistered(),saved);
    assert.equal((await db.query('select count(*) from "user"')).rows[0].count,users);
    console.log('PASS registered and new email bind distinct no-User guests; encrypted at rest; concurrent same-order retry preserves the guest and ciphertext');
    console.log('PASS existing account name, verified User and full address record unchanged; User count unchanged');

    const adjust='mutation($line:ID!){adjustOrderLine(orderLineId:$line,quantity:2){__typename ... on Order{id totalQuantity}}}';
    const line=orders[0].first.lines[0].id;
    const adjusted=(await query('A',a,adjust,{line})).data.adjustOrderLine;
    assert.equal(adjusted.totalQuantity,2);
    const foreign=await query('A',another,adjust,{line});
    assert.notEqual(foreign.data?.adjustOrderLine?.__typename,'Order');
    const address='mutation($input:CreateAddressInput!){setOrderShippingAddress(input:$input){__typename ... on Order{id}}}';
    const input={fullName:'Guest Fixture',streetLine1:'1 Fixture Way',city:'Testville',province:'CA',postalCode:'90001',countryCode:'US'};
    assert.equal((await query('A',a,address,{input})).data.setOrderShippingAddress.__typename,'Order');
    const methods=(await query('A',a,'{eligibleShippingMethods{id name}}')).data.eligibleShippingMethods;
    assert.equal(methods.length,1);assert.equal(methods[0].name,'Standard test delivery');
    assert.equal((await query('A',a,'mutation($id:[ID!]!){setOrderShippingMethod(shippingMethodId:$id){__typename}}',
        {id:[methods[0].id]})).data.setOrderShippingMethod.__typename,'Order');
    const cart=(await query('A',a,'{activeOrder{id customerCode:code shippingLines{shippingMethod{id}}} guestContactSaved}')).data;
    assert.equal(cart.activeOrder.id,orders[0].first.id);assert.equal(cart.guestContactSaved,true);
    assert.equal(cart.activeOrder.shippingLines[0].shippingMethod.id,methods[0].id);
    const noRoute=await query('A',a,address,{input:{...input,postalCode:'invalid'}});
    assert.equal(noRoute.data.setOrderShippingAddress.__typename,'Order');
    assert.deepEqual((await query('A',a,'{eligibleShippingMethods{id}}')).data.eligibleShippingMethods,[]);
    console.log('PASS native quantity, addresses and fixture route persist; invalid postcode has no eligible route');
    assert.equal((await query('B',a,'{activeOrder{id} guestContactSaved}')).data.activeOrder,null);
    assert.ok((await query('B',a,add,{id:candidate})).errors);
    assert.ok((await query('A',a,'{activeOrder{privateCustomer:customer{emailAddress}}}')).errors);
    assert.ok((await query('A',a,'mutation{transitionOrderToState(state:"ArrangingPayment"){__typename}}')).errors);
    assert.ok((await query('A',a,'mutation{addPaymentToOrder(input:{method:"test",metadata:{}}){__typename}}')).errors);
    assert.ok((await query('A',a,'mutation{login(username:"demo",password:"demo"){__typename}}')).errors);
    assert.equal((await query('A',another,'query($code:String!){orderByCode(code:$code){code}}',
        {code:cart.activeOrder.customerCode})).data.orderByCode,null);
    console.log('PASS other session/channel, nested customer, login, order transition and payment paths cannot bypass the cart boundary');
}
main().catch(e=>{console.error(e.stack);process.exitCode=1}).finally(()=>db.end());
