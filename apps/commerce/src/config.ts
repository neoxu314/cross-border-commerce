import 'reflect-metadata';
import { DashboardPlugin } from '@vendure/dashboard/plugin';
import {localAdminPaymentRules,localShopRules,requireChannel} from './shop-boundary';
import {LocalMarketPlugin} from './plugins/market/plugin';
import {GuestCartPlugin} from './plugins/guest-cart/plugin';
import {LocalQuotePlugin} from './plugins/local-quote/plugin';
import {LocalInventoryPlugin,releaseExpiredInventory} from './plugins/local-inventory/plugin';
import {LocalPaymentPlugin} from './plugins/local-payment/plugin';
import {controlledRefundProcess,nativePaymentEligibility,nativePaymentHandler} from './plugins/local-payment/native-payment';
import {paymentWorkerActive,refundWorkerActive,validatePaymentEnvironment} from './plugins/local-payment/payment-runtime';
import {reconcileLocalPayments} from './plugins/local-payment/payment-worker';
import {requestLocalRefund} from './plugins/local-payment/refund-records';
import {reconcileLocalRefunds} from './plugins/local-payment/refund-worker';
import {readStripeWebhookBody,stripeWebhookPath} from './plugins/local-payment/stripe-webhook';
import {inventoryAllocationStrategy,inventoryOrderProcess} from './plugins/local-inventory/inventory-order-process';
import {FixtureTaxZone} from './plugins/local-quote/tax-zone';
import {deliveryChecker,LocalGuestOrders} from './plugins/guest-cart/cart-scope';
import {OrderScopedGuestCheckout} from './plugins/guest-cart/guest-checkout';
import {GuestOrderAccess} from './plugins/guest-cart/order-access';
import path from 'node:path';
import { defaultOrderProcess,defaultRefundProcess,DefaultJobQueuePlugin,DefaultSchedulerPlugin,DefaultSearchPlugin,VendureConfig } from '@vendure/core';

export function secret(name: string): string {
    const value = process.env[name];
    if (!value || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid local setting ' + name);
    return value;
}

if (!validatePaymentEnvironment()) {
    throw new Error('Invalid P1 environment');
}
process.env.VENDURE_DISABLE_TELEMETRY = 'true';
const hostname = process.env.DB_HOST === 'db' ? '0.0.0.0' : '127.0.0.1';
export const database = {
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: 'commerce',
    password: secret('DB_PASSWORD'), database: process.env.DB_NAME,
};
export const config: VendureConfig = {
    apiOptions: { hostname, port: 4320, adminApiPath: 'admin-api', shopApiPath: 'shop-api', cors: false,
        shopApiValidationRules:[localShopRules],adminApiValidationRules:[localAdminPaymentRules],
        middleware:[
            {route:'shop-api',handler:requireChannel},
            {route:'/'+stripeWebhookPath,handler:readStripeWebhookBody,beforeListen:true},
        ] },
    authOptions: { tokenMethod: 'bearer', superadminCredentials: { identifier: 'local-owner', password: secret('ADMIN_PASSWORD') },
        requireVerification: true, customPermissions: [requestLocalRefund] },
    dbConnectionOptions: { type: 'postgres', ...database, username: database.user,
        // Vendure's query error logger includes bound parameters, including serialized job contexts.
        logging:['warn','schema','migration'],
        synchronize: false, migrationsRun: false, migrations: [path.join(__dirname, 'migrations', '*.js')] },
    paymentOptions: {
        paymentMethodHandlers:[nativePaymentHandler],
        paymentMethodEligibilityCheckers:[nativePaymentEligibility],
        refundProcess:[controlledRefundProcess,defaultRefundProcess],
    },
    orderOptions: {
        process:[inventoryOrderProcess,defaultOrderProcess],
        stockAllocationStrategy:inventoryAllocationStrategy,
        orderByCodeAccessStrategy: new GuestOrderAccess(),
        activeOrderStrategy: new LocalGuestOrders(),
        guestCheckoutStrategy: new OrderScopedGuestCheckout(secret('GUEST_CONTACT_KEY')),
    },
    schedulerOptions:{
        tasks:[
            releaseExpiredInventory,
            ...(paymentWorkerActive()?[reconcileLocalPayments]:[]),
            ...(refundWorkerActive()?[reconcileLocalRefunds]:[]),
        ],
        runTasksInWorkerOnly:true,
    },
    taxOptions: {taxZoneStrategy:new FixtureTaxZone()},
    shippingOptions: {shippingEligibilityCheckers:[deliveryChecker]},
    customFields: {Order:[
        {name:'guestcontact',type:'text',internal:true,nullable:true},
        {name:'guestcontactdigest',type:'text',internal:true,nullable:true},
    ]},
    plugins: [DashboardPlugin.init({route: 'dashboard', appDir: path.resolve('dist/dashboard')}), LocalMarketPlugin,
        GuestCartPlugin,LocalQuotePlugin,LocalInventoryPlugin,LocalPaymentPlugin,DefaultSchedulerPlugin.init(),
        DefaultJobQueuePlugin.init({useDatabaseForBuffer:true}),DefaultSearchPlugin.init({indexStockStatus:true})],
};

