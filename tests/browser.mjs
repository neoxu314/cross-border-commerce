import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
const chrome=await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,
    args:['--disable-background-networking','--no-proxy-server']});
try {
    const context=await chrome.newContext({viewport:{width:1100,height:850}});
    const page=await context.newPage();
    const base=s=>'http://'+s+'.localhost:4310';
    mkdirSync('docs/evidence',{recursive:true});
    for(const [host,brand,price] of [['atelier','Alder Studio','$32.00'],['desk','Form Desk','$41.00']]) {
        const response=await page.goto(base(host));
        assert.equal(response.status(),200);assert.match(await page.title(),new RegExp(brand));
        assert.ok(await page.getByText(price,{exact:true}).isVisible());assert.ok(await page.getByRole('heading',{level:1}).isVisible());
        assert.match(response.headers()['cache-control'],/no-store/);
        await page.screenshot({path:'docs/evidence/'+host+'.png',fullPage:true});
        console.log('PASS browser '+brand+' '+price+' private response');
    }
    const cookies=(await context.cookies()).filter(c=>c.name==='p1_guest');
    assert.equal(cookies.length,2);assert.notEqual(cookies[0].value,cookies[1].value);
    assert.ok(cookies.every(c=>c.httpOnly && c.sameSite==='Lax' && !c.domain.startsWith('.')));
    const original=cookies.find(c=>c.domain==='atelier.localhost');
    await page.goto(base('atelier'));assert.equal((await context.cookies()).find(c=>c.domain===original.domain).value,original.value);
    await context.addCookies([{...original,domain:'desk.localhost'}]);await page.goto(base('desk'));
    assert.notEqual((await context.cookies()).find(c=>c.domain==='desk.localhost').value,original.value);
    const unknown=await page.goto(base('unknown'));assert.equal(unknown.status(),421);
    await page.setExtraHTTPHeaders({'vendure-token':'ignored','x-forwarded-host':'desk.localhost','x-store-id':'b'});
    await page.goto(base('atelier')+'/?vendure-token=ignored');assert.ok(await page.getByText('$32.00',{exact:true}).isVisible());
    assert.equal(await page.getByText('Desk Rest',{exact:true}).count(),0);
    await page.goto(base('atelier')+'/market');
    assert.ok(await page.getByText('Eligible',{exact:true}).isVisible());
    await page.getByRole('combobox',{name:'Currency',exact:true}).selectOption('EUR');await page.getByRole('button',{name:'Check eligibility'}).click();
    assert.ok(await page.getByText('Allowed',{exact:true}).isVisible());assert.ok(await page.getByText('Ineligible',{exact:true}).isVisible());
    await page.getByRole('combobox',{name:'Market',exact:true}).selectOption('sample-east');await page.getByRole('button').click();
    assert.ok(await page.getByText('Browse only',{exact:true}).isVisible());
    assert.ok(await page.getByText('Closed',{exact:true}).isVisible());
    await page.screenshot({path:'docs/evidence/market.png',fullPage:true});
    console.log('PASS market preview: USD fixture eligible, EUR quote-only, East browse-only, checkout closed');
    console.log('PASS host-only sessions persist, replay on another host replaced, unknown host 421, supplied channel ignored');
}finally{await chrome.close();}

