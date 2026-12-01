import { defineConfig } from 'vite';
import { vendureDashboardPlugin } from '@vendure/dashboard/vite';
import { fileURLToPath } from 'node:url';

// Vite introspects the Vendure configuration offline. The compiler receives
// placeholder runtime settings and never receives the installation's .env.
Object.assign(process.env, {
    APP_ENV: 'local',
    PAYMENT_MODE: 'off',
    DB_HOST: '127.0.0.1',
    DB_PORT: '5448',
    DB_NAME: 'commerce_p1',
    DB_PASSWORD: '0'.repeat(64),
    ADMIN_PASSWORD: '0'.repeat(64),
    GUEST_CONTACT_KEY: '0'.repeat(64),
});

export default defineConfig({
    base: '/dashboard/',
    build: { outDir: fileURLToPath(new URL('../../dist/dashboard', import.meta.url)) },
    plugins: [vendureDashboardPlugin({
        vendureConfigPath: new URL('./src/config.ts', import.meta.url),
        vendureConfigExport: 'config',
        api: {host: 'auto', port: 'auto', adminApiPath: 'admin-api'},
        gqlOutputPath: './node_modules/.cache/commerce-dashboard-gql',
    })],
});
