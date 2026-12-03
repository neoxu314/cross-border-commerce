import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHmac} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';

const {T25_PROJECT:project,T25_MODE:mode,T25_SHOP_PORT:shopPort,T25_ADMIN_PORT:adminPort}=process.env;
assert.match(project??'',/^commerce-t25-[a-z0-9-]+$/);
assert(['mock','sandbox'].includes(mode));
assert.match(shopPort??'',/^\d{4,5}$/);
assert.match(adminPort??'',/^\d{4,5}$/);
const dir='.local/t25';
const sites={
    a:{origin:'http://atelier.localhost:'+shopPort,slug:'field-tee',cents:4056,brand:'Alder Studio'},
    b:{origin:'http://desk.localhost:'+shopPort,slug:'desk-rest',cents:2544,brand:'Form Desk'},
};
const dashboard='http://127.0.0.1:'+adminPort;
const fixtureEmail='t25-shared@example.invalid';
const fixtureId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const statePath=dir+'/'+project+'.json';
assert(!existsSync(statePath),'This run already has recorded attempts. Review the existing transaction states before restarting.');
const commerceArgs=['compose','-p',project,'--env-file',dir+'/.env','-f','compose.yaml','-f','compose.m1-15.yaml',
    '-f','tests/t25-images.yaml'];
if(mode==='mock') commerceArgs.push('-f','tests/t25-mock.yaml');
else commerceArgs.splice(5,0,'--env-file','.local/m1-15/stripe.env','--env-file',dir+'/stripe-derived.env');
commerceArgs.push('--profile','dashboard');

function compose(args,options={}) {
    return execFileSync('./scripts/docker',[...commerceArgs,...args],{
        encoding:'utf8',timeout:120000,maxBuffer:5e6,stdio:['pipe','pipe','pipe'],
        env:{...process.env,M1_15_SHOP_PORT:shopPort,M1_15_ADMIN_PORT:adminPort,LOCAL_TEST_MAIL_PORT:shopPort,...options.env},
        input:options.input,
    }).trim();
}
function sql(query) {
    return compose(['exec','-T','db','psql','-X','-At','-v','ON_ERROR_STOP=1','-U','commerce','-d','commerce_p1_'+mode,'-c',query]);
}
const amount=site=>'$'+(site.cents/100).toFixed(2)+' USD';
async function until(predicate,label,ms=60000) {
    const end=Date.now()+ms;
    do {
        const found=await predicate();
        if(found) return found;
        await delay(500);
    } while(Date.now()<end);
    throw Error('Timed out: '+label);
}
const state={};
let step='initial isolated stack';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking','--disable-quic']});
const buyer=await browser.newContext();
const aPage=await buyer.newPage();
const bPage=await buyer.newPage();
const admin=await browser.newContext();

async function prepare(page,site) {
    await page.goto(site.origin+'/products/'+site.slug);
    await page.getByRole('button',{name:'Add to cart',exact:true}).click();
    await page.getByLabel('Contact email',{exact:true}).fill(fixtureEmail);
    await page.getByRole('button',{name:'Save contact email',exact:true}).click();
    for(const [label,value] of [['Full name','T25 Fixture Buyer'],['Street address','12 Fixture Way'],
        ['City','Testville'],['State','CA'],['ZIP code','90001']]) {
        await page.getByLabel(label,{exact:true}).fill(value);
    }
    await page.getByRole('button',{name:'Save address',exact:true}).click();
    await page.getByRole('button',{name:'Select delivery',exact:true}).click();
    await page.getByRole('link',{name:'Continue to checkout',exact:true}).click();
    await page.getByRole('button',{name:'Confirm quote',exact:true}).click();
    await page.getByText('Quote confirmed.',{exact:true}).waitFor();
    assert.ok(await page.getByText(amount(site),{exact:true}).isVisible(),'expected channel quote');
}
async function assertMail(site,id) {
    const source="const fs=require('node:fs');let message='';try{message=fs.readFileSync('/tmp/commerce-test-mail/'+process.argv[1]+'.eml','utf8')}catch(err){if(err.code!=='ENOENT')throw err}process.stdout.write(message)";
    const mail=await until(()=>compose(['exec','-T','worker','node','-e',source,id]),'synthetic order email');
    assert.ok(mail.includes('From: '+site.brand+' <orders@example.invalid>')&&
        mail.includes('To: '+fixtureEmail)&&mail.includes('Total paid: '+amount(site))&&
        mail.includes(site.origin+'/checkout/result/'+id));
    assert.ok(!mail.includes('_secret_'));
}
async function buy(page,site,name) {
    step='quote '+name;
    await prepare(page,site);
    const begin=page.waitForResponse(r=>r.url()===site.origin+'/checkout/payment'&&r.request().method()==='POST');
    await page.getByRole('checkbox',{name:/I accept the quote total/}).check();
    await page.getByRole('button',{name:'Continue to payment',exact:true}).click();
    const first=await (await begin).json();
    assert.match(first.attemptId??'',fixtureId);
    assert.equal(first.status,'READY');
    state[name]=first.attemptId;
    writeFileSync(statePath,JSON.stringify(state,null,2)+'\n',{mode:0o600});
    assert.equal(sql(`SELECT "amountMinor" FROM local_payment_attempt WHERE id='${first.attemptId}'`),String(site.cents));
    step='payment '+name;
    if(mode==='mock') {
        await page.getByRole('button',{name:'Submit test payment',exact:true}).click();
    } else {
        const waitField=async selector=>until(async()=>{
            for(const candidate of page.frames()) {
                if(!candidate.url().startsWith('https://js.stripe.com/')) continue;
                const field=candidate.locator(selector).first();
                if(await field.isVisible().catch(()=>false)) return field;
            }
        },'Stripe card field',115000);
        const billing=await waitField('select[name=country], #Field-countryInput');
        await billing.selectOption('US');
        await (await waitField('input[name=number]')).fill('4242424242424242');
        await (await waitField('input[name=expiry]')).fill('1234');
        await (await waitField('input[name=cvc]')).fill('123');
        const postal=await waitField('input[name=postalCode], #Field-postalCodeInput');
        await postal.fill('90001');
        const confirmation=page.waitForResponse(r=>r.url()===site.origin+'/checkout/payment'&&r.request().method()==='POST',{timeout:30000});
        await page.getByRole('button',{name:'Submit payment',exact:true}).click();
        const response=await confirmation;
        assert.equal(response.status(),200,'a Stripe confirmation reached the storefront');
    }
    const id=first.attemptId;
    await until(()=>sql(`SELECT state FROM local_payment_attempt WHERE id='${id}'`)==='SETTLED','test order settlement',85000);
    const result=site.origin+'/checkout/result/'+id;
    assert.equal((await page.goto(result)).status(),200);
    assert.ok(await page.getByRole('heading',{name:'Order confirmed'}).isVisible());
    assert.ok(await page.getByText(amount(site),{exact:true}).isVisible());
    const order=await page.getByText('Order number',{exact:true}).locator('..').locator('dd').textContent();
    assert.match(order??'',/^[A-Z0-9]+$/);
    const opposite=site===sites.a?sites.b:sites.a;
    const privateResponse=await buyer.request.get(opposite.origin+'/checkout/result/'+id);
    assert.equal(privateResponse.status(),name==='a-before'?421:404);
    step='confirmation '+name;
    await assertMail(site,id);
    console.log('PASS '+name+' '+amount(site)+' order …'+order.slice(-6)+' and branded local message');
    return id;
}
function census() {
    return sql(`SELECT (SELECT count(*) FROM channel),
        (SELECT count(*) FROM product_variant WHERE sku IN ('FIX-TEE','FIX-DESK')),
        (SELECT count(*) FROM facet WHERE code LIKE 'fixture-%'),
        (SELECT count(*) FROM facet_value),
        (SELECT count(*) FROM "order"),
        (SELECT sum("stockOnHand") FROM stock_level),
        (SELECT sum("stockAllocated") FROM stock_level),
        (SELECT count(*) FROM local_payment_attempt)`);
}

async function verifyRefund(bId) {
    const owner=parseEnv(readFileSync(dir+'/.env','utf8'));
    const password=createHmac('sha256',owner.OPERATOR_B).update('local-refund-operator-B').digest('hex');
    const staff=await admin.newPage();
    const orderId=sql(`SELECT "orderId" FROM local_payment_attempt WHERE id='${bId}' AND channel='fixture-b'`);
    assert.match(orderId,/^\d+$/);
    await staff.goto(dashboard+'/dashboard/orders');
    await staff.getByPlaceholder('Email',{exact:true}).fill('refund-b@example.invalid');
    await staff.getByPlaceholder('Password',{exact:true}).fill(password);
    await staff.getByRole('button',{name:'Sign in',exact:true}).click();
    await staff.waitForURL(url=>!url.pathname.includes('/login'));
    await staff.goto(dashboard+'/dashboard/orders/'+orderId);
    const panel=staff.getByTestId('controlled-refund-panel');
    await panel.getByLabel('Refund amount (USD)',{exact:true}).fill('25.44');
    await panel.getByLabel('Reason',{exact:true}).fill('AT-37 authorized test refund');
    await panel.getByRole('button',{name:'Submit refund request',exact:true}).click();
    await until(async()=>await panel.getByTestId('refund-settled-amount').innerText()==='$25.44 USD','B refund settles after stop',85000);
    assert.equal(await panel.getByTestId('refund-remaining-amount').innerText(),'$0.00 USD');
}

const reconcile=readFileSync(new URL('./t25-reconcile.cjs',import.meta.url),'utf8');
try {
    const started=Date.now();
    compose(['up','-d','--wait'],{env:{LOCAL_SEED_SITES:'a',LOCAL_B_PAYMENT:'stopped'}});
    assert.equal((await buyer.request.get(sites.b.origin+'/')).status(),421);
    const aId=await buy(aPage,sites.a,'a-before');

    step='rebuild B without changing the A order';
    compose(['up','-d','--wait'],{env:{LOCAL_SEED_SITES:'ab',LOCAL_B_PAYMENT:'enabled'}});
    const first=census();
    for(let i=0;i<2;i++) compose(['exec','-T','commerce','node','dist/commerce/main.js','seed']);
    assert.equal(census(),first);
    assert.equal(sql(`SELECT state FROM local_payment_attempt WHERE id='${aId}'`),'SETTLED');
    assert.equal((await aPage.goto(sites.a.origin+'/checkout/result/'+aId)).status(),200);
    assert.equal((await bPage.goto(sites.b.origin+'/')).status(),200);
    assert.equal((await buyer.request.get(sites.b.origin+'/checkout/result/'+aId)).status(),404);
    console.log('PASS rebuilt B from A-only; two seeds preserve channel, facets, order and stock counts');
    console.log('A-only start, purchase, B rebuild and reseed seconds '+Math.round((Date.now()-started)/1000));

    const bId=await buy(bPage,sites.b,'b');
    step='turn off B new payments';
    compose(['up','-d','--no-deps','--wait','commerce'],{env:{LOCAL_SEED_SITES:'ab',LOCAL_B_PAYMENT:'stopped'}});
    await prepare(bPage,sites.b);
    assert.ok(await bPage.getByText('Payment is closed in this local preview.',{exact:true}).isVisible());
    const before=sql(`SELECT count(*) FROM local_payment_attempt WHERE channel='fixture-b'`);
    const refused=await bPage.request.post(sites.b.origin+'/checkout/payment',{
        data:{action:'begin',quoteVersion:'0'.repeat(64),acknowledged:true},headers:{origin:sites.b.origin},
    });
    assert.equal((await refused.json()).status,'DISABLED');
    assert.equal(sql(`SELECT count(*) FROM local_payment_attempt WHERE channel='fixture-b'`),before);
    const after=await buy(aPage,sites.a,'a-after');
    step='cross-channel refund denial and B full refund';
    const deny=compose(['exec','-T','commerce','node','-','deny',bId],{input:reconcile});
    assert.match(deny,/^PASS A refund operator/);
    await verifyRefund(bId);
    step='transaction and provider reconciliation';
    console.log(compose(['exec','-T','commerce','node','-','verify',aId,bId,after],{input:reconcile}));
} catch(error) {
    console.error('STOP '+step+' · '+String(error.message).split('\n')[0]
        .replace(/(?:sk_test_|whsec_|pi_[A-Za-z0-9]+_secret_)[A-Za-z0-9]+/g,'[redacted]'));
    process.exitCode=1;
} finally {
    await browser.close();
}
