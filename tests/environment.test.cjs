const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');

test('API and worker configuration rejects live modes and provider credentials', () => {
  for (const override of [{APP_ENV:'production'}, {PAYMENT_MODE:'live'}, {STRIPE_SECRET_KEY:'synthetic'},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1'},
    {PAYMENT_MODE:'off',LOCAL_WEBHOOK_SECRET:'0'.repeat(64)},
    {PAYMENT_MODE:'off',LOCAL_PAYMENT_WORKER:'1'},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1_mock',LOCAL_PAYMENT_WORKER:'invalid'},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1_mock',LOCAL_WEBHOOK_SECRET:'invalid'}]) {
    const result = spawnSync(process.execPath,['--env-file=.env','-e',"require('./dist/commerce/config')"],{
      env:{...process.env,...override}, encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/Invalid P1 environment/);
  }
});

