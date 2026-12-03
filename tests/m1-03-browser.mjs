import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';

const port=process.env.GUEST_TEST_PORT;
assert.match(port??'',/^\d+$/);
const a='http://atelier.localhost:'+port;
const b='http://desk.localhost:'+port;
const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
try {
    for (const [email,registered] of [['new-shopper@example.invalid',false],['registered-shopper@example.invalid',true]]) {
        const context=await browser.newContext({viewport:{width:1320,height:950}});
        const page=await context.newPage();
        await page.goto(a+'/cart');
        assert.ok(await page.getByText('Your cart is empty.',{exact:true}).isVisible());
        await page.goto(a+'/products/field-tee');
        await page.getByRole('button',{name:'Add to cart',exact:true}).click();
        await page.waitForURL('**/cart?status=saved');
        assert.ok(await page.getByRole('heading',{name:'Your cart',exact:true}).isVisible());
        assert.equal(await page.getByLabel('Quantity',{exact:true}).inputValue(),'1');
        await page.getByLabel('Quantity',{exact:true}).fill('2');
        await page.getByRole('button',{name:'Update',exact:true}).click();
        assert.equal(await page.getByLabel('Quantity',{exact:true}).inputValue(),'2');
        assert.ok(await page.getByText('$64.00 USD',{exact:true}).isVisible());

        await page.getByLabel('Contact email',{exact:true}).fill(email);
        await page.getByRole('button',{name:'Save contact email',exact:true}).click();
        assert.ok(await page.getByText('Contact email saved for this cart.',{exact:true}).isVisible());
        assert.equal(await page.getByLabel('Contact email',{exact:true}).inputValue(),'');
        for (const [label,value] of [['Full name','Guest Fixture'],['Street address','1 Fixture Way'],
            ['City','Testville'],['State','CA'],['ZIP code','90001']]) {
            await page.getByLabel(label,{exact:true}).fill(value);
        }
        await page.getByRole('button',{name:'Save address',exact:true}).click();
        assert.match(await page.getByRole('combobox',{name:'Delivery method',exact:true}).innerText(),/Standard test delivery/);
        await page.getByRole('button',{name:'Select delivery',exact:true}).click();
        assert.ok(await page.getByText('Delivery selected.',{exact:true}).isVisible());
        const refreshed = await page.goto(a+'/cart');
        assert.match(refreshed.headers()['cache-control'],/no-store/);
        assert.equal(await page.getByLabel('Quantity',{exact:true}).inputValue(),'2');
        assert.equal(await page.getByLabel('Street address',{exact:true}).inputValue(),'1 Fixture Way');
        assert.ok(await page.getByText('Contact email saved for this cart.',{exact:true}).isVisible());
        assert.ok(await page.getByText('Delivery selected.',{exact:true}).isVisible());
        assert.equal((await page.content()).includes(email),false);
        assert.equal((await page.content()).includes('orders.example.invalid'),false);
        const forbidden=await context.request.post(a+'/cart',{
            headers:{origin:b},form:{action:'remove',line:'1'},maxRedirects:0,
        });
        assert.equal(forbidden.status(),403);
        assert.equal((await page.goto(b+'/cart')).status(),200);
        assert.ok(await page.getByText('Your cart is empty.',{exact:true}).isVisible());
        await page.goto(a+'/cart');
        assert.equal(await page.getByLabel('Quantity',{exact:true}).inputValue(),'2');

        if(registered) {
            mkdirSync('docs/evidence',{recursive:true});
            await page.screenshot({path:'docs/evidence/m1-03-cart.png',fullPage:true});
            await page.setViewportSize({width:375,height:850});
            assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
        }
        await page.getByRole('button',{name:'Remove',exact:true}).click();
        assert.ok(await page.getByText('Your cart is empty.',{exact:true}).isVisible());
        console.log('PASS '+(registered?'existing account':'new address')+
            ' guest flow: native add, quantity, isolated contact, shipping and route persist after refresh; remove returns empty cart');
        await context.close();
    }
    console.log('PASS browser-origin guard, B guest isolation, private response and mobile layout');
} finally {
    await browser.close();
}
