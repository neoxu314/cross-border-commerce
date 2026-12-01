import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright-core';

const port=process.env.CHECKOUT_TEST_PORT;
const project=process.env.CHECKOUT_TEST_PROJECT;
assert.match(port??'',/^\d+$/);
assert.match(project??'',/^commerce-checkout-browser-[a-f0-9]{10}$/);
const site='http://atelier.localhost:'+port;
const pay=site+'/checkout/payment';
const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
const external=[];
const submitted=[];

async function prepared() {
    const context=await browser.newContext({viewport:{width:1320,height:950}});
    await context.route('**/*',route=>{
        const url=route.request().url();
        if(url.startsWith(site+'/') || url.startsWith('http://desk.localhost:'+port+'/')) return route.continue();
        external.push(new URL(url).hostname);
        return route.abort();
    });
    const page=await context.newPage();
    page.on('request',req=>{if(req.url()===pay && req.method()==='POST') submitted.push(req.postDataJSON().action);});
    await page.goto(site+'/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    await page.getByLabel('Contact email',{exact:true}).fill('checkout-browser@example.invalid');
    await page.getByRole('button',{name:'Save contact email',exact:true}).click();
    for(const [label,value] of [['Full name','Checkout Fixture'],['Street address','9 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) await page.getByLabel(label,{exact:true}).fill(value);
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    await page.getByRole('link',{name:'Continue to checkout',exact:true}).click();
    await page.waitForURL('**/checkout');
    assert.ok(await page.getByRole('heading',{name:'Checkout',exact:true}).isVisible());
    assert.ok(await page.getByText('$40.56 USD',{exact:true}).isVisible());
    assert.ok(await page.getByText(/The store arranges standard delivery/).isVisible());
    assert.ok(await page.locator('time').count());
    assert.equal(await page.getByRole('button',{name:'Continue to payment',exact:true}).count(),0);
    return {page,context};
}

async function begin(page) {
    await page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    assert.ok(await page.getByText('Quote confirmed.',{exact:true}).isVisible());
    const next=page.getByRole('button',{name:'Continue to payment',exact:true});
    assert.ok(await next.isDisabled());
    await page.getByRole('checkbox',{name:/I accept the quote total/}).check();
    await next.click();
    await page.getByRole('combobox',{name:'Test card response',exact:true}).waitFor();
    assert.ok(await page.getByRole('heading',{name:'Confirmed quote',exact:true}).isVisible());
    assert.ok(await page.getByText('$40.56 USD',{exact:true}).isVisible());
}

const submit=page=>page.getByRole('button',{name:'Submit test payment',exact:true});
const verify=page=>page.getByRole('button',{name:'Complete test verification',exact:true});

try {
    const stale=await prepared();
    const otherTab=await stale.context.newPage();
    await otherTab.goto(site+'/cart');
    await otherTab.getByLabel('Quantity',{exact:true}).fill('2');
    await otherTab.getByRole('button',{name:'Update',exact:true}).click();
    await stale.page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    assert.ok(await stale.page.getByText(/This quote changed or expired/).isVisible());
    assert.ok(await stale.page.getByText('$75.12 USD',{exact:true}).isVisible());
    assert.equal(await stale.page.getByRole('button',{name:'Continue to payment',exact:true}).count(),0);
    const ticket=await stale.page.locator('input[name=ticket]').inputValue();
    const short=execFileSync('./scripts/docker',['compose','-p',project,'exec','-T','commerce','node'],{
        encoding:'utf8',timeout:15000,input:`
const {issueQuoteTicket,readQuoteTicket}=require('./dist/commerce/plugins/local-quote/quote-proof');
const key=Buffer.from(process.env.GUEST_CONTACT_KEY,'hex');
const original=readQuoteTicket(key,${JSON.stringify(ticket)});
process.stdout.write(issueQuoteTicket(key,'USD',Date.now()-1,original.fingerprint));
`,
    }).trim();
    await stale.page.locator('input[name=ticket]').evaluate((node,value)=>{node.value=value;},short);
    await stale.page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    assert.ok(await stale.page.getByText(/This quote changed or expired/).isVisible());
    assert.equal(await stale.page.getByRole('button',{name:'Continue to payment',exact:true}).count(),0);
    await stale.context.close();
    console.log('PASS browser rejects a changed USD 40.56 quote and an expired ticket; fresh quantity total is USD 75.12');

    const decline=await prepared();
    const invalid=await decline.context.request.post(pay,{headers:{origin:site},
        data:{action:'begin',quoteVersion:'0'.repeat(64),acknowledged:true,amount:1}});
    assert.equal((await invalid.json()).status,'INVALID_REQUEST');
    const crossing=await decline.context.request.post(pay,{headers:{origin:'http://desk.localhost:'+port},data:{action:'begin'}});
    assert.equal(crossing.status(),403);
    assert.equal((await decline.page.goto('http://desk.localhost:'+port+'/checkout')).status(),404);
    await decline.page.goto(site+'/checkout');
    await begin(decline.page);
    await decline.page.getByRole('combobox',{name:'Test card response',exact:true}).selectOption('decline');
    await submit(decline.page).click();
    await decline.page.getByText(/The test payment was declined/).waitFor();
    const countAfterDecline=submitted.length;
    await decline.page.reload();
    assert.ok(await decline.page.getByText(/The test payment was declined/).isVisible());
    assert.equal(submitted.length,countAfterDecline);
    await decline.context.close();
    console.log('PASS direct amount and wrong-origin requests are blocked; a declined payment persists on read-only reload');

    const challenge=await prepared();
    await begin(challenge.page);
    await challenge.page.getByRole('combobox',{name:'Test card response',exact:true}).selectOption('action');
    await submit(challenge.page).click();
    await verify(challenge.page).waitFor();
    const beforeVerification=submitted.length;
    await challenge.page.reload();
    assert.ok(await verify(challenge.page).isVisible());
    assert.equal(submitted.length,beforeVerification);
    await challenge.page.locator('.checkout-layout').screenshot({path:'docs/evidence/m1-08-checkout.png'});
    await verify(challenge.page).click();
    await challenge.page.getByText('Test authorization complete. Awaiting capture.',{exact:true}).waitFor();
    assert.equal(submitted.length,beforeVerification+1);
    await challenge.context.close();
    console.log('PASS extra verification survives reload and resumes the second server confirmation only after explicit action');

    const interrupted=await prepared();
    await begin(interrupted.page);
    await interrupted.page.route(pay,async route=>{
        const response=await route.fetch();
        assert.equal((await response.json()).status,'REQUIRES_CAPTURE');
        await route.abort('connectionreset');
    },{times:1});
    await submit(interrupted.page).click();
    await interrupted.page.getByText(/The connection was interrupted/).waitFor();
    assert.ok(await submit(interrupted.page).isDisabled());
    const beforeStatus=submitted.length;
    await interrupted.page.getByRole('button',{name:'Check payment status',exact:true}).click();
    await interrupted.page.getByText('Test authorization complete. Awaiting capture.',{exact:true}).waitFor();
    await interrupted.page.reload();
    assert.equal(submitted.length,beforeStatus);
    await interrupted.page.setViewportSize({width:375,height:850});
    assert.ok(await interrupted.page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    assert.equal(external.length,0);
    await interrupted.context.close();

    const records=execFileSync('./scripts/docker',['compose','-p',project,'exec','-T','db','psql','-U','commerce',
        '-d','commerce_p1_mock','-Atc',`
SELECT (SELECT count(*) FROM local_payment_operation WHERE kind='CREATE'),
       (SELECT count(*) FROM local_payment_operation WHERE kind='CONFIRM'),
       (SELECT count(*) FROM local_mock_intent_event WHERE sequence=0),
       (SELECT count(*) FROM payment)`],{encoding:'utf8',timeout:15000}).trim();
    assert.equal(records,'3|4|3|0');
    console.log('PASS lost response shows a recoverable message; status check and reload send no confirmation, with zero native payments or external requests');
} finally {
    await browser.close();
}
