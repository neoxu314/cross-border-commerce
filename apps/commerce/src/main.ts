import { bootstrap, bootstrapWorker, generateMigration, runMigrations } from '@vendure/core';
import { Client } from 'pg';
import { config, database } from './config';
import { seed } from './seed';

async function main() {
    const role = process.argv[2];
    if (role === 'api') { await bootstrap(config); return; }
    if (role === 'worker') {
        const worker = await bootstrapWorker(config);
        await worker.startJobQueue();
        await worker.startHealthCheckServer({ port: 4321, hostname: config.apiOptions.hostname });
        return;
    }
    if (role === 'generate' && database.host === '127.0.0.1') {
        await generateMigration(config, { name: 'VendureBaseline', outputDir: 'apps/commerce/src/migrations' });
        return;
    }
    if (role !== 'migrate' && role !== 'seed') throw new Error('Unknown role');
    const lock = new Client(database);
    await lock.connect();
    try {
        await lock.query('SELECT pg_advisory_lock(81311, 1)');
        console.log('Migration lock acquired');
        if (role === 'migrate') {
            let drift = false;
            const applied = await runMigrations(config, { onDiagnostic: () => { drift = true; } });
            if (drift || process.exitCode) throw new Error('Migration failed or schema drift detected');
            console.log('Applied migrations:', applied.length);
        }
        const app = await bootstrap({ ...config, apiOptions: { ...config.apiOptions, hostname: '127.0.0.1', port: 0 } });
        try { await seed(app); } finally { await app.close(); }
    } finally { await lock.end(); }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Startup failed'); process.exitCode = 1; });
