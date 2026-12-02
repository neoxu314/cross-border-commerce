import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {chromium} from 'playwright-core';

const {ORDER_TEST_PROJECT:project,ORDER_TEST_SHOP_PORT:shopPort,ORDER_TEST_ADMIN_PORT:adminPort}=process.env;
assert.match(project??'',/^commerce-order-result-[a-f0-9]{10}$/);
assert.match(shopPort??'',/^\d+$/);
assert.match(adminPort??'',/^\d+$/);
const shop='http://atelier.localhost:'+shopPort;
const otherShop='http://desk.localhost:'+shopPort;
const admin='http://127.0.0.1:'+adminPort;
const config=parseEnv(readFileSync('.env','utf8'));
const compose=(args)=>execFileSync('./scripts/docker',['compose','-p',project,...args],{encoding:'utf8',timeout:90000}).trim();
const rows=(sql)=>compose(['exec','-T','db','psql','-U','commerce','-d','commerce_p1_mock','-Atc',sql]);
const counts=()=>rows(`SELECT
    (SELECT count(*) FROM local_payment_operation WHERE kind='CONFIRM'),
    (SELECT count(*) FROM local_payment_operation WHERE kind='CAPTURE'),
    (SELECT count(*) FROM payment WHERE state='Settled')`);
const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
const buyerPosts=[];
const outward=[];
async function context() {
    const context=await browser.newContext({viewport:{width:1280,height:900}});
    await context.route('**/*',route=>{
        const url=new URL(route.request().url());
        if([shop,otherShop,admin].includes(url.origin)) return route.continue();
        outward.push(url.hostname);
        return route.abort();
    });
    return context;
}

async function login(page, site) {
    await page.goto(admin+'/dashboard/orders');
    await page.getByPlaceholder('Email',{exact:true}).fill('reader-'+site.toLowerCase()+'@example.invalid');
    await page.getByPlaceholder('Password',{exact:true}).fill(config['OPERATOR_'+site]);
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.waitForURL(url=>!url.pathname.includes('/login'));
    await page.goto(admin+'/dashboard/orders');
    await page.getByRole('heading',{name:'Orders',exact:true}).waitFor();
}

async function adminGraphql(channel, token, query, variables) {
    const res=await fetch(admin+'/admin-api',{method:'POST',headers:{'content-type':'application/json',
        ...(token?{authorization:'Bearer '+token}:{}),...(channel?{'vendure-token':config['CHANNEL_'+channel]}:{})},
        body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(8000)});
    assert.equal(res.status,200);
    return {body:await res.json(),token:res.headers.get('vendure-auth-token')};
}

try {
    compose(['stop','worker']);
    const original=await context();
    const page=await original.newPage();
    original.on('request',req=>{
        if(req.url()===shop+'/checkout/payment' && req.method()==='POST') buyerPosts.push(req.postDataJSON().action);
    });
    await page.goto(shop+'/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    await page.getByLabel('Contact email',{exact:true}).fill('order-result@example.invalid');
    await page.getByRole('button',{name:'Save contact email',exact:true}).click();
    for(const [label,value] of [['Full name','Result Fixture'],['Street address','12 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) await page.getByLabel(label,{exact:true}).fill(value);
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    await page.getByRole('link',{name:'Continue to checkout',exact:true}).click();
    await page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    await page.getByText('Quote confirmed.',{exact:true}).waitFor();
    await page.waitForLoadState('networkidle');
    await page.getByRole('checkbox',{name:/I accept the quote total/}).check();
    await page.getByRole('button',{name:'Continue to payment',exact:true}).click();
    await page.getByRole('button',{name:'Submit test payment',exact:true}).click();
    await page.waitForURL('**/checkout/result/*');
    const url=page.url();
    const path=new URL(url).pathname;
    await page.getByRole('heading',{name:'Payment processing',exact:true}).waitFor();
    assert.ok(await page.getByText('$40.56 USD',{exact:true}).isVisible());
    assert.equal(await page.getByRole('heading',{name:'Order confirmed'}).count(),0);
    assert.equal(counts(),'1|0|0');
    const pending=await page.reload();
    assert.match(pending.headers()['cache-control'], /no-store/);
    assert.equal(pending.headers()['referrer-policy'],'no-referrer');
    await page.getByRole('link',{name:'Refresh status',exact:true}).click();
    await page.getByRole('heading',{name:'Payment processing',exact:true}).waitFor();
    assert.deepEqual(buyerPosts,['begin','submit']);
    assert.equal(counts(),'1|0|0');
    await page.close();
    console.log('PASS browser shows processing while the Worker is stopped; refresh sends no payment and cannot show success');

    compose(['start','worker']);
    const reopened=await original.newPage();
    await reopened.goto(url);
    const confirmed=reopened.getByRole('heading',{name:'Order confirmed',exact:true});
    const expiry=Date.now()+40000;
    while(!await confirmed.isVisible() && Date.now()<expiry) {
        await new Promise(resolve=>setTimeout(resolve,700));
        await reopened.reload();
    }
    await confirmed.waitFor({timeout:3000});
    const detail=reopened.getByRole('region',{name:'Order details',exact:true});
    const orderCode=await detail.locator('dd').first().innerText();
    assert.match(orderCode,/^[A-Za-z0-9-]+$/);
    assert.ok(await detail.getByText('$40.56 USD',{exact:true}).isVisible());
    assert.ok(await detail.getByText('Total paid',{exact:true}).isVisible());
    assert.doesNotMatch(await reopened.locator('main').innerText(),/Fixture Way|result@example|client.?secret|mock_pi_/i);
    await reopened.setViewportSize({width:375,height:850});
    assert.ok(await reopened.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    await reopened.goto(shop+'/checkout');
    await reopened.getByRole('link',{name:'View recent order',exact:true}).click();
    await confirmed.waitFor();
    assert.equal(reopened.url(),url);
    await reopened.reload();
    await confirmed.waitFor();
    assert.deepEqual(buyerPosts,['begin','submit']);
    assert.equal(counts(),'1|1|1');
    console.log('PASS same browser reopens its confirmed USD 40.56 order; checkout recovery and mobile refresh do not charge again');

    const unrelated=await context();
    const other=await unrelated.newPage();
    await other.goto(shop+'/products');
    for(const [viewer,target] of [[other,url],[reopened,otherShop+path]]) {
        assert.equal((await viewer.goto(target)).status(),404);
        await viewer.getByRole('heading',{name:'Order status unavailable',exact:true}).waitFor();
        assert.doesNotMatch(await viewer.locator('main').innerText(),/40\.56|Order confirmed/);
        assert.equal(await viewer.getByText(orderCode,{exact:true}).count(),0);
    }
    const anonymous=await context();
    assert.equal((await anonymous.request.get(url)).status(),404);
    const missing=path.slice(0,-1)+(path.endsWith('0')?'1':'0');
    const denied=await unrelated.request.get(url);
    assert.equal(denied.status(),(await unrelated.request.get(shop+missing)).status());
    console.log('PASS independent shopper, no session, wrong store and unknown result reveal no order details');

    const readers={};
    for(const c of ['A','B']) {
        const loginQuery='mutation($u:String!,$p:String!){login(username:$u,password:$p){__typename}}';
        const result=await adminGraphql(c,'',loginQuery,{u:'reader-'+c.toLowerCase()+'@example.invalid',p:config['OPERATOR_'+c]});
        assert.equal(result.body.data?.login.__typename,'CurrentUser');
        assert.ok(result.token);
        readers[c]=result.token;
    }
    const list='{orders{items{id code state totalWithTax}}}';
    const own=(await adminGraphql('A',readers.A,list)).body.data.orders.items.find(order=>order.code===orderCode);
    assert.equal(own.state,'PaymentSettled');
    assert.equal(own.totalWithTax,4056);
    assert.ok((await adminGraphql('B',readers.B,list)).body.data.orders.items.every(order=>order.code!==orderCode));
    const orderQuery='query($id:ID!){order(id:$id){code}}';
    for(const [channel,token] of [['B',readers.B],['A',readers.B],[null,readers.B],['B',readers.A]]) {
        const result=await adminGraphql(channel,token,orderQuery,{id:own.id});
        assert.ok(!result.body.data?.order);
    }

    const rejectedWrite=await adminGraphql('A',readers.A,
        'mutation($id:ID!){addNoteToOrder(input:{id:$id,note:"Fixture note",isPublic:false}){id}}',{id:own.id});
    assert.equal(rejectedWrite.body.errors?.[0]?.extensions?.code,'FORBIDDEN');

    const staffA=await (await context()).newPage();
    await login(staffA,'A');
    const placed=staffA.getByRole('row').filter({hasText:orderCode});
    await placed.waitFor();
    assert.match(await placed.innerText(),/40\.56/);
    await staffA.goto(admin+'/dashboard/orders/'+own.id);
    await staffA.getByText(orderCode,{exact:false}).first().waitFor();
    const staffB=await (await context()).newPage();
    await login(staffB,'B');
    const filtered=staffB.waitForResponse(async response=>{
        if(!response.url().includes('/admin-api') || !response.request().postData()?.includes(orderCode)) return false;
        const {data}=await response.json();
        return data?.orders?.totalItems===0;
    });
    await staffB.getByPlaceholder('Search orders...').fill(orderCode);
    await filtered;
    assert.equal(await staffB.getByText(orderCode,{exact:false}).count(),0);
    await staffB.goto(admin+'/dashboard/orders/'+own.id);
    await staffB.getByText(/not found|access denied|unavailable|failed to load/i).first().waitFor();
    assert.equal(await staffB.getByText(orderCode,{exact:false}).count(),0);
    assert.equal(outward.length,0);
    console.log('PASS native Dashboard reader A sees its settled order and reader B cannot list or open it; Admin channel boundaries hold');
} finally {
    await browser.close();
}
