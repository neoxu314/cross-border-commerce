const test=require('node:test');
const assert=require('node:assert/strict');
const {calculateFixtureAmounts}=require('../dist/commerce/plugins/local-quote/amounts');
const {completeAddress,routeCovers,knownTax}=require('../dist/commerce/fixtures/m1-quote');

test('mock quote uses one USD tax line and one flat delivery fee',()=>{
    assert.deepEqual(calculateFixtureAmounts(3200,1),{items:3200,tax:256,delivery:600,total:4056});
    assert.deepEqual(calculateFixtureAmounts(3200,2),{items:6400,tax:512,delivery:600,total:7512});
    assert.deepEqual(calculateFixtureAmounts(1007,3),{items:3021,tax:242,delivery:600,total:3863});
});

test('mock quote rejects non-integer, negative, zero and PostgreSQL money overflow',()=>{
    for(const [price,qty] of [[10.2,1],[-1,1],[0,1],[3200,0],[3200,1.5],[2_147_483_647,2]]) {
        assert.equal(calculateFixtureAmounts(price,qty),undefined);
    }
});

test('a route, a covered tax postcode, and a complete address are independently checked',()=>{
    const address={fullName:'Guest Fixture',streetLine1:'1 Fixture Way',city:'Testville',province:'CA',postalCode:'90001',countryCode:'US'};
    assert.equal(completeAddress(address),true);
    assert.equal(completeAddress({...address,streetLine1:' '}),false);
    assert.equal(routeCovers({...address,postalCode:'94105'}),false);
    assert.equal(routeCovers({...address,postalCode:'90003'}),true);
    assert.equal(knownTax({...address,postalCode:'90003'}),false);
    assert.equal(knownTax({...address,postalCode:'90002-1234'}),true);
});
