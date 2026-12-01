import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';

const port=process.env.GUEST_TEST_PORT;
assert.match(port??'',/^\d+$/);
const a='http://atelier.localhost:'+port;
const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
try {
    const page=await browser.newPage({viewport:{width:1320,height:950}});
    await page.goto(a+'/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    const quote=page.getByRole('region',{name:'Checkout quote',exact:true});
    assert.match(await quote.innerText(),/Save a complete delivery address/);
    for(const [label,value] of [['Full name','Guest Fixture'],['Street address','1 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) {
        await page.getByLabel(label,{exact:true}).fill(value);
    }
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    assert.match(await quote.innerText(),/Select a delivery method/);
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    for(const amount of ['$32.00','$2.56','$6.00','$40.56 USD']) {
        assert.ok(await quote.getByText(amount,{exact:true}).isVisible());
    }
    assert.equal(await page.getByRole('button',{name:/pay|confirm order/i}).count(),0);
    await page.getByLabel('Quantity',{exact:true}).fill('2');
    await page.getByRole('button',{name:'Update',exact:true}).click();
    for(const amount of ['$64.00','$5.12','$6.00','$75.12 USD']) {
        assert.ok(await quote.getByText(amount,{exact:true}).isVisible());
    }
    await page.reload();
    assert.ok(await quote.getByText('$75.12 USD',{exact:true}).isVisible());
    mkdirSync('docs/evidence',{recursive:true});
    await page.screenshot({path:'docs/evidence/m1-04-quote.png',fullPage:true});

    await page.getByLabel('ZIP code',{exact:true}).fill('90003');
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    assert.match(await quote.innerText(),/Test tax is unavailable/);
    assert.equal(await quote.getByText('Quote total',{exact:true}).count(),0);
    assert.equal(await page.getByLabel('Quantity',{exact:true}).inputValue(),'2');
    await page.getByLabel('ZIP code',{exact:true}).fill('94105');
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    assert.match(await quote.innerText(),/No test delivery route/);
    assert.equal(await quote.getByText('Quote total',{exact:true}).count(),0);
    await page.getByLabel('State',{exact:true}).fill('NY');
    await page.getByLabel('ZIP code',{exact:true}).fill('10001');
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    assert.match(await quote.innerText(),/browsing only/);
    assert.equal(await quote.getByText('Quote total',{exact:true}).count(),0);
    await page.getByLabel('State',{exact:true}).fill('CA');
    await page.getByLabel('ZIP code',{exact:true}).fill('90002');
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    assert.ok(await quote.getByText('$75.12 USD',{exact:true}).isVisible());
    await page.setViewportSize({width:375,height:850});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    console.log('PASS Chrome shows one- and two-unit USD quote, hides total when address/route/market/tax blocks, and recovers same cart');
    console.log('PASS checkout quote persists across refresh, payment controls absent, mobile layout fits');
} finally {
    await browser.close();
}
