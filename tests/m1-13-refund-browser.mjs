import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {chromium} from 'playwright-core';

const {REFUND_TEST_PROJECT:project,REFUND_TEST_SHOP_PORT:shopPort,REFUND_TEST_ADMIN_PORT:adminPort}=process.env;
assert.match(project??'',/^commerce-refund-request-[a-f0-9]{10}$/);
assert.match(shopPort??'',/^\d+$/);
assert.match(adminPort??'',/^\d+$/);

const shop='http://atelier.localhost:'+shopPort;
const admin='http://127.0.0.1:'+adminPort;
const config=parseEnv(readFileSync('.env','utf8'));
const compose=(args)=>execFileSync('./scripts/docker',['compose','-p',project,...args],{encoding:'utf8',timeout:90000}).trim();
const refundPassword=(site)=>createHmac('sha256',config['OPERATOR_'+site]).update('local-refund-operator-'+site).digest('hex');

const browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--disable-background-networking','--no-proxy-server'],
});
const outward=[];

async function context() {
    const ctx=await browser.newContext({viewport:{width:1320,height:960}});
    await ctx.route('**/*',route=>{
        const url=new URL(route.request().url());
        if([shop,admin].includes(url.origin)) return route.continue();
        outward.push(url.hostname);
        return route.abort();
    });
    return ctx;
}

async function login(page,email,password) {
    await page.goto(admin+'/dashboard/orders');
    await page.getByPlaceholder('Email',{exact:true}).fill(email);
    await page.getByPlaceholder('Password',{exact:true}).fill(password);
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.waitForURL(url=>!url.pathname.includes('/login'));
}

try {
    // 1. Place and settle a $40.56 USD order via storefront
    const buyerCtx=await context();
    const buyer=await buyerCtx.newPage();
    await buyer.goto(shop+'/products/field-tee');
    await buyer.getByRole('button',{name:'Add to cart',exact:true}).click();
    await buyer.getByLabel('Contact email',{exact:true}).fill('refund-browser@example.invalid');
    await buyer.getByRole('button',{name:'Save contact email',exact:true}).click();
    for(const [label,value] of [['Full name','Refund Browser'],['Street address','12 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) {
        await buyer.getByLabel(label,{exact:true}).fill(value);
    }
    await buyer.getByRole('button',{name:'Save address',exact:true}).click();
    await buyer.getByRole('button',{name:'Select delivery',exact:true}).click();
    await buyer.getByRole('link',{name:'Continue to checkout',exact:true}).click();
    await buyer.getByRole('button',{name:'Confirm quote',exact:true}).click();
    await buyer.getByText('Quote confirmed.',{exact:true}).waitFor();
    await buyer.waitForLoadState('networkidle');
    await buyer.getByRole('checkbox',{name:/I accept the quote total/}).check();
    await buyer.getByRole('button',{name:'Continue to payment',exact:true}).click();
    await buyer.getByRole('button',{name:'Submit test payment',exact:true}).click();
    await buyer.waitForURL('**/checkout/result/*');
    const confirmed=buyer.getByRole('heading',{name:'Order confirmed',exact:true});
    const deadline=Date.now()+40000;
    while(!await confirmed.isVisible() && Date.now()<deadline) {
        await new Promise(resolve=>setTimeout(resolve,700));
        await buyer.reload();
    }
    await confirmed.waitFor({timeout:3000});
    const orderCode=await buyer.getByRole('region',{name:'Order details',exact:true}).locator('dd').first().innerText();
    const orderId=compose(['exec','-T','db','psql','-U','commerce','-d','commerce_p1_mock','-Atc',
        `SELECT id FROM "order" WHERE code='${orderCode.replace(/[^A-Za-z0-9-]/g,'')}'`]);
    assert.match(orderId,/^\d+$/);
    console.log('PASS buyer settled order '+orderCode+' for Dashboard refund acceptance');

    // 2. Read-only operator A cannot see Controlled local refunds or native Refund & Cancel
    const readerPage=await (await context()).newPage();
    await login(readerPage,'reader-a@example.invalid',config.OPERATOR_A);
    await readerPage.goto(admin+'/dashboard/orders/'+orderId);
    await readerPage.getByText(orderCode,{exact:false}).first().waitFor();
    assert.equal(await readerPage.getByText('Controlled local refunds',{exact:true}).count(),0);
    assert.equal(await readerPage.locator('[data-testid="controlled-refund-panel"]').count(),0);
    assert.equal(await readerPage.getByText('Refund & Cancel',{exact:true}).count(),0);
    console.log('PASS reader-a cannot see Controlled local refunds block or native refund entry');

    // 3. Refund operator B cannot open Channel A order
    const operatorBPage=await (await context()).newPage();
    await login(operatorBPage,'refund-b@example.invalid',refundPassword('B'));
    await operatorBPage.goto(admin+'/dashboard/orders/'+orderId);
    await operatorBPage.getByText(/not found|access denied|unavailable|failed to load/i).first().waitFor();
    assert.equal(await operatorBPage.getByText(orderCode,{exact:false}).count(),0);
    console.log('PASS refund-b cannot view Channel A order');

    // 4. Refund operator A creates two equal $5.00 partial refunds, sees over-refund rejection, and persists across reload
    const operatorAPage=await (await context()).newPage();
    await login(operatorAPage,'refund-a@example.invalid',refundPassword('A'));
    await operatorAPage.goto(admin+'/dashboard/orders/'+orderId);
    await operatorAPage.getByText('Controlled local refunds',{exact:true}).waitFor();
    const panel=operatorAPage.locator('[data-testid="controlled-refund-panel"]');
    await panel.waitFor();
    assert.equal(await panel.locator('[data-testid="refund-captured-amount"]').innerText(),'$40.56 USD');
    assert.equal(await panel.locator('[data-testid="refund-remaining-amount"]').innerText(),'$40.56 USD');

    await panel.getByLabel('Refund amount (USD)',{exact:true}).fill('5.00');
    await panel.getByLabel('Reason',{exact:true}).fill('First browser partial refund');
    await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
    await panel.getByText(/Refund request created/).waitFor();
    assert.equal(await panel.locator('[data-testid="refund-pending-amount"]').innerText(),'$5.00 USD');
    assert.equal(await panel.locator('[data-testid="refund-remaining-amount"]').innerText(),'$35.56 USD');
    assert.equal(await panel.locator('[data-testid="refund-request-list"] > div').count(),1);

    await panel.getByLabel('Refund amount (USD)',{exact:true}).fill('5.00');
    await panel.getByLabel('Reason',{exact:true}).fill('Second equal browser partial refund');
    await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
    await panel.getByText(/Refund request created/).waitFor();
    assert.equal(await panel.locator('[data-testid="refund-pending-amount"]').innerText(),'$10.00 USD');
    assert.equal(await panel.locator('[data-testid="refund-remaining-amount"]').innerText(),'$30.56 USD');
    const items=panel.locator('[data-testid="refund-request-list"] > div');
    assert.equal(await items.count(),2);
    assert.notEqual(await items.nth(0).innerText(),await items.nth(1).innerText());

    await panel.getByLabel('Refund amount (USD)',{exact:true}).fill('31.00');
    await panel.getByLabel('Reason',{exact:true}).fill('Over refund attempt');
    await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
    await panel.getByRole('alert').getByText(/exceeds remaining refundable balance/i).waitFor();
    assert.equal(await panel.locator('[data-testid="refund-remaining-amount"]').innerText(),'$30.56 USD');
    assert.equal(await items.count(),2);

    await operatorAPage.reload();
    await panel.waitFor();
    assert.equal(await panel.locator('[data-testid="refund-captured-amount"]').innerText(),'$40.56 USD');
    assert.equal(await panel.locator('[data-testid="refund-pending-amount"]').innerText(),'$10.00 USD');
    assert.equal(await panel.locator('[data-testid="refund-remaining-amount"]').innerText(),'$30.56 USD');
    assert.equal(await panel.locator('[data-testid="refund-request-list"] > div').count(),2);
    assert.equal(await operatorAPage.getByText('Pending',{exact:false}).count()>=2,true);
    assert.equal(outward.length,0);
    console.log('PASS refund-a submitted two distinct $5.00 Pending refunds, blocked $31.00 over-refund, and reloaded cleanly');
} finally {
    await browser.close();
}
