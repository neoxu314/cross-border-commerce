import {chromium} from 'playwright-core';
import {readFileSync,mkdirSync} from 'node:fs';
import {parseEnv} from 'node:util';
import assert from 'node:assert/strict';

const origin = 'http://127.0.0.1:4311';
const {OPERATOR_A:password} = parseEnv(readFileSync('.env','utf8'));
assert.ok(password, 'Local read-only account is missing');
const hiddenShop = await fetch(origin+'/shop-api',{method:'POST'});
assert.equal(hiddenShop.status,404);
const wrongOrigin = await fetch(origin+'/admin-api',{method:'POST',headers:{origin:'http://example.invalid'}});
assert.equal(wrongOrigin.status,403);
const encodedPath = await fetch(origin+'/dashboard/%2fadmin-api');
assert.equal(encodedPath.status,400);
const anonymous = await fetch(origin+'/admin-api',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({query:'{products{totalItems}}'})});
const result = await anonymous.json();
assert.ok(result.errors && !result.data?.products);
console.log('PASS Dashboard gateway blocks Shop access, a foreign Origin, and unauthenticated catalogue queries');

const browser = await chromium.launch({
    executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless:true,args:['--disable-background-networking','--no-proxy-server'],
});
try {
    const page = await browser.newPage({viewport:{width:1450,height:900}});
    await page.route('**/*',route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin+'/dashboard/product-variants');
    await page.getByPlaceholder('Email',{exact:true}).fill('reader-a@example.invalid');
    await page.getByPlaceholder('Password',{exact:true}).fill(password);
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.waitForURL(url=>!url.pathname.includes('/login'));
    await page.goto(origin+'/dashboard/product-variants');
    const row = page.getByRole('row').filter({has:page.getByText('FIX-TEE',{exact:true})});
    await row.waitFor({timeout:20_000});
    assert.equal(await row.count(),1);
    assert.match(await row.innerText(),/\$32\.00/);
    await row.getByText(/^12\s*\/\s*0$/).waitFor({state:'visible'});
    assert.equal(await page.getByText('FIX-DESK',{exact:true}).count(),0);
    mkdirSync('docs/evidence',{recursive:true});
    await page.screenshot({path:'docs/evidence/m1-01-dashboard.png'});
    console.log('PASS native Dashboard with channel A reader: FIX-TEE, USD 32.00, 12 on hand / 0 allocated; B fixture hidden');
} finally {
    await browser.close();
}
