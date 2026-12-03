"""Run M1-13 backend concurrency + browser Dashboard refund verification or start a loopback demo."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import uuid

root = Path(__file__).resolve().parents[1]
args = sys.argv[1:]
demo_project = 'commerce-m1-13-demo'
if args not in ([], ['--demo'], ['--stop-demo']):
    sys.exit('Usage: python3 -u tests/m1-13-refund-request.py [--demo | --stop-demo]')


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


demo = bool(args)
project = demo_project if demo else 'commerce-refund-request-' + uuid.uuid4().hex[:10]
shop_port, admin_port = (4316, 4317) if demo else (free_port(), free_port())
while admin_port == shop_port:
    admin_port = free_port()
environment = {
    **os.environ,
    'PAYMENT_MODE': 'mock',
    'DB_NAME': 'commerce_p1_mock',
    'LOCAL_PAYMENT_WORKER': '1',
    'REFUND_TEST_PROJECT': project,
    'REFUND_TEST_SHOP_PORT': str(shop_port),
    'REFUND_TEST_ADMIN_PORT': str(admin_port),
}

with tempfile.TemporaryDirectory() as folder:
    override = Path(folder) / 'compose.yaml'
    override.write_text(
        'services:\n'
        '  storefront:\n'
        f'    ports: !override ["127.0.0.1:{shop_port}:4310"]\n'
        f'    environment: {{STOREFRONT_PUBLIC_PORT: "{shop_port}"}}\n'
        '  dashboard:\n'
        f'    ports: !override ["127.0.0.1:{admin_port}:4311"]\n'
        f'    environment: {{DASHBOARD_PUBLIC_PORT: "{admin_port}"}}\n'
        '    healthcheck:\n'
        '      test: ["CMD", "node", "-e", "require(\'http\').get({port:4311,host:\'127.0.0.1\','
        f'path:\'/dashboard/\',headers:{{host:\'127.0.0.1:{admin_port}\'}}}},'
        'r=>process.exit(r.statusCode===200?0:1)).on(\'error\',()=>process.exit(1))"]\n'
    )
    compose = [
        str(root / 'scripts/docker'), 'compose', '-p', project,
        '-f', str(root / 'compose.yaml'), '-f', str(override), '--profile', 'dashboard',
    ]
    if args == ['--stop-demo']:
        subprocess.run(compose + ['stop'], cwd=root, env=environment, check=True, timeout=90)
    else:
        try:
            subprocess.run(compose + ['up', '-d', '--wait'], cwd=root, env=environment, check=True, timeout=150)
            if demo:
                print(f'Local storefront demo: http://atelier.localhost:{shop_port}/products/field-tee')
                print(f'Dashboard orders: http://127.0.0.1:{admin_port}/dashboard/orders')
            else:
                scenario = (root / 'tests/m1-13-refund-request.cjs').read_text()
                subprocess.run(compose + ['exec', '-T', 'commerce', 'node'], cwd=root, env=environment,
                               input=scenario, text=True, check=True, timeout=180)
                subprocess.run(['node', 'tests/m1-13-refund-browser.mjs'], cwd=root, env=environment,
                               check=True, timeout=180)
        finally:
            if not demo:
                subprocess.run(compose + ['down', '-v', '--remove-orphans'], cwd=root,
                               env=environment, check=True, timeout=120)

if not demo:
    print('PASS M1-13 refund request verification completed and temporary services were cleaned up', flush=True)
