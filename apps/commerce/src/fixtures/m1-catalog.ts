import {CurrencyCode} from '@vendure/core';

// Versioned synthetic procurement input for M1. Use integer USD cents throughout.
export const m1Catalog = {
    channel: 'fixture-a',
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
