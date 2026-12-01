const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
test('storefront rejects admin imports, including erased type-only imports and secrets',async()=>{
    const {checkSource}=await import('../apps/storefront/check-boundary.mjs');
    const file=path.resolve('apps/storefront/app/fixture.ts');
    for(const code of ["import type {Foo} from '../../../packages/contracts/admin/generated';","import '@vendure/core';","const s=process.env.ADMIN_PASSWORD;","const s=import(variable);"]) {
        assert.throws(()=>checkSource(file,code));
    }
});
test('site registration and host-bound guest cookies fail closed',async()=>{
    const {sites,validateSites}=await import('../apps/storefront/sites.mjs');
    const {seal,unseal}=await import('../apps/storefront/session.mjs');
    const [a,b]=sites;
    for(const patch of [{host:a.host},{channel:a.channel},{template:'unknown'},{image:''}]) assert.throws(()=>validateSites([a,{...b,...patch}]));
    const key='cd'.repeat(32);
    const cookie=seal(a,'sample',key);
    assert.equal(unseal(a,cookie,key),'sample');
    assert.equal(unseal(b,cookie,key),undefined);
    assert.equal(unseal(a,cookie,'ab'.repeat(32)),undefined);
});
