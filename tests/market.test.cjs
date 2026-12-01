const test = require('node:test');
const assert = require('node:assert/strict');
const {evaluate,policyVersion,fixtureAccount,fixtureRoute}=require('../dist/commerce/plugins/market/policy');
const sample={channel:'fixture-a',market:'sample-west',currency:'USD',version:policyVersion,environment:'local',
    account:fixtureAccount,method:'card',sku:'FIX-TEE',route:fixtureRoute};
const now=Date.parse('2026-12-02T00:00:00Z');
test('USD sandbox eligibility is a local fixture with checkout closed',()=>{
    assert.deepEqual(evaluate(sample,now),{policyVersion,market:'West sample market',mode:'sandboxEnabled',
        quoteAllowed:true,sandboxEligible:true,sandboxValidUntil:Date.parse('2030-01-01'),
        paymentEnabled:false,reason:'LOCAL_FIXTURE_ONLY'});
});
for(const [key,value] of Object.entries({channel:'fixture-b',market:'unknown',currency:'EUR',environment:'live',account:'different',
    method:'bank',version:'old',sku:'FIX-DESK',route:'unknown'})) {
    test('unapproved '+key+' denied',()=>{
        const p=evaluate({...sample,[key]:value},now);
        assert.equal(p.sandboxEligible,false);assert.equal(p.paymentEnabled,false);
        if(key==='currency')assert.equal(p.quoteAllowed,true);
    });
}
test('browse-only, unsupported currency, not-yet-effective and expired fail closed',()=>{
    const p=evaluate({...sample,market:'sample-east'},now);
    assert.equal(p.quoteAllowed,true);assert.equal(p.sandboxEligible,false);assert.equal(p.mode,'browseOnly');
    assert.equal(evaluate({...sample,currency:'XXX'},now).quoteAllowed,false);
    for(const time of ['2020-01-01','2030-01-01'])assert.equal(evaluate(sample,Date.parse(time)).sandboxEligible,false);
});
