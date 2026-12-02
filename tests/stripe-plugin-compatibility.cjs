// Isolated component test of the published plugin. Only npm pack uses the registry.
// Stripe requests use the SDK's in-memory fetch transport. No app, DB or account is configured.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash, randomBytes} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Stripe = require('stripe');

const project = path.resolve(__dirname, '..');
const expectedSha512 = 'rNAQzVOICGLVYtlR/kDpqMZ5N+J+qOe9F5Efg1q8vJBik/0mOTcWs5jOltIXjVlTBXcsEIss0L9eAWxwc7QEIg==';

// Exercise the published webhook controller with a Vendure-shaped order repository.
async function checkRedelivery(Controller, options, methods, service, ctx, order, secret) {
    const {Order} = require('@vendure/core');
    const payment = {id:1, state:'Authorized', transactionId:'pi_fixture', metadata:{}};
    let settlements = 0;
    let cancellations = 0;
    let stockReleases = 0;
    const orders = {
        findOneByCode:async()=>order,
        settlePayment:async()=>{ settlements++; payment.state='Settled'; return payment; },
        cancelPayment:async()=>{ cancellations++; payment.state='Cancelled'; return payment; },
        cancelOrder:async()=>{ stockReleases++; return order; },
    };
    const connection = {
        rawConnection:{options:{type:'postgres'}},
        withTransaction:async(context, action)=>action(context),
        getRepository:(_context, type)=>type===Order ? {findOne:async()=>order} :
            {findOne:async()=>payment, save:async()=>payment},
    };
    const controller = new Controller(options,methods,orders,service,{create:async()=>ctx},connection,{});
    async function deliver(type) {
        const object = {id:payment.transactionId, metadata:{
            orderId:order.id, orderCode:order.code, channelToken:ctx.channel.token, languageCode:ctx.languageCode,
        }};
        const payload = JSON.stringify({object:'event', type, data:{object}});
        const signature = Stripe.webhooks.generateTestHeaderString({payload,secret});
        const response = {
            headersSent:false, code:0,
            status(code) { this.code=code; return this; },
            send() { this.headersSent=true; },
        };
        const rawBody = Buffer.from(payload);
        await controller.webhook(signature,{body:rawBody,rawBody},response);
        assert.equal(response.code,200);
    }
    await deliver('payment_intent.succeeded');
    await deliver('payment_intent.succeeded');
    assert.equal(settlements,1);
    console.log('PASS a signed success redelivery settles a previously authorized payment only once');
    payment.state='Authorized';
    await deliver('payment_intent.canceled');
    assert.deepEqual([cancellations, stockReleases],[1,0]);
    console.log('GAP expired authorization cancels the payment and leaves stock release to the merchant');
}

async function compare(folder) {
    const [artifact] = JSON.parse(execFileSync('npm', ['pack', '@vendure-community/stripe-plugin@2.0.0',
        '--registry=https://registry.npmjs.org', '--prefer-offline', '--ignore-scripts', '--json',
        '--pack-destination', folder], {encoding:'utf8', cwd:project}));
    const archive = path.join(folder, artifact.filename);
    assert.equal(createHash('sha512').update(fs.readFileSync(archive)).digest('base64'), expectedSha512);
    execFileSync('tar', ['-xzf', archive, '-C', folder]);

    // These package-internal classes are used by this version-specific test only.
    const lib = path.join(folder, 'package', 'lib');
    const {StripePlugin} = require(lib);
    const {StripeService} = require(path.join(lib, 'stripe.service'));
    const {StripeResolver} = require(path.join(lib, 'stripe.resolver'));
    const {stripePaymentMethodHandler:handler} = require(path.join(lib, 'stripe.handler'));
    const creates = [];
    const refunds = new Map();
    const intent = {id:'pi_fixture', client_secret:'fixture-only', status:'requires_payment_method'};
    let captureStatus = 'succeeded';
    const options = {captureMethod:'manual', httpClient:Stripe.createFetchHttpClient(async (url, init) => {
        const route = new URL(url).pathname;
        const key = new Headers(init.headers).get('idempotency-key');
        const body = new URLSearchParams(init.body);
        let result;
        if (init.method === 'POST' && route === '/v1/payment_intents') {
            creates.push({key, amount:body.get('amount'), currency:body.get('currency'), capture:body.get('capture_method')});
            result = intent;
        } else if (init.method === 'GET' && route === '/v1/payment_intents/pi_fixture') {
            result = intent;
        } else if (init.method === 'POST' && route === '/v1/payment_intents/pi_fixture/capture') {
            result = {...intent, status:captureStatus};
        } else if (init.method === 'POST' && route === '/v1/refunds') {
            assert.equal(body.get('amount'), '500');
            assert.equal(body.get('payment_intent'), intent.id);
            assert.ok(key, 'SDK supplies a retry key per request');
            if (!refunds.has(key)) refunds.set(key, {id:'re_fixture'+refunds.size, status:'succeeded'});
            result = refunds.get(key);
        } else {
            throw Error('Unexpected simulated request: '+route);
        }
        return Response.json(result);
    })};
    StripePlugin.init(options);
    const secret = randomBytes(32).toString('hex');
    const method = {code:'stripe', handler:{code:'stripe', args:[
        {name:'apiKey', value:'offline-fixture'}, {name:'webhookSecret', value:secret},
    ]}};
    const methods = {findAll:async()=>({items:[method]}), getEligiblePaymentMethods:async()=>[method]};
    const service = new StripeService(options, undefined, methods, undefined, {systemOptions:{}});
    await handler.init({get:()=>service});
    const ctx = {channel:{token:'channel-fixture'}, languageCode:'en', authorizedAsOwnerOnly:true};
    const order = {id:1, code:'ORDER-FIXTURE', currencyCode:'USD', totalWithTax:4056, shippingAddress:{postalCode:'90001'}};
    const resolver = new StripeResolver(service, {getActiveOrder:async()=>order});

    await resolver.createStripePaymentIntent(ctx);
    await resolver.createStripePaymentIntent(ctx);
    assert.deepEqual(creates[0], {key:'ORDER-FIXTURE_4056', amount:'4056', currency:'usd', capture:'manual'});
    assert.deepEqual(creates[1], creates[0]);
    console.log('PASS plugin 2.0.0 sends USD 40.56 with manual capture and a stable key on retry');

    order.shippingAddress = {postalCode:'90002'};
    await resolver.createStripePaymentIntent(ctx);
    assert.equal(creates[2].key, creates[0].key);
    console.log('GAP different address/quote at the same total uses the previous create key');

    const payload = JSON.stringify({id:'evt_fixture', object:'event', data:{object:intent}});
    const signature = Stripe.webhooks.generateTestHeaderString({payload, secret});
    assert.equal((await service.constructEventForChannel(ctx, Buffer.from(payload), signature)).id,'evt_fixture');
    await assert.rejects(service.constructEventForChannel(ctx, Buffer.from(payload+' '), signature));
    console.log('PASS published plugin verifies a signed payload and rejects changed bytes with the Stripe SDK');

    const payment = {transactionId:intent.id};
    assert.deepEqual(await handler.settlePayment(ctx,order,payment,[],method), {success:true});
    captureStatus = 'processing';
    assert.deepEqual(await handler.settlePayment(ctx,order,payment,[],method), {success:true});
    console.log('GAP the handler accepts a processing capture as successful; our order must wait for received funds');

    const {StripeController} = require(path.join(lib,'stripe.controller'));
    await checkRedelivery(StripeController,options,methods,service,ctx,order,secret);

    const input = {paymentId:1, reason:'requested_by_customer'};
    const first = await handler.createRefund(ctx,input,500,order,payment,[],method);
    const second = await handler.createRefund(ctx,input,500,order,payment,[],method);
    assert.equal(refunds.size,2);
    assert.equal(first.state,'Settled');
    assert.equal(second.state,'Settled');
    assert.deepEqual([first.transactionId, second.transactionId],[intent.id,intent.id]);
    console.log('PASS two equal partial refunds can be submitted independently');
    console.log('GAP neither Vendure refund result carries its individual provider refund ID');

    // Lose the application response after the provider accepted the first request, then replay it.
    await handler.createRefund(ctx,input,500,order,payment,[],method);
    assert.equal(refunds.size,3);
    console.log('GAP application replay sends a fresh key and creates a third simulated refund');
}

async function main() {
    const scratch = path.join(project,'.local');
    fs.mkdirSync(scratch,{recursive:true});
    const folder = fs.mkdtempSync(path.join(scratch,'stripe-plugin-check-'));
    try {
        await compare(folder);
    } finally {
        fs.rmSync(folder,{recursive:true,force:true});
    }
}
main().catch(error=>{console.error(error.message); process.exitCode=1;});
