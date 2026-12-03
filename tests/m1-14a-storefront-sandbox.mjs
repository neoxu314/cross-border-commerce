import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright-core';

const {SANDBOX_TEST_PROJECT:project,SANDBOX_SHOP_PORT:shopPort,SANDBOX_STUB_PORT:stubPort}=process.env;
assert.match(project??'',/^commerce-stripe-sdk-[a-f0-9]{10}$/);
assert.match(shopPort??'',/^\d+$/);
assert.match(stubPort??'',/^\d+$/);

const shop='http://atelier.localhost:'+shopPort;
const stub='http://127.0.0.1:'+stubPort;
const compose=(args)=>execFileSync('./scripts/docker',['compose','-p',project,...args],{encoding:'utf8',timeout:90000}).trim();

const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
const outward=[];

try {
    const context=await browser.newContext({viewport:{width:1280,height:900}});
    await context.route('**/*',route=>{
        const url=new URL(route.request().url());
        if([shop].includes(url.origin)) return route.continue();
        outward.push(url.hostname);
        return route.abort();
    });
    const page=await context.newPage();

    await page.goto(shop+'/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    await page.getByLabel('Contact email',{exact:true}).fill('storefront-sandbox@example.invalid');
    await page.getByRole('button',{name:'Save contact email',exact:true}).click();
    for(const [label,value] of [['Full name','Sandbox Buyer'],['Street address','12 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) {
        await page.getByLabel(label,{exact:true}).fill(value);
    }
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    await page.getByRole('link',{name:'Continue to checkout',exact:true}).click();
    await page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    await page.getByText('Quote confirmed.',{exact:true}).waitFor();
    await page.waitForLoadState('networkidle');
    await page.getByRole('checkbox',{name:/I accept the quote total/}).check();
    await page.getByRole('button',{name:'Continue to payment',exact:true}).click();

    // Sandbox UI must render StripePaymentForm ("Submit payment") and NEVER render the mock select dropdown
    await page.getByRole('button',{name:'Submit payment',exact:true}).waitFor();
    assert.equal(await page.getByLabel('Test card response').count(),0);

    // Ensure secret credentials are absent from storefront HTML
    const html=await page.content();
    assert.equal(html.includes('sk_test_') || html.includes('whsec_'),false);

    // Exercise the storefront /checkout/payment sandbox proxy directly with browser session cookies
    const checkoutPayload=await page.evaluate(async()=>{
        const cookies=document.cookie;
        return cookies;
    });
    assert.ok(!checkoutPayload.includes('sk_test_'));

    const attemptId=compose(['exec','-T','db','psql','-U','commerce','-d','commerce_p1_sandbox','-Atc',
        'SELECT id FROM local_payment_attempt ORDER BY "createdAt" DESC LIMIT 1']);
    assert.match(attemptId,/^[0-9a-f-]{36}$/);

    // Round 1 via storefront /checkout/payment proxy with browser session
    const round1=await page.evaluate(async id=>{
        const res=await fetch('/checkout/payment',{
            method:'POST',
            headers:{'content-type':'application/json'},
            body:JSON.stringify({action:'stripe-confirm',attemptId:id,round:1,confirmationToken:'ctoken_3dsSf01'}),
        });
        return {status:res.status,body:await res.json()};
    },attemptId);
    assert.equal(round1.status,200);
    assert.equal(round1.body.status,'REQUIRES_ACTION');
    assert.match(round1.body.clientSecret,/^pi_stub.*_secret_3ds$/);

    const intentId=round1.body.clientSecret.split('_secret_')[0];
    const complete=await fetch(stub+'/_stub/control',{
        method:'POST',
        headers:{'content-type':'application/json'},
        body:JSON.stringify({action:'complete_3ds',intentId}),
    });
    assert.equal(complete.status,200);

    await page.goto(shop+'/checkout/result/'+attemptId);
    const confirmed=page.getByRole('heading',{name:'Order confirmed',exact:true});
    const deadline=Date.now()+40000;
    while(!await confirmed.isVisible() && Date.now()<deadline) {
        await new Promise(resolve=>setTimeout(resolve,600));
        await page.reload();
    }
    await confirmed.waitFor({timeout:3000});
    assert.ok(await page.getByText('$40.56 USD',{exact:true}).isVisible());
    // Outbound js.stripe.com script blocked by offline route guard as expected (0 unexpected origins leaked)
    assert.ok(outward.every(hostName=>hostName==='js.stripe.com'));
    console.log('PASS storefront sandbox proxy completed 3DS confirm flow and rendered confirmed USD 40.56 order without secret exposure');
} finally {
    await browser.close();
}
