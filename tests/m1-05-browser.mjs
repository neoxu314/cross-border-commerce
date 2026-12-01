import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';

const port=process.env.GUEST_TEST_PORT;
assert.match(port??'',/^\d+$/);
const storefront='http://atelier.localhost:'+port;
const cart=storefront+'/cart';
const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});

try {
    const page=await browser.newPage({viewport:{width:1320,height:950}});
    const quote=page.getByRole('region',{name:'Checkout quote',exact:true});
    const confirm=quote.getByRole('button',{name:'Confirm quote',exact:true});
    const confirmed=quote.getByText('Quote confirmed.',{exact:true});
    await page.goto(storefront+'/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    assert.equal(await confirm.count(),0);
    for(const [label,value] of [['Full name','Guest Fixture'],['Street address','1 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) {
        await page.getByLabel(label,{exact:true}).fill(value);
    }
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    assert.equal(await confirm.count(),0);
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    await page.goto(cart+'?status=quote-confirmed');
    assert.equal(await confirmed.count(),0);
    assert.ok(await quote.getByText('$40.56 USD',{exact:true}).isVisible());
    const deadline=await quote.locator('time').getAttribute('datetime');
    assert.ok(Date.parse(deadline)>Date.now());
    const sameOrigin={'Origin':storefront};
    const originalTicket=await quote.locator('input[name=ticket]').inputValue();
    const wrongOrigin=await page.request.post(cart,{headers:{Origin:'http://desk.localhost:'+port},
        form:{action:'confirm-quote',ticket:originalTicket},maxRedirects:0});
    assert.equal(wrongOrigin.status(),403);
    await confirm.click();
    assert.ok(await confirmed.isVisible());
    assert.equal(await confirm.count(),0);
    await page.reload();
    assert.ok(await confirmed.isVisible());
    assert.ok(await quote.getByText('$40.56 USD',{exact:true}).isVisible());
    assert.ok(await page.getByText('Payment is closed in this local preview.',{exact:true}).isVisible());
    await quote.screenshot({path:'docs/evidence/m1-05-confirmed.png'});

    await page.getByLabel('Street address',{exact:true}).fill('2 Fixture Way');
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    assert.equal(await confirmed.count(),0);
    assert.ok(await confirm.isVisible());
    assert.ok(await quote.getByText('$40.56 USD',{exact:true}).isVisible());
    const stale=await page.request.post(cart,{headers:sameOrigin,
        form:{action:'confirm-quote',ticket:originalTicket},maxRedirects:0});
    assert.equal(stale.status(),303);
    await page.goto(storefront+stale.headers().location);
    assert.ok(await page.getByText('This quote changed or expired. Review the current quote and confirm again.',{exact:true}).isVisible());
    assert.equal(await confirmed.count(),0);

    await page.getByLabel('Quantity',{exact:true}).fill('2');
    await page.getByRole('button',{name:'Update',exact:true}).click();
    assert.ok(await quote.getByText('$75.12 USD',{exact:true}).isVisible());
    const ticket=await quote.locator('input[name=ticket]').inputValue();
    const clientAmount=await page.request.post(cart,{headers:sameOrigin,
        form:{action:'confirm-quote',ticket,amount:'1',currency:'EUR'},maxRedirects:0});
    assert.equal(clientAmount.status(),303);
    await page.goto(storefront+clientAmount.headers().location);
    assert.ok(await confirmed.isVisible());
    assert.ok(await quote.getByText('$75.12 USD',{exact:true}).isVisible());
    assert.ok(!new URL(page.url()).searchParams.has('ticket'));
    await page.getByLabel('ZIP code',{exact:true}).fill('90003');
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    assert.equal(await confirm.count(),0);
    assert.equal(await confirmed.count(),0);
    assert.ok(await quote.getByText('Test tax is unavailable for this address.',{exact:true}).isVisible());
    assert.equal(await page.getByLabel('Quantity',{exact:true}).inputValue(),'2');
    await page.setViewportSize({width:375,height:850});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    console.log('PASS Chrome: visible expiry, explicit confirmation, refresh, same-price address revision and stale-ticket recovery');
    console.log('PASS Chrome: USD 40.56 and 75.12, ignored form amount/currency, cross-origin request denied, blocked quote retains cart and mobile fits');
} finally {
    await browser.close();
}
