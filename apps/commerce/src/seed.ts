import { INestApplicationContext } from '@nestjs/common';
import { Administrator, AdministratorService, Channel, ChannelService, CollectionService, CurrencyCode, GlobalSettingsService,
    LanguageCode, OrderService, Permission, ProductService, ProductVariant, ProductVariantService, RequestContextService, Role, RoleService,
    StockLocation, StockLocationService, TaxCategoryService, TransactionalConnection, User, ZoneService } from '@vendure/core';
import { secret } from './config';
import { m1Catalog } from './fixtures/m1-catalog';
import { seedM1Delivery } from './fixtures/m1-delivery';
import { seedM1Tax } from './fixtures/m1-tax';
import { seedNativePaymentMethod } from './plugins/local-payment/native-payment';
import { paymentWorkerEnabled } from './plugins/local-payment/payment-worker';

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
    for (const key of ['A', 'B']) {
        const code = key === 'A' ? m1Catalog.channel : 'fixture-b';
        const zoneName = 'Synthetic region ' + key;
        const zone = (await zones.findAll(root)).items.find(item => item.name === zoneName) ?? await zones.create(root,{name: zoneName});
        if (key === 'A' && !root.channel.defaultTaxZone) {
            await channels.update(root, {id: root.channelId, defaultTaxZoneId: zone.id, defaultShippingZoneId: zone.id});
        }
        let channel = await db.getRepository(root, Channel).findOneBy({code});
        if (!channel) {
            const created = await channels.create(root, {code, token: secret('CHANNEL_' + key), defaultLanguageCode: en,
                availableLanguageCodes: key === 'A' ? [en] : [en, LanguageCode.fr], defaultCurrencyCode: key === 'A' ? m1Catalog.currency : CurrencyCode.USD,
                availableCurrencyCodes: [CurrencyCode.USD, CurrencyCode.EUR], pricesIncludeTax: false, trackInventory: true,
                defaultTaxZoneId: zone.id, defaultShippingZoneId: zone.id});
            if (!(created instanceof Channel)) throw new Error('Channel seed failed: ' + created.message);
            channel = created;
        }
        if (channel.token !== secret('CHANNEL_' + key)) throw new Error('Channel configuration mismatch');
        const ctx = await contexts.create({apiType: 'admin', channelOrToken: channel.token, user: await owner()});
        const warehouseName = key === 'A' ? m1Catalog.stockLocation : 'Fixture stock B';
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
        contextsBySite.push({ctx, channel, warehouse});
    }
    const [a,b] = contextsBySite;
    if (paymentWorkerEnabled()) await seedNativePaymentMethod(app,a.ctx);
    await seedM1Delivery(app,a.ctx);
    await seedM1Tax(app,a.ctx,tax.id);
    for (const [site, name, slug, sku, price, openingStock] of [
        [a,m1Catalog.name,m1Catalog.slug,m1Catalog.sku,m1Catalog.priceMinor,m1Catalog.openingStock],
        [b,'Desk Rest','desk-rest','FIX-DESK',1800,12],
    ] as const) {
        const {product, variant} = await db.withTransaction(site.ctx, async tx => {
            const matches = await db.getRepository(tx, ProductVariant).find({where: {sku}});
            const existing = await products.findOneBySlug(tx, slug);
            if (matches.length > 1 || (matches.length === 1 && matches[0].productId !== existing?.id)) {
                throw new Error('Seed SKU conflicts with an existing catalogue record: ' + sku);
            }
            const product = existing ?? await products.create(tx, {
                translations: [{languageCode:en,name,slug,description:'Synthetic local sample.'}],
            });
            if (matches.length === 1) return {product, variant: matches[0]};
            const [variant] = await variants.create(tx, [{
                productId:product.id,sku,price,taxCategoryId:tax.id,
                translations:[{languageCode:en,name}],
                stockLevels:[{stockLocationId:site.warehouse.id,stockOnHand:openingStock}],
            }]);
            return {product, variant};
        });
        if (site === a) {
            if (!await products.findOneBySlug(b.ctx,slug)) await products.assignProductsToChannel(await contexts.create({apiType: 'admin',channelOrToken:a.channel.token,user:await owner()}),
                {productIds:[product.id],channelId:b.channel.id,priceFactor:1});
            const other = await variants.findOne(b.ctx, variant.id);
            if (other?.price !== 4100) await variants.update(b.ctx,[{id:variant.id,price:4100}]);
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

