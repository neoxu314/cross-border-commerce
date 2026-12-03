import { INestApplicationContext } from '@nestjs/common';
import { Administrator, AdministratorService, Channel, ChannelService, CollectionService, CurrencyCode, FacetService, FacetValueService, GlobalSettingsService,
    LanguageCode, OrderService, Permission, ProductService, ProductVariant, ProductVariantService, RequestContextService, Role, RoleService, ShippingMethodService,
    StockLocation, StockLocationService, TaxCategoryService, TransactionalConnection, User, ZoneService } from '@vendure/core';
import { secret } from './config';
import { localCatalogs } from './fixtures/m1-catalog';
import { seedM1Delivery } from './fixtures/m1-delivery';
import { seedM1Tax } from './fixtures/m1-tax';
import { seedNativePaymentMethod } from './plugins/local-payment/native-payment';
import { paymentWorkerActive } from './plugins/local-payment/payment-runtime';
import { refundOperatorPassword, requestLocalRefund } from './plugins/local-payment/refund-records';

export async function seed(app: INestApplicationContext) {
    const db = app.get(TransactionalConnection);
    const contexts = app.get(RequestContextService);
    const owner = () => db.rawConnection.getRepository(User).findOneOrFail({
        where: {identifier: 'local-owner'}, relations: {roles: {channels: true}},
    });
    const root = await contexts.create({apiType: 'admin', user: await owner()});
    const channels = app.get(ChannelService);
    const products = app.get(ProductService);
    const variants = app.get(ProductVariantService);
    const zones = app.get(ZoneService);
    const taxes = app.get(TaxCategoryService);
    const en = LanguageCode.en;
    await app.get(GlobalSettingsService).updateSettings(root, {availableLanguages: [en, LanguageCode.fr]});
    const tax = (await taxes.findAll(root)).items[0] ?? await taxes.create(root, {name: 'Fixture goods', isDefault: true});
    const collections = app.get(CollectionService);
    collections.setApplyAllFiltersOnProductUpdates(false);
    const contextsBySite = [];
    for (const key of ['A', 'B'] as const) {
        if(key==='B' && process.env.LOCAL_SEED_SITES==='a') continue;
        const fixture = localCatalogs[key];
        const code = fixture.channel;
        const zoneName = 'Synthetic region ' + key;
        const zone = (await zones.findAll(root)).items.find(item => item.name === zoneName) ?? await zones.create(root,{name: zoneName});
        if (key === 'A' && !root.channel.defaultTaxZone) {
            await channels.update(root, {id: root.channelId, defaultTaxZoneId: zone.id, defaultShippingZoneId: zone.id});
        }
        let channel = await db.getRepository(root, Channel).findOneBy({code});
        if (!channel) {
            const created = await channels.create(root, {code, token: secret('CHANNEL_' + key), defaultLanguageCode: en,
                availableLanguageCodes: key === 'A' ? [en] : [en, LanguageCode.fr], defaultCurrencyCode: fixture.currency,
                availableCurrencyCodes: [CurrencyCode.USD, CurrencyCode.EUR], pricesIncludeTax: false, trackInventory: true,
                defaultTaxZoneId: zone.id, defaultShippingZoneId: zone.id});
            if (!(created instanceof Channel)) throw new Error('Channel seed failed: ' + created.message);
            channel = created;
        }
        if (channel.token !== secret('CHANNEL_' + key)) throw new Error('Channel configuration mismatch');
        const ctx = await contexts.create({apiType: 'admin', channelOrToken: channel.token, user: await owner()});
        const warehouseName = fixture.stockLocation;
        const warehouse = await db.getRepository(root, StockLocation).findOneBy({name: warehouseName}) ??
            await app.get(StockLocationService).create(ctx, {name: warehouseName});
        const roleCode = 'catalog-reader-' + key;
        const role = await db.getRepository(root, Role).findOneBy({code:roleCode}) ??
            await app.get(RoleService).create(ctx, {code: roleCode, description:'Local acceptance reader', permissions:[Permission.ReadCatalog,Permission.ReadOrder],channelIds:[channel.id]});
        const emailAddress = 'reader-' + key.toLowerCase() + '@example.invalid';
        if (!await db.getRepository(root, Administrator).findOneBy({emailAddress})) {
            await app.get(AdministratorService).create(ctx, {emailAddress,firstName:'Fixture',lastName:key,
                password:secret('OPERATOR_' + key),roleIds:[role.id]});
        }
        const refundRoleCode = 'refund-operator-' + key;
        const refundRole = await db.getRepository(root, Role).findOneBy({code:refundRoleCode}) ??
            await app.get(RoleService).create(ctx, {code: refundRoleCode, description:'Controlled local refund operator',
                permissions:[Permission.ReadOrder,requestLocalRefund.Permission],channelIds:[channel.id]});
        const refundEmail = 'refund-' + key.toLowerCase() + '@example.invalid';
        if (!await db.getRepository(root, Administrator).findOneBy({emailAddress:refundEmail})) {
            await app.get(AdministratorService).create(ctx, {emailAddress:refundEmail,firstName:'Refund',lastName:key,
                password:refundOperatorPassword(key),roleIds:[refundRole.id]});
        }
        contextsBySite.push({ctx, channel, warehouse, fixture});
    }
    const [a,b] = contextsBySite;
    if (paymentWorkerActive()) await seedNativePaymentMethod(app,a.ctx,b?.channel.id);
    const delivery=await seedM1Delivery(app,a.ctx);
    if(b && !(await app.get(ShippingMethodService).findOne(b.ctx,delivery.id))) {
        await app.get(ShippingMethodService).assignShippingMethodsToChannel(a.ctx,{shippingMethodIds:[delivery.id],channelId:b.channel.id});
    }
    await seedM1Tax(app,a.ctx,tax.id);
    const facets = app.get(FacetService);
    const facetValues = app.get(FacetValueService);
    for (const [site, specifications] of [
        [a,[['fixture-apparel-size','Size','m','M'],['fixture-apparel-fit','Fit','regular','Regular fit']]],
        [b,[['fixture-desk-dimensions','Dimensions','280-x-80-mm','280 × 80 mm'],
            ['fixture-desk-compatibility','Compatibility','compact-keyboard','Compact keyboards']]],
    ] as const) {
        if(!site) continue;
        const {name,slug,sku,priceMinor,openingStock}=site.fixture;
        const {product, variant} = await db.withTransaction(site.ctx, async tx => {
            const matches = await db.getRepository(tx, ProductVariant).find({where: {sku}});
            const existing = await products.findOneBySlug(tx, slug, ['facetValues']);
            if (matches.length > 1 || (matches.length === 1 && matches[0].productId !== existing?.id)) {
                throw new Error('Seed SKU conflicts with an existing catalogue record: ' + sku);
            }
            const product = existing ?? await products.create(tx, {
                translations: [{languageCode:en,name,slug,description:'Synthetic local sample.'}],
            });
            const values = new Set((existing?.facetValues??[]).map(value=>value.id));
            const existingCount = values.size;
            for (const [code,label,valueCode,valueName] of specifications) {
                const facet = await facets.findByCode(tx,code,en) ?? await facets.create(tx,{
                    code,isPrivate:false,translations:[{languageCode:en,name:label}],
                });
                const value = facet.values.find(item=>item.code===valueCode) ?? await facetValues.create(tx,facet,{
                    code:valueCode,translations:[{languageCode:en,name:valueName}],
                });
                values.add(value.id);
            }
            if(values.size!==existingCount) await products.update(tx,{id:product.id,facetValueIds:[...values]});
            if (matches.length === 1) return {product, variant: matches[0]};
            const [variant] = await variants.create(tx, [{
                productId:product.id,sku,price:priceMinor,taxCategoryId:tax.id,
                translations:[{languageCode:en,name}],
                stockLevels:[{stockLocationId:site.warehouse.id,stockOnHand:openingStock}],
            }]);
            return {product, variant};
        });
        if (site === a && b && String((await products.findOneBySlug(b.ctx,slug))?.id)===String(product.id)) {
            // The earlier browse-only B fixture advertised A's tee. Withdraw just that sales-channel assignment.
            await products.removeProductsFromChannel(a.ctx,{productIds:[product.id],channelId:b.channel.id});
        }
        if (site === b) {
            await db.withTransaction(b.ctx, async tx => {
                const orders = app.get(OrderService);
                const existing = await orders.findAll(tx,{filter:{state:{eq:'Draft'}}});
                if (existing.totalItems) return;
                const draft = await orders.createDraft(tx);
                const result = await orders.addItemToOrder(tx,draft.id,variant.id,1);
                if ('errorCode' in result) throw new Error('Fixture draft rejected: ' + result.message);
            });
        }
    }
    await collections.triggerApplyFiltersJob(root);
    console.log('Fixture channels and SKUs verified');
}

