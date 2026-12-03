// Offline checkout and Dashboard rehearsal. Only the hosted Stripe UI, API and event sender are fixtures.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {parseEnv} from 'node:util';
import Stripe from 'stripe';
import {chromium} from 'playwright-core';

const env = process.env;
assert.match(env.SANDBOX_TEST_PROJECT, /^commerce-stripe-sdk-[a-f0-9]{10}$/);
assert.equal(env.STRIPE_ACCOUNT_ID, 'acct_stubfixture01');
const shop = 'http://atelier.localhost:' + env.SANDBOX_SHOP_PORT;
const admin = 'http://127.0.0.1:' + env.M1_15_ADMIN_PORT;
const stub = 'http://127.0.0.1:' + env.SANDBOX_STUB_PORT;
const compose = (args, input) => execFileSync('./scripts/docker', ['compose','-p',env.SANDBOX_TEST_PROJECT,...args],
    {encoding:'utf8', timeout:20000, input}).trim();
const sql = query => compose(['exec','-T','db','psql','-U','commerce','-d','commerce_p1_sandbox','-Atc',query]);
const browser = await chromium.launch({executablePath:env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args:['--no-proxy-server','--disable-background-networking']});
async function until(check, label) {
    const end = Date.now() + 40000;
    do {
        if (await check()) return;
        await wait(400);
    } while (Date.now() < end);
    throw new Error('Timed out: ' + label);
}
async function localPage() {
    const ctx = await browser.newContext();
    await ctx.route('**/*', route => [shop,admin].includes(new URL(route.request().url()).origin)
        ? route.continue() : route.abort());
    return ctx.newPage();
}
async function buy(scenario) {
    const page = await localPage();
    await page.exposeFunction('completeFixtureAction', async secret => {
        assert.equal(scenario, '3ds');
        assert.match(secret,/^pi_stub\d+_secret_3ds$/);
        const res = await fetch(stub + '/_stub/control', {method:'POST',
            body:JSON.stringify({action:'complete_3ds',intentId:secret.split('_secret_')[0]})});
        assert.equal(res.status,200);
    });
    await page.addInitScript(scenario => {
        window.Stripe = () => ({
            elements: () => ({
                create:() => ({
                    on:(event, fn) => { if (event === 'ready') fn(); },
                    mount:() => {},
                    destroy:() => {},
                }),
                submit:async () => ({}),
            }),
            createConfirmationToken:async () => ({confirmationToken:{id:'ctoken_' + scenario}}),
            handleNextAction:async ({clientSecret}) => {
                await window.completeFixtureAction(clientSecret);
                return {paymentIntent:{status:'requires_capture'}};
            },
        });
    }, scenario);
    await page.goto(shop + '/products/field-tee');
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    await page.getByLabel('Contact email',{exact:true}).fill(scenario === '3ds' ? 'registered-shopper@example.invalid' : 'buyer@example.invalid');
    await page.getByRole('button',{name:'Save contact email',exact:true}).click();
    for (const [label,value] of [['Full name','M1 Buyer'],['Street address','12 Fixture Way'],['City','Testville'],['State','CA'],['ZIP code','90001']]) {
        await page.getByLabel(label,{exact:true}).fill(value);
    }
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    await page.getByRole('link',{name:'Continue to checkout',exact:true}).click();
    await page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    await page.getByText('Quote confirmed.',{exact:true}).waitFor();
    await page.getByRole('checkbox',{name:/I accept the quote total/}).check();
    const begin = page.waitForResponse(r => r.url() === shop + '/checkout/payment' && r.request().method() === 'POST');
    await page.getByRole('button',{name:'Continue to payment',exact:true}).click();
    const {attemptId} = await (await begin).json();
    assert.match(attemptId,/^[0-9a-f-]{36}$/);
    const declineResult = scenario === 'decline' ? page.waitForResponse(r => r.url() === shop + '/checkout/payment' && r.request().method() === 'POST').then(r => r.json()) : null;
    await page.getByRole('button',{name:'Submit payment',exact:true}).click();
    if (declineResult) assert.equal((await declineResult).status,'DECLINED');
    const resultUrl = shop + '/checkout/result/' + attemptId;
    if (scenario !== 'decline') {
        await page.waitForURL(resultUrl);
        await until(async () => {
            await page.reload();
            return page.getByRole('heading',{name:'Order confirmed',exact:true}).isVisible();
        }, 'confirmed buyer result');
        assert.ok(await page.getByText('$40.56 USD',{exact:true}).isVisible());
        const outsider = await localPage();
        assert.equal((await outsider.goto(resultUrl)).status(),404);
        await outsider.context().close();
    }
    await page.context().close();
    return attemptId;
}

async function refunds(page, id, amounts) {
    const orderId = sql(`SELECT "orderId" FROM local_payment_attempt WHERE id='${id}'`);
    assert.match(orderId,/^\d+$/);
    await page.goto(admin + '/dashboard/orders/' + orderId);
    const panel = page.getByTestId('controlled-refund-panel');
    let total = 0;
    for (const cents of amounts) {
        await panel.getByLabel('Refund amount (USD)',{exact:true}).fill((cents / 100).toFixed(2));
        await panel.getByLabel('Reason',{exact:true}).fill('M1 rehearsal ' + total);
        await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
        total += cents;
        await until(async () => await panel.getByTestId('refund-settled-amount').innerText() === '$' + (total / 100).toFixed(2) + ' USD', 'refund settlement');
    }
    assert.equal(await panel.getByTestId('refund-remaining-amount').innerText(),'$0.00 USD');
}

async function deliver(type, pi, refund) {
    const payload = JSON.stringify({id:'evt_' + type.replaceAll('.','_') + (refund || pi),object:'event',
        type,livemode:false,api_version:Stripe.API_VERSION,data:{object:refund ? {object:'refund',id:refund,payment_intent:pi} : {object:'payment_intent',id:pi}}});
    const signature = Stripe.webhooks.generateTestHeaderString({payload,secret:env.STRIPE_WEBHOOK_SECRET});
    const response = await fetch(admin + '/payments/stripe',{method:'POST',headers:{'content-type':'application/json','stripe-signature':signature},body:payload});
    assert.equal(response.status,200);
}
try {
    assert.equal((await fetch(admin + '/payments/stripe')).status,404);
    assert.equal((await fetch(admin + '/payments/stripe?test=1',{method:'POST'})).status,404);
    assert.equal((await fetch(admin + '/payments/stripe',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,400);
    const profile = () => sql(`SELECT md5(row_to_json(c)::text || row_to_json(a)::text) FROM customer c
        JOIN address a ON a."customerId"=c.id WHERE c."emailAddress"='registered-shopper@example.invalid' ORDER BY a.id`);
    const original = profile();
    assert.match(original,/^[a-f0-9]{32}$/);
    const partial = await buy('ok');
    const full = await buy('3ds');
    assert.equal(profile(),original);
    const decline = await buy('decline');
    const staff = await localPage();
    const config = parseEnv(readFileSync('.env','utf8'));
    await staff.goto(admin + '/dashboard/orders');
    await staff.getByPlaceholder('Email',{exact:true}).fill('refund-a@example.invalid');
    await staff.getByPlaceholder('Password',{exact:true}).fill(createHmac('sha256',config.OPERATOR_A).update('local-refund-operator-A').digest('hex'));
    await staff.getByRole('button',{name:'Sign in',exact:true}).click();
    await staff.waitForURL(url => !url.pathname.includes('/login'));
    await refunds(staff, partial, [500,500,3056]);
    await refunds(staff, full, [4056]);
    for (const id of [partial,full,decline]) {
        const pi = sql(`SELECT "intentId" FROM local_payment_attempt WHERE id='${id}'`);
        if (id === full) await deliver('payment_intent.requires_action',pi);
        await deliver(id === decline ? 'payment_intent.payment_failed' : 'payment_intent.succeeded',pi);
        if (id !== decline) {
            const refs = sql(`SELECT "providerRefundId" FROM local_refund_request WHERE "attemptId"='${id}'`).split('\n');
            for (const ref of refs) await deliver('refund.created',pi,ref);
        }
    }
    await until(() => sql("SELECT count(*) FROM stripe_webhook_receipt WHERE state='PROCESSED'") === '8', 'forwarded Stripe receipts');
    const script = readFileSync('tests/m1-15-reconcile.cjs','utf8');
    const verify = ['exec','-T','commerce','node','-'];
    console.log(compose([...verify,partial,full,decline], script));
    const swapped = spawnSync('./scripts/docker', ['compose','-p',env.SANDBOX_TEST_PROJECT,...verify,full,partial,decline],
        {input:script,encoding:'utf8',timeout:20000});
    assert.equal(swapped.status,1);
    assert.match(swapped.stderr,/Mismatch: exact refund count/);
    console.log('PASS reconciliation rejects swapped orders');
} finally {
    await browser.close();
}
