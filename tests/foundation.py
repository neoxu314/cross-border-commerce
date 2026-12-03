"""AT-12. Uses a unique Compose project and removes only its own temporary volumes."""
import concurrent.futures
import json
import pathlib
import subprocess
import tempfile
import time
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-p1-test-' + uuid.uuid4().hex[:10]
base = [str(root/'scripts/docker'), 'compose', '-p', project, '-f', str(root/'compose.yaml')]

def execute(args, check=True):
    result = subprocess.run(args, cwd=root, capture_output=True, text=True, timeout=180)
    if check and result.returncode:
        raise RuntimeError(f'Compose command failed ({result.returncode}): ' + result.stderr[-500:])
    return result

def compose(*args):
    return execute(base + list(args)).stdout.strip()

def sql(query):
    return compose('exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'commerce', '-d', 'commerce_p1', '-Atc', query)

def snapshot():
    return sql("""select sku from product_variant order by sku; select "stockOnHand" from stock_level order by id;
    select id,code,state,"subTotal","subTotalWithTax" from "order" order by id; select count(*) from product_variant_price""")

def check(condition, message):
    if not condition:
        raise AssertionError(message)
    print('PASS', message, flush=True)

def run():
    with tempfile.TemporaryDirectory(dir=root/'.local') as fixture:
        override = pathlib.Path(fixture)/'compose.yaml'
        override.write_text('services:\n  storefront:\n    ports: !reset []\n')
        cold = base.copy()
        cold[cold.index(project)] += '-cold'
        cold += ['-f',str(override)]
        try:
            execute(cold+['up','-d','--wait'])
            page = execute(cold+['exec','-T','storefront','node','-e',
                "require('http').get({host:'127.0.0.1',port:4310,headers:{host:'atelier.localhost'}},r=>{let s='';r.on('data',c=>s+=c).on('end',()=>console.log(r.statusCode,s.includes('Field Tee'),s.includes('$32.00')))})"])
            check(page.stdout.strip()=='200 true true', 'entire stack starts on a fresh volume and A renders USD 32.00')
        finally:
            execute(cold+['down','-v','--remove-orphans'])
    compose('up', '-d', '--wait', 'db')
    check(sql("select to_regclass('public.product') is null") == 't', 'cold volume is empty')
    old = """
    const {runMigrations} = require('@vendure/core');
    const {config} = require('./dist/commerce/config');
    config.dbConnectionOptions.migrations = ['/app/dist/commerce/migrations/*-VendureBaseline.js',
        '/app/dist/commerce/migrations/*-OrderPlacedIndex.js'];
    config.customFields.Order = [];
    config.plugins = config.plugins.filter(plugin=>!['LocalQuotePlugin','LocalInventoryPlugin','LocalPaymentPlugin','DefaultSchedulerPlugin'].includes(plugin.name));
    config.schedulerOptions.tasks = [];
    runMigrations(config).catch(()=>process.exit(1));"""
    compose('run', '--rm', '--no-deps', '--entrypoint', 'node', 'migrate', '-e', old)
    legacy_seed = """
    const {bootstrap} = require('@vendure/core');
    const {config} = require('./dist/commerce/config');
    const {seed} = require('./dist/commerce/seed');
    config.customFields.Order = [];
    config.plugins = config.plugins.filter(plugin=>!['LocalQuotePlugin','LocalInventoryPlugin','LocalPaymentPlugin','DefaultSchedulerPlugin'].includes(plugin.name));
    config.schedulerOptions.tasks = [];
    config.apiOptions.port = 0;
    bootstrap(config).then(async app=>{try { await seed(app); } finally { await app.close(); }})
      .catch(()=>process.exit(1));"""
    compose('run','--rm','--no-deps','--entrypoint','node','migrate','-e',legacy_seed)
    before = snapshot()
    check(sql('select count(*) from migrations') == '2' and '|Draft|1800|1800' in before,
          'previous structure contains a real Vendure draft worth USD 18.00')

    with tempfile.TemporaryDirectory(dir=root/'.local') as fixture:
        folder = pathlib.Path(fixture)
        fail = folder/'1796104266010-Fail.js'
        fail.write_text("exports.Fail1796104266010=class Fail1796104266010 { async up(q){await q.query('SELECT 1/0')} };")
        override = folder/'compose.json'
        override.write_text(json.dumps({'services':{'migrate':{'volumes':[str(fail)+':/app/dist/commerce/migrations/'+fail.name+':ro']}}}))
        failed = execute(base + ['-f', str(override), 'up','-d','commerce','worker'], check=False)
        check(failed.returncode != 0 and all(compose('ps','--status','running','-q',s)=='' for s in ['commerce','worker']),
              'failing SQL migration blocks both API and worker')
        check('division by zero' in compose('logs','migrate'), 'actual database exception recorded')

    previous_quote = """
    const {runMigrations} = require('@vendure/core');
    const {config} = require('./dist/commerce/config');
    config.dbConnectionOptions.migrations = ['/app/dist/commerce/migrations/*-VendureBaseline.js',
        '/app/dist/commerce/migrations/*-OrderPlacedIndex.js','/app/dist/commerce/migrations/*-GuestContact.js',
        '/app/dist/commerce/migrations/*-OrderPriceSnapshot.js'];
    config.plugins = config.plugins.filter(plugin=>!['LocalInventoryPlugin','LocalPaymentPlugin','DefaultSchedulerPlugin'].includes(plugin.name));
    config.schedulerOptions.tasks = [];
    runMigrations(config).catch(()=>process.exit(1));"""
    compose('run','--rm','--no-deps','--entrypoint','node','migrate','-e',previous_quote)
    check(snapshot() == before and sql('select count(*) from migrations')=='4' and
          sql("select to_regclass('public.inventory_hold') is null")=='t',
          'M1-05 schema preserves the existing Vendure order before the inventory migration')
    sql("""insert into order_price_snapshot ("quoteVersion","orderId",revision,fingerprint,"addressDigest",basis,"confirmedAt","expiresAt")
           select repeat('1',64),id,'legacy',repeat('2',64),repeat('3',64),'{"currency":"USD","totalMinor":"1800"}',now(),now()
           from "order" where state='Draft'""")

    previous_inventory = """
    const {runMigrations}=require('@vendure/core');
    const {config}=require('./dist/commerce/config');
    const fs=require('node:fs');
    config.dbConnectionOptions.migrations=fs.readdirSync('/app/dist/commerce/migrations')
        .filter(name=>!['-LocalPaymentAttempt.js','-PaymentCredentialExpiry.js','-StripeWebhookReceipt.js',
            '-PaymentReconciliation.js','-LocalRefundRequest.js','-MockRefundAndCorrection.js'].some(suffix=>name.endsWith(suffix)))
        .map(name=>'/app/dist/commerce/migrations/'+name);
    config.plugins=config.plugins.filter(plugin=>plugin.name!=='LocalPaymentPlugin');
    config.schedulerOptions.tasks=[];
    runMigrations(config).catch(()=>process.exit(1));"""
    compose('run','--rm','--no-deps','--entrypoint','node','migrate','-e',previous_inventory)
    check(snapshot()==before and sql('select count(*) from migrations')=='5' and
          sql("select to_regclass('public.local_payment_attempt') is null")=='t',
          'M1-06 schema and existing order are intact before the payment migration')

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        runs = [pool.submit(compose, 'run','--rm','--no-deps','migrate','migrate') for _ in range(2)]
        contended = False
        while not all(f.done() for f in runs):
            locks = sql("select count(*) filter(where granted),count(*) filter(where not granted) from pg_locks where locktype='advisory' and classid=81311 and objid=1")
            if locks == '1|1':
                contended = True
            time.sleep(0.1)
        for f in runs:
            f.result()
        check(contended, 'PostgreSQL observed exactly one lock holder and one waiting migrator')
    check(snapshot() == before and sql('select count(*) from migrations')=='11' and
          sql("select basis->>'totalMinor' from order_price_snapshot")=='1800' and
          sql('select count(*) from inventory_hold')=='0' and sql('select count(*) from local_payment_attempt')=='0' and
          sql('select count(*) from stripe_webhook_receipt')=='0' and sql('select count(*) from local_refund_request')=='0' and
          sql('select count(*) from local_mock_refund_event')=='0' and sql('select count(*) from local_refund_correction')=='0',
          'upgrade and repeated seeds preserve SKU, stock, prices, order and quote history, and initialize empty webhook, refund and correction tables')
    compose('up','-d','--wait','commerce','worker')
    compose('stop','worker')
    reindex = """(async()=>{
      async function query(query,headers={},variables={}) {
        const r=await fetch('http://127.0.0.1:4320/admin-api',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({query,variables})});
        const j=await r.json(); if(j.errors) throw Error('Admin operation failed');return {r,j};
      }
      const {r}=await query('mutation($p:String!){login(username:"local-owner",password:$p){__typename}}',{}, {p:process.env.ADMIN_PASSWORD});
      const {j}=await query('mutation{reindex{id}}',{authorization:'Bearer '+r.headers.get('vendure-auth-token')});
      console.log(j.data.reindex.id);
    })().catch(()=>process.exit(1))"""
    job = compose('exec','-T','commerce','node','-e',reindex)
    assert job.isdecimal()
    query = 'select state from job_record where id='+job
    check(sql(query)=='PENDING', 'search reindex remains queued with worker stopped')
    compose('start','worker')
    for _ in range(60):
        if sql(query)=='COMPLETED':
            break
        time.sleep(1)
    check(sql(query)=='COMPLETED' and int(sql('select count(*) from search_index_item'))>0,
          'same search job completes after worker restarts and produces index rows')
    compose('down')
    compose('up','-d','--wait','commerce','worker')
    check(snapshot()==before, 'full Compose stop/start preserves data and services recover')
    print('AT-12 complete')

try:
    run()
finally:
    compose('down','-v','--remove-orphans')

