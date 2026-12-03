// Run on stdin inside the sandbox Commerce container, after the three checkout cases.
const {Client} = require('pg');
const Stripe = require('stripe');
const {parseStubUrl, sandboxEnabled} = require('./dist/commerce/plugins/local-payment/payment-runtime');

function check(condition, label) {
    if (!condition) throw new Error('Mismatch: ' + label);
}

async function main() {
    const [partial, full3ds, decline, ...extra] = process.argv.slice(2);
    const ids = [partial, full3ds, decline];
    check(!extra.length && ids.every(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) && new Set(ids).size === 3, 'three distinct attempt IDs required');
    check(sandboxEnabled(), 'sandbox configuration');
    const stub = parseStubUrl(process.env.STRIPE_API_BASE_URL);
    check(!stub || (stub.host === 'stripe-stub' && process.env.STRIPE_ACCOUNT_ID === 'acct_stubfixture01'), 'rehearsal endpoint');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
        maxNetworkRetries: 0, timeout: 15000, telemetry: false,
        ...(stub ? {host:stub.host, port:stub.port, protocol:stub.protocol} : {}),
    });
    const account = await stripe.accounts.retrieve(null);
    check(account.id === process.env.STRIPE_ACCOUNT_ID, 'Stripe account');
    const db = new Client({host:'db', user:'commerce', database:'commerce_p1_sandbox', password:process.env.DB_PASSWORD});
    const receipt = async (intentId, eventType, refundId = null) => {
        const result = await db.query(`SELECT 1 FROM stripe_webhook_receipt
            WHERE environment='local' AND account=$1 AND "intentId"=$2 AND "eventType"=$3
              AND "refundId" IS NOT DISTINCT FROM $4 AND state='PROCESSED' LIMIT 1`,
        [account.id, intentId, eventType, refundId]);
        check(result.rowCount === 1, 'processed webhook ' + eventType);
    };
    await db.connect();
    try {
        await db.query('BEGIN READ ONLY');
        const orderIds = new Set();
        for (const id of ids) {
            const {rows:[a]} = await db.query(`SELECT a.*, h."releasedAt", p.amount AS paid, p.state AS "paymentState",
                p."transactionId", p."orderId" AS "paidOrder", o."currencyCode" AS "orderCurrency",
                o."subTotalWithTax" + coalesce(o."shippingWithTax",0) AS "orderTotal"
                FROM local_payment_attempt a JOIN inventory_hold h ON h."quoteVersion"=a."quoteVersion"
                JOIN "order" o ON o.id=a."orderId" LEFT JOIN payment p ON p.id=a."paymentId" WHERE a.id=$1`, [id]);
            check(a && a.channel === 'fixture-a' && a.environment === 'local' && a.account === account.id &&
                a.currency === 'USD' && a.orderCurrency === 'USD' && a.amountMinor === 4056, 'order, account and USD 40.56 quote');
            orderIds.add(a.orderId);
            const pi = await stripe.paymentIntents.retrieve(a.intentId, {expand:['latest_charge']});
            check(pi.id === a.intentId && pi.livemode === false && pi.amount === 4056 && pi.currency === 'usd' &&
                pi.metadata.localPaymentAttemptId === id && pi.metadata.quoteVersion === a.quoteVersion &&
                pi.metadata.orderId === String(a.orderId) && pi.metadata.channel === a.channel &&
                pi.confirmation_method === 'automatic' && pi.capture_method === 'manual' &&
                pi.payment_method_types.length === 1 && pi.payment_method_types[0] === 'card', 'bound card PaymentIntent');
            if (id === decline) {
                check(a.state === 'CANCELED' && a.releasedAt && !a.paymentId && pi.status === 'canceled' && pi.amount_received === 0,
                    'decline, cancellation, stock release and zero captured');
                await receipt(pi.id, 'payment_intent.payment_failed');
                console.log('Decline | USD 0.00 captured | …' + pi.id.slice(-6));
                continue;
            }
            check(a.state === 'SETTLED' && a.orderTotal === 4056 && a.paidOrder === a.orderId && a.paid === 4056 && a.paymentState === 'Settled' &&
                a.transactionId === pi.id && pi.status === 'succeeded' && pi.amount_received === 4056, 'captured and settled');
            await receipt(pi.id, 'payment_intent.succeeded');
            if (id === full3ds) {
                await receipt(pi.id, 'payment_intent.requires_action');
                const confirms = await db.query(`SELECT round, "completedAt" FROM local_payment_operation
                    WHERE "attemptId"=$1 AND kind='CONFIRM'`, [id]);
                check(confirms.rowCount === 1 && confirms.rows[0].round === 1 && confirms.rows[0].completedAt,
                    'one completed server confirmation for 3DS');
                if (!stub) check(pi.latest_charge?.payment_method_details?.card?.three_d_secure?.result === 'authenticated', 'authenticated Stripe charge');
            }
            const expected = id === partial ? [500,500,3056] : [4056];
            const {rows} = await db.query(`SELECT q.*, r.total, r."transactionId", r.state AS "nativeState"
                FROM refund r LEFT JOIN local_refund_request q ON q."refundId"=r.id WHERE r."paymentId"=$1
                ORDER BY q."createdAt", r.id`, [a.paymentId]);
            const remote = await stripe.refunds.list({payment_intent:pi.id, limit:100});
            check(!remote.has_more && remote.data.length === expected.length && rows.length === expected.length, 'exact refund count');
            const remoteById = new Map(remote.data.map(item => [item.id,item]));
            const suffixes = [];
            for (const [i, r] of rows.entries()) {
                const ref = remoteById.get(r.providerRefundId);
                check(ref && r.attemptId === id && r.orderId === a.orderId && r.paymentId === a.paymentId &&
                    r.account === account.id && r.currency === 'USD' && r.intentId === pi.id && r.nativeState === 'Settled' &&
                    r.state === 'SETTLED' && r.total === expected[i] && r.amountMinor === r.total &&
                    r.transactionId === ref.id && ref.amount === r.total && ref.status === 'succeeded' &&
                    ref.currency === 'usd' && ref.payment_intent === pi.id && ref.metadata.localRefundRequestId === r.id &&
                    ref.metadata.operationKey === r.operationKey, 'refund amount, state and ID at both providers');
                await receipt(pi.id, 'refund.created', ref.id);
                remoteById.delete(ref.id);
                suffixes.push('…' + ref.id.slice(-6));
            }
            console.log('USD 40.56 | …' + pi.id.slice(-6) + ' | refunded cents ' + expected.join('+') + ' | ' + suffixes.join(', '));
        }
        check(orderIds.size === 3, 'distinct orders');
    } finally {
        await db.end();
    }
    console.log(stub ? 'PASS M1-15 local rehearsal reconciliation (Stripe stub)' : 'PASS M1-15 Stripe Sandbox payment and refund reconciliation');
}

main().catch(error => {
    console.error(error.message?.startsWith('Mismatch: ') ? error.message : 'Reconciliation failed during database or provider lookup');
    process.exitCode = 1;
});
