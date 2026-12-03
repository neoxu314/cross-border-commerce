import {deskCatalog,localCatalog} from '../../fixtures/m1-catalog';
import {fixtureAccount} from '../market/policy';

const allowedStubHosts=new Set(['127.0.0.1','localhost','stripe-stub']);
const allowedStripeKeys=new Set([
    'STRIPE_SECRET_KEY',
    'STRIPE_PUBLISHABLE_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_ACCOUNT_ID',
    'STRIPE_API_BASE_URL',
]);

const skTestPattern=/^sk_test_[A-Za-z0-9]{16,200}$/;
const pkTestPattern=/^pk_test_[A-Za-z0-9]{16,200}$/;
const whsecPattern=/^whsec_[A-Za-z0-9]{16,200}$/;
const acctPattern=/^acct_[A-Za-z0-9]{4,40}$/;

export function parseStubUrl(raw:string|undefined):{host:string; port:number; protocol:'http'}|null {
    if(!raw) return null;
    let parsed:URL;
    try {
        parsed=new URL(raw);
    } catch {
        return null;
    }
    if(parsed.protocol!=='http:' || !allowedStubHosts.has(parsed.hostname)) return null;
    if(!/^[1-9]\d{0,4}$/.test(parsed.port)) return null;
    const port=Number(parsed.port);
    if(!Number.isSafeInteger(port) || port<1 || port>65535) return null;
    if(parsed.username || parsed.password || parsed.pathname!=='/' || parsed.search || parsed.hash) return null;
    return {host:parsed.hostname,port,protocol:'http'};
}

export function mockEnabled():boolean {
    return process.env.APP_ENV==='local' && process.env.PAYMENT_MODE==='mock' &&
        process.env.DB_HOST==='db' && process.env.DB_NAME==='commerce_p1_mock';
}

export function sandboxEnabled():boolean {
    if(process.env.APP_ENV!=='local' || process.env.PAYMENT_MODE!=='sandbox' ||
        process.env.DB_HOST!=='db' || process.env.DB_NAME!=='commerce_p1_sandbox') {
        return false;
    }
    if(!skTestPattern.test(process.env.STRIPE_SECRET_KEY ?? '') ||
        !pkTestPattern.test(process.env.STRIPE_PUBLISHABLE_KEY ?? '') ||
        !whsecPattern.test(process.env.STRIPE_WEBHOOK_SECRET ?? '') ||
        !acctPattern.test(process.env.STRIPE_ACCOUNT_ID ?? '')) {
        return false;
    }
    if(process.env.STRIPE_API_BASE_URL && !parseStubUrl(process.env.STRIPE_API_BASE_URL)) {
        return false;
    }
    if(process.env.LOCAL_WEBHOOK_SECRET || process.env.LOCAL_PAYMENT_WORKER || process.env.LOCAL_REFUND_WORKER) {
        return false;
    }
    for(const key of Object.keys(process.env)) {
        if(key.startsWith('STRIPE_') && !allowedStripeKeys.has(key)) return false;
    }
    return true;
}

export function paymentEnabled():boolean {
    return mockEnabled() || sandboxEnabled();
}

export function newPaymentsAllowed(channel:string):boolean {
    return paymentEnabled() && Boolean(localCatalog(channel)) &&
        (channel!==deskCatalog.channel || process.env.LOCAL_B_PAYMENT==='enabled');
}

export function activePaymentAccount():string {
    return sandboxEnabled() ? process.env.STRIPE_ACCOUNT_ID! : fixtureAccount;
}

export function sandboxPublishableKey():string|null {
    return sandboxEnabled() ? process.env.STRIPE_PUBLISHABLE_KEY! : null;
}

export function activeWebhookSecret():string|undefined {
    if(sandboxEnabled()) return process.env.STRIPE_WEBHOOK_SECRET!;
    if(mockEnabled() && process.env.LOCAL_WEBHOOK_SECRET) return process.env.LOCAL_WEBHOOK_SECRET;
    return undefined;
}

export function paymentWorkerActive():boolean {
    return sandboxEnabled() || (mockEnabled() && process.env.LOCAL_PAYMENT_WORKER==='1');
}

export function refundWorkerActive():boolean {
    return sandboxEnabled() || (paymentWorkerActive() && mockEnabled() && process.env.LOCAL_REFUND_WORKER==='1');
}

function hasStripeEnv():boolean {
    return Object.entries(process.env).some(([key,value])=>
        key.startsWith('STRIPE_') && (!allowedStripeKeys.has(key) || Boolean(value)));
}

export function validatePaymentEnvironment():boolean {
    if(process.env.APP_ENV!=='local') return false;
    if(!['','a','ab'].includes(process.env.LOCAL_SEED_SITES??'') ||
        !['','enabled','stopped'].includes(process.env.LOCAL_B_PAYMENT??'')) return false;
    const mailPort=process.env.LOCAL_TEST_MAIL_PORT;
    if(mailPort && (!paymentEnabled() || !/^\d{4,5}$/.test(mailPort) || Number(mailPort)<1024 || Number(mailPort)>65535)) return false;
    if(Object.keys(process.env).some(k=>k.startsWith('NEXT_PUBLIC_'))) return false;
    if(!['db','127.0.0.1'].includes(process.env.DB_HOST ?? '')) return false;
    if(!/^commerce_p1(?:_[a-z0-9_]+)?$/.test(process.env.DB_NAME ?? '')) return false;

    const mode=process.env.PAYMENT_MODE;
    if(mode==='off') {
        return !hasStripeEnv() &&
            !process.env.LOCAL_WEBHOOK_SECRET &&
            !process.env.LOCAL_PAYMENT_WORKER &&
            !process.env.LOCAL_REFUND_WORKER;
    }
    if(mode==='mock') {
        if(!mockEnabled()) return false;
        if(hasStripeEnv()) return false;
        if(process.env.LOCAL_WEBHOOK_SECRET && !/^[a-f0-9]{64}$/.test(process.env.LOCAL_WEBHOOK_SECRET)) return false;
        if(process.env.LOCAL_PAYMENT_WORKER && process.env.LOCAL_PAYMENT_WORKER!=='1') return false;
        if(process.env.LOCAL_REFUND_WORKER &&
            (process.env.LOCAL_REFUND_WORKER!=='1' || process.env.LOCAL_PAYMENT_WORKER!=='1')) {
            return false;
        }
        return true;
    }
    if(mode==='sandbox') {
        return sandboxEnabled();
    }
    return false;
}
