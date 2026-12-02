"""Run buyer and staff acceptance or keep a separate loopback demo running."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import uuid

root = Path(__file__).resolve().parents[1]
args = sys.argv[1:]
demo_project = 'commerce-m1-12-demo'
if args not in ([], ['--demo'], ['--stop-demo']):
    sys.exit('Usage: python3 -u tests/m1-12-order-result.py [--demo | --stop-demo]')


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


demo = bool(args)
project = demo_project if demo else 'commerce-order-result-' + uuid.uuid4().hex[:10]
shop_port, admin_port = (4314, 4315) if demo else (free_port(), free_port())
while admin_port == shop_port:
    admin_port = free_port()
environment = {**os.environ, 'PAYMENT_MODE': 'mock', 'DB_NAME': 'commerce_p1_mock',
               'LOCAL_PAYMENT_WORKER': '1', 'ORDER_TEST_PROJECT': project,
               'ORDER_TEST_SHOP_PORT': str(shop_port), 'ORDER_TEST_ADMIN_PORT': str(admin_port)}

with tempfile.TemporaryDirectory() as folder:
    override = Path(folder) / 'compose.yaml'
    override.write_text('services:\n  storefront:\n'
                        f'    ports: !override ["127.0.0.1:{shop_port}:4310"]\n'
                        f'    environment: {{STOREFRONT_PUBLIC_PORT: "{shop_port}"}}\n'
                        '  dashboard:\n'
                        f'    ports: !override ["127.0.0.1:{admin_port}:4311"]\n'
                        f'    environment: {{DASHBOARD_PUBLIC_PORT: "{admin_port}"}}\n'
                        '    healthcheck:\n'
                        '      test: ["CMD", "node", "-e", "require(\'http\').get({port:4311,host:\'127.0.0.1\','
                        f'path:\'/dashboard/\',headers:{{host:\'127.0.0.1:{admin_port}\'}}}},'
                        'r=>process.exit(r.statusCode===200?0:1)).on(\'error\',()=>process.exit(1))"]\n')
    compose = [str(root/'scripts/docker'), 'compose', '-p', project, '-f', str(root/'compose.yaml'),
               '-f', str(override), '--profile', 'dashboard']
    if args == ['--stop-demo']:
        subprocess.run(compose + ['stop'], cwd=root, env=environment, check=True, timeout=90)
    else:
        try:
            subprocess.run(compose + ['up', '-d', '--wait'], cwd=root, env=environment, check=True, timeout=150)
            if demo:
                print(f'Local payment demo: http://atelier.localhost:{shop_port}/products/field-tee')
                print(f'Dashboard: http://127.0.0.1:{admin_port}/dashboard/orders')
            else:
                subprocess.run(['node', 'tests/m1-12-order-result.mjs'], cwd=root, env=environment,
                               check=True, timeout=180)
        finally:
            if not demo:
                subprocess.run(compose + ['down', '-v', '--remove-orphans'], cwd=root,
                               env=environment, check=True, timeout=120)

if not demo:
    print('PASS M1-12 browser verification completed and temporary services were cleaned up', flush=True)
