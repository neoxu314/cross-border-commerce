import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';

const a = 'http://atelier.localhost:4310';
const b = 'http://desk.localhost:4310';
const browser = await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
try {
    const page = await browser.newPage({viewport:{width:1250,height:900}});
    mkdirSync('docs/evidence',{recursive:true});
    await page.goto(a);
    await page.getByRole('link',{name:/Explore collection/}).click();
    assert.equal(new URL(page.url()).pathname,'/products');
    assert.ok(await page.getByRole('heading',{name:'Collection',exact:true}).isVisible());
    assert.ok(await page.getByText('SKU FIX-TEE',{exact:true}).isVisible());
    assert.ok(await page.getByText('$32.00',{exact:true}).isVisible());
    assert.equal(await page.getByText('Desk Rest',{exact:true}).count(),0);
    await page.screenshot({path:'docs/evidence/m1-02-catalogue.png',fullPage:true});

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
    await page.screenshot({path:'docs/evidence/m1-02-detail.png',fullPage:true});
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
    assert.equal(bTee.status(),200);
    assert.ok(await page.getByText('$41.00',{exact:true}).isVisible());
    assert.ok(await page.getByText('Out of stock',{exact:true}).isVisible());
    await page.goto(b+'/products/desk-rest');
    assert.ok(await page.getByText('$18.00',{exact:true}).isVisible());

    for (const slug of ['desk-rest','unknown-item']) {
        const missing = await page.goto(a+'/products/'+slug);
        assert.equal(missing.status(),404);
        assert.ok(await page.getByRole('heading',{name:'Product unavailable'}).isVisible());
        assert.equal(await page.getByText('Desk Rest',{exact:true}).count(),0);
    }
    const unknown = await page.goto('http://unknown.localhost:4310/products/field-tee');
    assert.equal(unknown.status(),421);
    console.log('PASS same slug stays channel-bound; client channel headers ignored, B-only and unknown slugs 404, unknown host 421');
} finally {
    await browser.close();
}
