const test=require('node:test');
const assert=require('node:assert/strict');
const {attachPaymentElement,loadSandboxPaymentElement}=require('../apps/storefront/app/checkout/stripe-element.ts');

function fixture(authStatus) {
    const trace=[];
    const capture=(name,value)=>trace.push([name,value]);
    const element={on(name,handler){assert.equal(name,'ready');handler();},mount(target){capture('mount',target);},destroy(){}};
    const elements={create(kind){capture('element',kind);return element;},async submit(){return {};}};
    const stripe={
        elements(options){capture('options',options);return elements;},
        async createConfirmationToken(value){assert.equal(value.elements,elements);return {confirmationToken:{id:'ctoken_fixture'}};},
        async handleNextAction(input){capture('action',input.clientSecret);return {paymentIntent:{status:authStatus}};},
    };
    return {stripe,trace};
}

test('Payment Element uses the confirmed USD amount, manual capture, and server re-confirmation after Stripe action',async()=>{
    const {stripe,trace}=fixture('requires_confirmation');
    const element=attachPaymentElement(stripe,{},4056,()=>{});
    const calls=[];
    const result=await element.submit(async input=>{
        calls.push(input);
        return input.round===1?{status:'REQUIRES_ACTION',clientSecret:'simulated-client-secret'}:{status:'REQUIRES_CAPTURE'};
    });
    assert.deepEqual(trace[0],['options',{mode:'payment',amount:4056,currency:'usd',captureMethod:'manual',allowedPaymentMethodTypes:['card']}]);
    assert.deepEqual(calls,[{round:1,confirmationToken:'ctoken_fixture'},{round:2}]);
    assert.equal(result.status,'REQUIRES_CAPTURE');
});

test('incomplete authentication never re-confirms and live publishable keys stop before SDK loading',async()=>{
    const {stripe}=fixture('requires_action');
    const element=attachPaymentElement(stripe,{},4056,()=>{});
    let calls=0;
    assert.equal((await element.submit(async()=>{calls++;return {status:'REQUIRES_ACTION',clientSecret:'simulated-client-secret'};})).status,
        'REQUIRES_ACTION');
    assert.equal(calls,1);
    await assert.rejects(loadSandboxPaymentElement('pk_live_fixture',{},4056,()=>{}),/Test payment setup/);
});
