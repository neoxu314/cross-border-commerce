const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');

test('API and worker configuration rejects live modes and provider credentials', () => {
  const emptyStripe = {
    STRIPE_SECRET_KEY: '',
    STRIPE_PUBLISHABLE_KEY: '',
    STRIPE_WEBHOOK_SECRET: '',
    STRIPE_ACCOUNT_ID: '',
    STRIPE_API_BASE_URL: '',
  };
  for (const okOverride of [emptyStripe, {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1_mock',...emptyStripe}]) {
    const ok = spawnSync(process.execPath,['--env-file=.env','-e',"require('./dist/commerce/config')"],{
      env:{...process.env,...okOverride}, encoding:'utf8'});
    assert.equal(ok.status,0,ok.stderr);
  }
  for (const override of [{APP_ENV:'production'}, {PAYMENT_MODE:'live'}, {STRIPE_SECRET_KEY:'synthetic'}, {STRIPE_EXTRA:''},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1'},
    {PAYMENT_MODE:'off',LOCAL_WEBHOOK_SECRET:'0'.repeat(64)},
    {PAYMENT_MODE:'off',LOCAL_PAYMENT_WORKER:'1'},
    {PAYMENT_MODE:'off',LOCAL_REFUND_WORKER:'1'},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1_mock',LOCAL_PAYMENT_WORKER:'invalid'},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1_mock',LOCAL_REFUND_WORKER:'1'},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1_mock',LOCAL_PAYMENT_WORKER:'1',LOCAL_REFUND_WORKER:'invalid'},
    {PAYMENT_MODE:'mock',DB_HOST:'db',DB_NAME:'commerce_p1_mock',LOCAL_WEBHOOK_SECRET:'invalid'}]) {
    const result = spawnSync(process.execPath,['--env-file=.env','-e',"require('./dist/commerce/config')"],{
      env:{...process.env,...override}, encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/Invalid P1 environment/);
  }
});

test('sandbox mode accepts valid test credentials and rejects live keys, missing fields, or remote URLs', () => {
  const validSandbox = {
    APP_ENV: 'local',
    PAYMENT_MODE: 'sandbox',
    DB_HOST: 'db',
    DB_NAME: 'commerce_p1_sandbox',
    STRIPE_SECRET_KEY: 'sk_test_0123456789abcdef0123456789abcdef',
    STRIPE_PUBLISHABLE_KEY: 'pk_test_0123456789abcdef0123456789abcdef',
    STRIPE_WEBHOOK_SECRET: 'whsec_0123456789abcdef0123456789abcdef',
    STRIPE_ACCOUNT_ID: 'acct_1234567890abcdef',
    STRIPE_API_BASE_URL: 'http://stripe-stub:4399',
  };
  const ok = spawnSync(process.execPath,['--env-file=.env','-e',"require('./dist/commerce/config')"],{
    env:{...process.env,...validSandbox}, encoding:'utf8'});
  assert.equal(ok.status,0,ok.stderr);

  for (const override of [
    {DB_NAME:'commerce_p1_mock'},
    {STRIPE_SECRET_KEY:'sk_live_0123456789abcdef0123456789abcdef'},
    {STRIPE_SECRET_KEY:'rk_live_0123456789abcdef0123456789abcdef'},
    {STRIPE_PUBLISHABLE_KEY:'pk_live_0123456789abcdef0123456789abcdef'},
    {STRIPE_WEBHOOK_SECRET:''},
    {STRIPE_ACCOUNT_ID:'invalid_account'},
    {STRIPE_API_BASE_URL:'https://api.stripe.com'},
    {STRIPE_API_BASE_URL:'http://example.invalid:4399'},
    {LOCAL_WEBHOOK_SECRET:'0'.repeat(64)},
    {NEXT_PUBLIC_STRIPE_KEY:'pk_test_0123456789abcdef0123456789abcdef'},
  ]) {
    const result = spawnSync(process.execPath,['--env-file=.env','-e',"require('./dist/commerce/config')"],{
      env:{...process.env,...validSandbox,...override}, encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/Invalid P1 environment/);
  }
});

