import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';

const port=process.env.T25_SHOP_PORT??'4310';
const a = 'http://atelier.localhost:'+port;
const b = 'http://desk.localhost:'+port;
const browser = await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
try {
    const page = await browser.newPage({viewport:{width:1250,height:900}});
    await page.goto(a);
    await page.getByRole('link',{name:/Explore collection/}).click();
    assert.equal(new URL(page.url()).pathname,'/products');
    assert.ok(await page.getByRole('heading',{name:'Collection',exact:true}).isVisible());
    assert.ok(await page.getByText('SKU FIX-TEE',{exact:true}).isVisible());
    assert.ok(await page.getByText('$32.00',{exact:true}).isVisible());
    assert.equal(await page.getByText('Desk Rest',{exact:true}).count(),0);

    const tee = page.getByRole('link',{name:'Field Tee',exact:true});
    await tee.focus();
    await Promise.all([page.waitForURL('**/products/field-tee'),page.keyboard.press('Enter')]);
    assert.equal(new URL(page.url()).pathname,'/products/field-tee');
    assert.equal(await page.title(),'Field Tee | Alder Studio');
    assert.equal(await page.locator('html').getAttribute('lang'),'en');
    assert.ok(await page.getByText('Synthetic local sample.',{exact:true}).isVisible());
    assert.ok(await page.getByText('SKU FIX-TEE',{exact:true}).isVisible());
    assert.ok(await page.getByText('$32.00',{exact:true}).isVisible());
    assert.ok(await page.getByText('In stock',{exact:true}).isVisible());
    assert.ok(await page.getByRole('img',{name:/sage Field Tee/}).isVisible());
    assert.ok(await page.getByRole('heading',{name:'Size and fit',exact:true}).isVisible());
    await page.getByRole('link',{name:/Back to collection/}).click();
    assert.equal(new URL(page.url()).pathname,'/products');
    console.log('PASS A home → English catalogue → Field Tee detail → catalogue; live SKU, USD reference amount and stock');

    for (const width of [375,768,1440]) {
        await page.setViewportSize({width,height:900});
        await page.goto(a+'/products/field-tee');
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
        assert.ok(await page.getByRole('heading',{name:'Field Tee',exact:true}).isVisible());
    }
    console.log('PASS detail fits 375, 768 and 1440 CSS px; product link is keyboard operable');

    await page.setExtraHTTPHeaders({'x-forwarded-host':'desk.localhost','x-store-id':'b','vendure-token':'ignored'});
    const aTee = await page.goto(a+'/products/field-tee?vendure-token=ignored');
    assert.match(aTee.headers()['cache-control'],/no-store/);
    assert.ok(await page.getByText('$32.00',{exact:true}).isVisible());
    const bTee = await page.goto(b+'/products/field-tee');
    assert.equal(bTee.status(),404);
    const bHome=await page.goto(b);
    assert.match(bHome.headers()['cache-control'],/no-store/);
    assert.equal(await page.title(),'Form Desk | Desk accessories');
    await page.getByRole('link',{name:/Browse desk accessories/}).click();
    await page.getByRole('link',{name:'Desk Rest',exact:true}).press('Enter');
    await page.getByRole('heading',{name:'Desk Rest',exact:true}).waitFor();
    assert.match(await page.locator('meta[name="description"]').getAttribute('content'),/keyboard compatibility/);
    assert.ok(await page.getByText('$18.00',{exact:true}).isVisible());
    assert.ok(await page.getByRole('heading',{name:'Dimensions and compatibility',exact:true}).isVisible());
    assert.ok(await page.getByText('280 × 80 mm',{exact:true}).isVisible());
    assert.ok(await page.getByText('Compact keyboards',{exact:true}).isVisible());
    await page.setViewportSize({width:375,height:850});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));

    for (const slug of ['desk-rest','unknown-item']) {
        const missing = await page.goto(a+'/products/'+slug);
        assert.equal(missing.status(),404);
        assert.ok(await page.getByRole('heading',{name:'Product unavailable'}).isVisible());
        assert.equal(await page.getByText('Desk Rest',{exact:true}).count(),0);
    }
    const unknown = await page.goto('http://unknown.localhost:'+port+'/products/field-tee');
    assert.equal(unknown.status(),421);
    console.log('PASS client channel headers ignored, exclusive and unknown slugs 404 in the other channel, unknown host 421');
} finally {
    await browser.close();
}
