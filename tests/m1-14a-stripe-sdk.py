"""Run the M1-14A SDK suite or M1-15 checkout rehearsal with an isolated Stripe HTTP stub."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import uuid

if sys.argv[1:] not in ([], ['--m1-15']):
    sys.exit('Usage: m1-14a-stripe-sdk.py [--m1-15]')
rehearsal = sys.argv[1:] == ['--m1-15']

root = Path(__file__).resolve().parents[1]
project = 'commerce-stripe-sdk-' + uuid.uuid4().hex[:10]


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


shop_port = free_port()
stub_port = free_port()
while stub_port == shop_port:
    stub_port = free_port()

admin_port = free_port()
while admin_port in (shop_port, stub_port):
    admin_port = free_port()

sk_test = 'sk_test_stub' + uuid.uuid4().hex
pk_test = 'pk_test_stub' + uuid.uuid4().hex
whsec = 'whsec_stub' + uuid.uuid4().hex
account_id = 'acct_stubfixture01'

environment = {
    **os.environ,
    'PAYMENT_MODE': 'sandbox',
    'DB_NAME': 'commerce_p1_sandbox',
    'LOCAL_WEBHOOK_SECRET': '',
    'LOCAL_PAYMENT_WORKER': '',
    'LOCAL_REFUND_WORKER': '',
    'STRIPE_SECRET_KEY': sk_test,
    'STRIPE_PUBLISHABLE_KEY': pk_test,
    'STRIPE_WEBHOOK_SECRET': whsec,
    'STRIPE_ACCOUNT_ID': account_id,
    'STRIPE_API_BASE_URL': 'http://stripe-stub:4399',
    'SANDBOX_TEST_PROJECT': project,
    'SANDBOX_SHOP_PORT': str(shop_port),
    'M1_15_ADMIN_PORT': str(admin_port),
    'M1_15_SHOP_PORT': str(shop_port),
    'SANDBOX_STUB_PORT': str(stub_port),
}

sdk_script = (root / 'tests/m1-14a-stripe-sdk.cjs').read_text()

with tempfile.TemporaryDirectory() as folder:
    override = Path(folder) / 'compose.yaml'
    override.write_text(
        'services:\n'
        '  stripe-stub:\n'
        '    image: node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530\n'
        '    networks: [private, entry]\n'
        f'    ports: ["127.0.0.1:{stub_port}:4399"]\n'
        '    volumes:\n'
        f'      - "{root / "tests/m1-14a-stripe-stub.mjs"}:/stub.mjs:ro"\n'
        '    environment:\n'
        f'      STRIPE_SECRET_KEY: "{sk_test}"\n'
        f'      STRIPE_ACCOUNT_ID: "{account_id}"\n'
        '      STUB_PORT: "4399"\n'
        '    command: ["node", "/stub.mjs"]\n'
        '    healthcheck:\n'
        '      test: ["CMD", "node", "-e", "fetch(\'http://127.0.0.1:4399/health\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]\n'
        '      interval: 2s\n'
        '      timeout: 3s\n'
        '      retries: 15\n'
        '  commerce:\n'
        '    environment: {STRIPE_API_BASE_URL: "http://stripe-stub:4399"}\n'
        '    depends_on:\n'
        '      stripe-stub: {condition: service_healthy}\n'
        '  worker:\n'
        '    environment: {STRIPE_API_BASE_URL: "http://stripe-stub:4399"}\n'
        '    depends_on:\n'
        '      stripe-stub: {condition: service_healthy}\n'
        '  storefront:\n'
        f'    ports: !override ["127.0.0.1:{shop_port}:4310"]\n'
        f'    environment: {{STOREFRONT_PUBLIC_PORT: "{shop_port}"}}\n'
    )
    compose = [
        str(root / 'scripts/docker'), 'compose', '-p', project,
        '-f', str(root / 'compose.yaml'),
        *(['-f', str(root / 'compose.m1-15.yaml'), '--profile', 'dashboard'] if rehearsal else []),
        '-f', str(override),
    ]

    def run(*args, script=None, capture=False):
        return subprocess.run(compose + list(args), cwd=root, env=environment, input=script,
                              capture_output=capture, text=True, check=True, timeout=180)

    try:
        run('up', '-d', '--wait')
        if rehearsal:
            subprocess.run(['node', 'tests/m1-15-rehearsal.mjs'], cwd=root, env=environment,
                           check=True, timeout=240)
        else:
            run('exec', '-T', 'commerce', 'node', script=sdk_script)
            subprocess.run(['node', 'tests/m1-14a-storefront-sandbox.mjs'], cwd=root, env=environment,
                           check=True, timeout=180)
        logs = run('logs', '--no-color', capture=True)
        combined = logs.stdout + logs.stderr
        if sk_test in combined or whsec in combined or '_secret_' in combined:
            raise RuntimeError('Unexpected Stripe secret or client_secret found in test runtime logs')
        print('PASS ephemeral Stripe secret, webhook secret and client_secret are absent from test runtime logs', flush=True)
    finally:
        run('down', '-v', '--remove-orphans')

if rehearsal:
    print('PASS M1-15 offline rehearsal verified and temporary project cleaned up', flush=True)
else:
    print('PASS M1-14A stripe-node sandbox wiring verified against local stub and cleaned up', flush=True)
