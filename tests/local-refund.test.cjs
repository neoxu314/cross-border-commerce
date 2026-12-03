const test=require('node:test');
const assert=require('node:assert/strict');
const {
    buildRefundRequestDigest,
    computeRefundCapacity,
    matchesRefundFact,
    normalizeRefundLines,
    parseUsdMinor,
    refundOperationKey,
}=require('../dist/commerce/plugins/local-payment/refund-records');
const {matchesIntent}=require('../dist/commerce/plugins/local-payment/payment-records');

test('computeRefundCapacity counts a linked native Pending refund and LocalRefundRequest only once',()=>{
    const capacity=computeRefundCapacity(
        4056,
        [{id:101,state:'Pending',total:500}],
        [{id:'req-1',refundId:101,amountMinor:500,state:'PENDING'}],
    );
    assert.deepEqual(capacity,{
        capturedMinor:4056,
        settledMinor:0,
        pendingMinor:500,
        refundableMinor:3556,
    });
});

test('computeRefundCapacity distinguishes equal-amount partial refunds, settled refunds, and failed releases',()=>{
    const twoPending=computeRefundCapacity(
        4056,
        [{id:101,state:'Pending',total:500},{id:102,state:'Pending',total:500}],
        [
            {id:'req-1',refundId:101,amountMinor:500,state:'PENDING'},
            {id:'req-2',refundId:102,amountMinor:500,state:'SUBMITTED'},
        ],
    );
    assert.deepEqual(twoPending,{
        capturedMinor:4056,
        settledMinor:0,
        pendingMinor:1000,
        refundableMinor:3056,
    });

    const mixed=computeRefundCapacity(
        4056,
        [
            {id:201,state:'Settled',total:1000},
            {id:202,state:'Pending',total:500},
            {id:203,state:'Failed',total:500},
        ],
        [
            {id:'req-a',refundId:201,amountMinor:1000,state:'SETTLED'},
            {id:'req-b',refundId:202,amountMinor:500,state:'PENDING'},
            {id:'req-c',refundId:203,amountMinor:500,state:'FAILED'},
        ],
    );
    assert.deepEqual(mixed,{
        capturedMinor:4056,
        settledMinor:1000,
        pendingMinor:500,
        refundableMinor:2556,
    });

    const conservative=computeRefundCapacity(
        4056,
        [{id:301,state:'Failed',total:500}],
        [{id:'req-review',refundId:301,amountMinor:500,state:'REVIEW_REQUIRED'}],
    );
    assert.deepEqual(conservative,{
        capturedMinor:4056,
        settledMinor:0,
        pendingMinor:500,
        refundableMinor:3556,
    });
});

test('computeRefundCapacity rejects linked amount mismatches and over-allocation',()=>{
    assert.throws(()=>computeRefundCapacity(
        4056,
        [{id:101,state:'Pending',total:600}],
        [{id:'req-1',refundId:101,amountMinor:500,state:'PENDING'}],
    ),/mismatch/);
    assert.throws(()=>computeRefundCapacity(
        1000,
        [{id:101,state:'Settled',total:600},{id:102,state:'Pending',total:500}],
        [],
    ),/over-allocated/);
});

test('parseUsdMinor parses exact USD minor units and rejects invalid or overflowing decimals',()=>{
    assert.equal(parseUsdMinor('5'),500);
    assert.equal(parseUsdMinor('5.0'),500);
    assert.equal(parseUsdMinor('40.56'),4056);
    assert.equal(parseUsdMinor('0.01'),1);
    assert.equal(parseUsdMinor('0'),0);
    assert.equal(parseUsdMinor('0.00'),0);
    assert.equal(parseUsdMinor('1.234'),null);
    assert.equal(parseUsdMinor('-1'),null);
    assert.equal(parseUsdMinor(''),null);
    assert.equal(parseUsdMinor('abc'),null);
    assert.equal(parseUsdMinor('99999999999'),null);
});

test('buildRefundRequestDigest and refundOperationKey are deterministic and sensitive to parameter changes',()=>{
    const linesA=normalizeRefundLines([{orderLineId:'2',quantity:1},{orderLineId:'1',quantity:2}]);
    const linesB=normalizeRefundLines([{orderLineId:'1',quantity:2},{orderLineId:'2',quantity:1}]);
    assert.deepEqual(linesA,linesB);

    const d1=buildRefundRequestDigest({
        orderId:10,paymentId:20,amountMinor:500,currency:'USD',shippingMinor:0,reason:'Damaged',lines:linesA,
    });
    const d2=buildRefundRequestDigest({
        orderId:'10',paymentId:'20',amountMinor:500,currency:'USD',shippingMinor:0,reason:'Damaged',lines:linesB,
    });
    const d3=buildRefundRequestDigest({
        orderId:10,paymentId:20,amountMinor:501,currency:'USD',shippingMinor:0,reason:'Damaged',lines:linesA,
    });
    assert.equal(d1,d2);
    assert.notEqual(d1,d3);
    assert.equal(refundOperationKey('abc-123'),'m1-refund-abc-123');
    assert.throws(()=>normalizeRefundLines([{orderLineId:'1',quantity:1},{orderLineId:'1',quantity:1}]),/Duplicate/);
    assert.throws(()=>normalizeRefundLines([{orderLineId:'1',quantity:0}]),/positive integer/);
});

test('matchesRefundFact validates provider refund shape, amount, currency, account, and metadata bindings',()=>{
    const request={
        id:'00000000-0000-4000-8000-000000000001',
        operationKey:'m1-refund-00000000-0000-4000-8000-000000000001',
        intentId:'mock_pi_00000000-0000-4000-8000-000000000099',
        amountMinor:500,
        account:'local-sandbox-fixture',
        providerRefundId:null,
    };
    const valid={
        id:'re_mock00000000000040008000000000000001',
        object:'refund',
        payment_intent:request.intentId,
        amount:500,
        currency:'usd',
        livemode:false,
        account:'local-sandbox-fixture',
        status:'succeeded',
        failure_reason:null,
        metadata:{
            localRefundRequestId:request.id,
            operationKey:request.operationKey,
        },
    };
    assert.equal(matchesRefundFact(request,valid),true);
    assert.equal(matchesRefundFact({...request,providerRefundId:valid.id},valid),true);
    assert.equal(matchesRefundFact({...request,providerRefundId:'re_other'},valid),false);
    assert.equal(matchesRefundFact(request,{...valid,id:'pi_wrongprefix'}),false);
    assert.equal(matchesRefundFact(request,{...valid,amount:501}),false);
    assert.equal(matchesRefundFact(request,{...valid,currency:'eur'}),false);
    assert.equal(matchesRefundFact(request,{...valid,livemode:true}),false);
    assert.equal(matchesRefundFact(request,{...valid,account:'acct_other'}),false);
    assert.equal(matchesRefundFact(request,{...valid,payment_intent:'mock_pi_other'}),false);
    assert.equal(matchesRefundFact(request,{...valid,metadata:{...valid.metadata,operationKey:'other'}}),false);
    assert.equal(matchesRefundFact(request,{...valid,metadata:{...valid.metadata,localRefundRequestId:'other'}}),false);
});

test('matchesIntent validates sandbox pi_ IDs and quoteVersion binding',()=>{
    const attempt={
        id:'00000000-0000-4000-8000-000000000010',
        intentId:null,
        quoteVersion:'a'.repeat(64),
        amountMinor:4056,
        account:'acct_sandboxfixture01',
    };
    const fact={
        id:'pi_stub000000000001',
        attemptId:attempt.id,
        quoteVersion:attempt.quoteVersion,
        amount:4056,
        currency:'usd',
        livemode:false,
        account:'acct_sandboxfixture01',
        confirmation_method:'manual',
        capture_method:'manual',
        payment_method_types:['card'],
        status:'requires_payment_method',
    };
    assert.equal(matchesIntent(attempt,fact),true);
    assert.equal(matchesIntent(attempt,{...fact,confirmation_method:'automatic'}),true);
    assert.equal(matchesIntent(attempt,{...fact,confirmation_method:'automatic',capture_method:'automatic'}),false);
    assert.equal(matchesIntent(attempt,{...fact,confirmation_method:'unsupported'}),false);
    assert.equal(matchesIntent(attempt,{...fact,id:'mock_pi_'+attempt.id}),false);
    assert.equal(matchesIntent(attempt,{...fact,quoteVersion:'b'.repeat(64)}),false);
    assert.equal(matchesIntent({...attempt,intentId:'pi_stub000000000001'},fact),true);
    assert.equal(matchesIntent({...attempt,intentId:'pi_other'},fact),false);
});
