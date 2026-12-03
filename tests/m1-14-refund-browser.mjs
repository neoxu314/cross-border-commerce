import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {chromium} from 'playwright-core';

const {REFUND_TEST_PROJECT:project,REFUND_TEST_SHOP_PORT:shopPort,REFUND_TEST_ADMIN_PORT:adminPort}=process.env;
assert.match(project??'',/^commerce-refund-worker-[a-f0-9]{10}$/);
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

async function waitPanelText(locator,expected) {
    const deadline=Date.now()+40000;
    while(Date.now()<deadline) {
        if((await locator.innerText())===expected) return;
        await new Promise(resolve=>setTimeout(resolve,400));
    }
    assert.equal(await locator.innerText(),expected);
}

try {
    // 1. Settle a $40.56 USD order via storefront
    const buyerCtx=await context();
    const buyer=await buyerCtx.newPage();
    await buyer.goto(shop+'/products/field-tee');
    await buyer.getByRole('button',{name:'Add to cart',exact:true}).click();
    await buyer.getByLabel('Contact email',{exact:true}).fill('refund-worker-browser@example.invalid');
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

    // 2. Log in as refund-a, submit two equal $5.00 partial refunds and wait for Worker settlement
    const staff=await (await context()).newPage();
    await login(staff,'refund-a@example.invalid',refundPassword('A'));
    await staff.goto(admin+'/dashboard/orders/'+orderId);
    const panel=staff.locator('[data-testid="controlled-refund-panel"]');
    await panel.waitFor();

    await panel.getByLabel('Refund amount (USD)',{exact:true}).fill('5.00');
    await panel.getByLabel('Reason',{exact:true}).fill('First worker partial refund');
    await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
    await panel.getByText(/Refund request created/).waitFor();

    await panel.getByLabel('Refund amount (USD)',{exact:true}).fill('5.00');
    await panel.getByLabel('Reason',{exact:true}).fill('Second equal worker partial refund');
    await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
    await panel.getByText(/Refund request created/).waitFor();

    await waitPanelText(panel.locator('[data-testid="refund-settled-amount"]'),'$10.00 USD');
    await waitPanelText(panel.locator('[data-testid="refund-pending-amount"]'),'$0.00 USD');
    await waitPanelText(panel.locator('[data-testid="refund-remaining-amount"]'),'$30.56 USD');

    // 3. Submit remaining $30.56 refund and wait for full settlement
    await panel.getByLabel('Refund amount (USD)',{exact:true}).fill('30.56');
    await panel.getByLabel('Reason',{exact:true}).fill('Remaining balance refund');
    await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
    await panel.getByText(/Refund request created/).waitFor();

    await waitPanelText(panel.locator('[data-testid="refund-settled-amount"]'),'$40.56 USD');
    await waitPanelText(panel.locator('[data-testid="refund-pending-amount"]'),'$0.00 USD');
    await waitPanelText(panel.locator('[data-testid="refund-remaining-amount"]'),'$0.00 USD');
    await panel.getByText('Remaining refundable balance is $0.00 USD.',{exact:true}).waitFor();

    const listText=await panel.locator('[data-testid="refund-request-list"]').innerText();
    const providerIds=listText.match(/re_mock[a-f0-9]{32}/g) ?? [];
    assert.equal(providerIds.length,3);
    assert.equal(new Set(providerIds).size,3);

    await staff.reload();
    await panel.waitFor();
    assert.equal(await panel.locator('[data-testid="refund-settled-amount"]').innerText(),'$40.56 USD');
    assert.equal(await panel.locator('[data-testid="refund-remaining-amount"]').innerText(),'$0.00 USD');
    assert.equal(outward.length,0);
    console.log('PASS Dashboard live-polled 3 independent settled refunds (5.00 + 5.00 + 30.56 = $40.56 USD) with distinct provider IDs');
} finally {
    await browser.close();
}
