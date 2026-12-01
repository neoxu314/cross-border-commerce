import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

const {GUEST_TEST_PORT:port,GUEST_TEST_PROJECT:project}=process.env;
assert.match(port??'',/^\d+$/);
assert.match(project??'',/^commerce-cart-browser-[a-f0-9]{10}$/);
const site='http://atelier.localhost:'+port;
const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});

try {
    const page=await browser.newPage({viewport:{width:1320,height:950}});
    await page.goto(site+'/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    await page.getByLabel('Contact email',{exact:true}).fill('registered-shopper@example.invalid');
    await page.getByRole('button',{name:'Save contact email',exact:true}).click();
    for(const [label,value] of [['Full name','Guest Fixture'],['Street address','1 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) {
        await page.getByLabel(label,{exact:true}).fill(value);
    }
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    await page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    assert.ok(await page.getByText('Quote confirmed.',{exact:true}).isVisible());

    execFileSync('./scripts/docker',['compose','-p',project,'exec','-T','-e',
        'INVENTORY_TEST_STAGE=browser-hold','commerce','node'],{
        input:readFileSync('tests/m1-06-inventory.cjs','utf8'),stdio:['pipe','inherit','inherit'],timeout:25000,
    });
    await page.getByRole('button',{name:'Remove',exact:true}).click();
    await page.waitForURL('**/cart?status=saved');
    assert.ok(await page.getByText('Your cart is empty.',{exact:true}).isVisible());
    await page.reload();
    assert.ok(await page.getByText('Your cart is empty.',{exact:true}).isVisible());

    await page.goto(site+'/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    assert.ok(await page.getByText('Contact email saved for this cart.',{exact:true}).isVisible());
    assert.equal(await page.getByLabel('Street address',{exact:true}).inputValue(),'1 Fixture Way');
    assert.equal(await page.getByLabel('Contact email',{exact:true}).inputValue(),'');
    assert.equal(await page.getByText('Quote confirmed.',{exact:true}).count(),0);
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    assert.ok(await page.getByText('$40.56 USD',{exact:true}).isVisible());
    assert.ok(await page.getByRole('button',{name:'Confirm quote',exact:true}).isVisible());
    console.log('PASS Chrome Remove empties the released cart across refresh; re-adding restores checkout information and requires a fresh quote');
} finally {
    await browser.close();
}
