"""Run the checkout verification or start a detached, isolated local demo."""
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
args = sys.argv[1:]
demo_project = 'commerce-m1-08-demo'
if args == ['--stop-demo']:
    subprocess.run([str(root/'scripts/docker'), 'compose', '-p', demo_project, 'stop'],
                   cwd=root, check=True, timeout=60)
    sys.exit(0)
if args not in ([], ['--demo']):
    sys.exit('Usage: python3 -u tests/m1-08-browser.py [--demo | --stop-demo]')

demo = args == ['--demo']
env = {**os.environ, 'PAYMENT_MODE': 'mock', 'DB_NAME': 'commerce_p1_mock'}
project = demo_project if demo else 'commerce-checkout-browser-' + uuid.uuid4().hex[:10]
if demo:
    port = 4312
else:
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]

with tempfile.TemporaryDirectory() as folder:
    override = pathlib.Path(folder)/'compose.yaml'
    override.write_text('services:\n  storefront:\n'
                        f'    ports: !override ["127.0.0.1:{port}:4310"]\n'
                        f'    environment: {{STOREFRONT_PUBLIC_PORT: "{port}"}}\n')
    base = [str(root/'scripts/docker'), 'compose', '-p', project, '-f', str(root/'compose.yaml'), '-f', str(override)]
    try:
        subprocess.run(base+['up', '-d', '--wait'], cwd=root, env=env, check=True, timeout=150)
        if demo:
            print(f'Checkout demo: http://atelier.localhost:{port}/products/field-tee', flush=True)
        else:
            subprocess.run(['node', 'tests/m1-08-browser.mjs'], cwd=root, check=True,
                           env={**env, 'CHECKOUT_TEST_PORT':str(port), 'CHECKOUT_TEST_PROJECT':project}, timeout=150)
    finally:
        if not demo:
            subprocess.run(base+['down', '-v', '--remove-orphans'], cwd=root, env=env, check=True, timeout=120)

if not demo:
    print('PASS M1-08 browser verification completed and temporary services were cleaned up', flush=True)
