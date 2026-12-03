import {randomBytes} from 'node:crypto';
import {CountryService,Customer,CustomerService,LanguageCode,ShippingMethodService,TransactionalConnection,
    defaultShippingCalculator,manualFulfillmentHandler,type RequestContext} from '@vendure/core';
import type {INestApplicationContext} from '@nestjs/common';
import {deliveryChecker} from '../plugins/guest-cart/cart-scope';
import {quoteFixture} from './m1-quote';

export async function seedM1Delivery(app:INestApplicationContext,ctx:RequestContext) {
    const country=app.get(CountryService);
    const en=LanguageCode.en;
    if (!(await country.findAll(ctx,{filter:{code:{eq:'US'}}})).items.length) {
        await country.create(ctx,{code:'US',enabled:true,translations:[{languageCode:en,name:'United States (test)'}]});
    }
    const shipping=app.get(ShippingMethodService);
    const [method]= (await shipping.findAll(ctx,{filter:{code:{eq:quoteFixture.routeCode}}})).items;
    const calculator={
        code:defaultShippingCalculator.code,
        arguments:[{name:'rate',value:String(quoteFixture.shippingMinor)},{name:'includesTax',value:'exclude'},{name:'taxRate',value:'0'}],
    };
    const translations=[{languageCode:en,name:'Standard test delivery',description:'Synthetic route for local checkout testing.'}];
    const delivery=method ?? await shipping.create(ctx,{
            code:quoteFixture.routeCode,
            fulfillmentHandler:manualFulfillmentHandler.code,
            checker:{code:deliveryChecker.code,arguments:[]},
            calculator,
            translations,
        });
    if (method && method.calculator.code===calculator.code && calculator.arguments.some(arg=>!method.calculator.args.some(saved=>saved.name===arg.name && saved.value===arg.value))) {
        await shipping.update(ctx,{id:method.id,calculator,translations});
    }

    // One verified fixture gives the same-email path a real account to protect.
    await app.get(TransactionalConnection).withTransaction(ctx,async tx=>{
        const customers=app.get(CustomerService);
        const emailAddress='registered-shopper@example.invalid';
        if ((await customers.findAll(tx,{filter:{emailAddress:{eq:emailAddress}}})).totalItems) return;
        const existing=await customers.create(tx,{emailAddress,firstName:'Registered',lastName:'Fixture'},
            randomBytes(24).toString('hex'));
        if (!(existing instanceof Customer)) throw Error('Registered shopper fixture could not be created');
        await customers.createAddress(tx,existing.id,{
            fullName:'Registered Fixture',streetLine1:'9 Saved Fixture Lane',city:'Testville',
            province:'CA',postalCode:'90002',countryCode:'US',defaultShippingAddress:true,
        });
    });
    return delivery;
}
