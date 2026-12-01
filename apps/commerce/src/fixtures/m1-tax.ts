import type {INestApplicationContext} from '@nestjs/common';
import {TaxRateService,ZoneService,type ID,type RequestContext} from '@vendure/core';
import {quoteFixture} from './m1-quote';

export async function seedM1Tax(app:INestApplicationContext,ctx:RequestContext,taxCategoryId:ID) {
    const zones=app.get(ZoneService);
    const existing=(await zones.findAll(ctx,{filter:{name:{eq:quoteFixture.taxZone}}})).items[0];
    const zone=existing??await zones.create(ctx,{name:quoteFixture.taxZone});
    const rates=app.get(TaxRateService);
    const [rate]=(await rates.findAll(ctx,{filter:{name:{eq:quoteFixture.taxName}}})).items;
    if (!rate) {
        await rates.create(ctx,{
            name:quoteFixture.taxName,enabled:true,value:quoteFixture.taxBasisPoints/100,
            categoryId:taxCategoryId,zoneId:zone.id,
        });
    }
}
