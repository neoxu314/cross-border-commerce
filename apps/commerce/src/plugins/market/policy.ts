import {deskCatalog,m1Catalog} from '../../fixtures/m1-catalog';
// Versioned synthetic fixtures. No provider credentials or financial operations are registered.
export const policyVersion = 'p1.2026-12-01.1';
export const fixtureAccount = 'local-sandbox-fixture';
export const fixtureRoute = 'synthetic-standard';
export const markets = [
    { code:'sample-west', name:'West sample market', mode:'sandboxEnabled', channels:['fixture-a'], quoteCurrencies:['USD','EUR'] },
    { code:'sample-desk-west', name:'Desk west sample market', mode:'sandboxEnabled', channels:[deskCatalog.channel], quoteCurrencies:['USD'] },
    { code:'sample-east', name:'East sample market', mode:'browseOnly', channels:['fixture-a','fixture-b'], quoteCurrencies:['USD','EUR'] },
];
export function localWestMarket(channel:string) {
    return channel===deskCatalog.channel?'sample-desk-west':'sample-west';
}
const sandboxApprovals = [m1Catalog,deskCatalog].map(({channel,sku})=>({
    channel, market:localWestMarket(channel), sku, route:fixtureRoute, environment:'local',
    account:fixtureAccount, method:'card', currency:'USD', version:policyVersion,
    validFrom:Date.parse('2026-12-01T00:00:00+08:00'), validUntil:Date.parse('2030-01-01T00:00:00Z'),
}));
export interface Selection {
    environment:string; channel:string; market:string; currency:string; method:string; account:string;
    version:string; sku:string; route:string;
}
export function evaluate(input:Selection, now=Date.now()) {
    const market=markets.find(m=>m.code===input.market && m.channels.includes(input.channel));
    const quoteAllowed=Boolean(market?.quoteCurrencies.includes(input.currency));
    const approval = quoteAllowed && market?.mode==='sandboxEnabled' ? sandboxApprovals.find(p=>
        p.channel===input.channel && p.market===input.market && p.sku===input.sku && p.route===input.route &&
        p.environment===input.environment && p.account===input.account && p.method===input.method &&
        p.currency===input.currency && p.version===input.version && now>=p.validFrom && now<p.validUntil) : undefined;
    return {policyVersion, market: market?.name ?? 'Unavailable market', mode:market?.mode ?? 'unavailable',
        quoteAllowed, sandboxEligible:!!approval, sandboxValidUntil:approval?.validUntil??null, paymentEnabled:false,
        reason:approval?'LOCAL_FIXTURE_ONLY':market?.mode==='browseOnly'?'BROWSE_ONLY':'COMBINATION_CLOSED'};
}

