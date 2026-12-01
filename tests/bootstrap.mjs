import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
function reject(service,command,expected) {
    const r=spawnSync('./scripts/docker',['compose','exec','-T',service,...command],{encoding:'utf8',timeout:15000});
    assert.equal(r.error,undefined);assert.notEqual(r.status,0);assert.match(r.stderr,expected);
}
for(const [service,role] of [['commerce','api'],['worker','worker']]){
    reject(service,['env','APP_ENV=live','node','dist/commerce/main.js',role],/Invalid P1 environment/);
}
reject('storefront',['env','PAYMENT_MODE=live','node','server.mjs'],/Invalid P1 storefront environment/);
reject('storefront',['sh','-c','CHANNEL_A="$CHANNEL_B" exec node server.mjs'],/Site and channel mismatch/);
console.log('PASS API, worker and storefront reject live mode; swapped backend channel blocks storefront startup');

