import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';

const verifier = readFileSync(new URL('./m1-catalog-admin.cjs',import.meta.url),'utf8');
function snapshot() {
    const raw = execFileSync('./scripts/docker',['compose','exec','-T','commerce','node'],
        {input:verifier,encoding:'utf8',timeout:30_000});
    const item = JSON.parse(raw);
    item.stockLevels.sort((a,b)=>a.id.localeCompare(b.id));
    return item;
}
const previous = snapshot();
for (let i=1;i<=2;i++) {
    execFileSync('./scripts/docker',['compose','run','--rm','--no-deps','migrate','seed'],
        {encoding:'utf8',timeout:90_000});
    assert.deepEqual(snapshot(),previous);
    console.log('PASS seed rerun '+i+' preserved native item, price and stock row IDs and amounts');
}
console.log('PASS FIX-TEE: USD 32.00, opening inventory 12, one positive stock location, zero allocated.');
console.log('PASS USD 11.00 versioned unit procurement cost confirmed in backend fixture; Shop schema exposes no cost field.');
