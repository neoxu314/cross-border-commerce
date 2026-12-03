import {CurrencyCode,type RequestContextService,type User} from '@vendure/core';

// Versioned synthetic procurement input for M1. Use integer USD cents throughout.
export const m1Catalog = {
    channel: 'fixture-a',
    brand: 'Alder Studio',
    host: 'atelier.localhost',
    name: 'Field Tee',
    slug: 'field-tee',
    sku: 'FIX-TEE',
    currency: CurrencyCode.USD,
    priceMinor: 3200,
    stockLocation: 'Fixture stock A',
    openingStock: 12,
    unitCost: {
        amountMinor: 1100,
        currency: CurrencyCode.USD,
        source: 'synthetic:field-tee:procurement:v1',
    },
} as const;

export const deskCatalog = {
    channel: 'fixture-b',
    brand: 'Form Desk',
    host: 'desk.localhost',
    name: 'Desk Rest',
    slug: 'desk-rest',
    sku: 'FIX-DESK',
    currency: CurrencyCode.USD,
    priceMinor: 1800,
    stockLocation: 'Fixture stock B',
    openingStock: 12,
    unitCost: {
        amountMinor: 650,
        currency: CurrencyCode.USD,
        source: 'synthetic:desk-rest:procurement:v1',
    },
} as const;

export const localCatalogs = {A:m1Catalog,B:deskCatalog} as const;

export function localCatalog(channel:string) {
    return Object.values(localCatalogs).find(fixture=>fixture.channel===channel);
}

export async function localSalesContexts(contexts:RequestContextService,user?:User) {
    const result=[];
    for(const key of ['A','B'] as const) {
        if(key==='B' && process.env.LOCAL_SEED_SITES==='a') continue;
        const fixture=localCatalogs[key];
        const ctx=await contexts.create({apiType:user?'admin':'shop',channelOrToken:process.env['CHANNEL_'+key],user});
        if(ctx.channel.code!==fixture.channel || ctx.currencyCode!==fixture.currency) {
            throw Error('Local sales context does not match the configured channel');
        }
        result.push(ctx);
    }
    return result;
}
