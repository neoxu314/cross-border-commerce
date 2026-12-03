"""Run M1-14 refund execution, webhook and polling recovery verification or start a loopback demo."""
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import uuid

root = Path(__file__).resolve().parents[1]
args = sys.argv[1:]
demo_project = 'commerce-m1-14-demo'
if args not in ([], ['--demo'], ['--stop-demo']):
    sys.exit('Usage: python3 -u tests/m1-14-refund-worker.py [--demo | --stop-demo]')


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


demo = bool(args)
project = demo_project if demo else 'commerce-refund-worker-' + uuid.uuid4().hex[:10]
shop_port, admin_port = (4318, 4319) if demo else (free_port(), free_port())
while admin_port == shop_port:
    admin_port = free_port()

webhook_secret = secrets.token_hex(32)
environment = {
    **os.environ,
    'PAYMENT_MODE': 'mock',
    'DB_NAME': 'commerce_p1_mock',
    'LOCAL_PAYMENT_WORKER': '1',
    'LOCAL_REFUND_WORKER': '1',
    'LOCAL_WEBHOOK_SECRET': webhook_secret,
    'REFUND_TEST_PROJECT': project,
    'REFUND_TEST_SHOP_PORT': str(shop_port),
    'REFUND_TEST_ADMIN_PORT': str(admin_port),
}
scenario = (root / 'tests/m1-14-refund-worker.cjs').read_text()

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

    def run(*cmd_args, script=None, stage=None, capture=False):
        cmd = compose + list(cmd_args)
        if stage is not None:
            idx = cmd.index('commerce')
            cmd = cmd[:idx] + ['-e', 'REFUND_TEST_STAGE=' + stage] + cmd[idx:]
        return subprocess.run(cmd, cwd=root, env=environment, input=script,
                              capture_output=capture, text=True, check=True, timeout=180)

    if args == ['--stop-demo']:
        run('stop')
    else:
        try:
            run('up', '-d', '--wait')
            if demo:
                print(f'Local storefront demo: http://atelier.localhost:{shop_port}/products/field-tee', flush=True)
                print(f'Dashboard orders: http://127.0.0.1:{admin_port}/dashboard/orders', flush=True)
            else:
                run('exec', '-T', 'commerce', 'node', script=scenario, stage='prepare')
                run('stop', 'worker')
                run('exec', '-T', 'commerce', 'node', script=scenario, stage='interrupted')
                run('start', 'worker')
                run('exec', '-T', 'commerce', 'node', script=scenario, stage='verify')
                logs = run('logs', '--no-color', capture=True)
                if webhook_secret in logs.stdout + logs.stderr:
                    raise RuntimeError('Unexpected signing secret in M1-14 runtime logs')
                print('PASS ephemeral signing secret is absent from M1-14 runtime logs', flush=True)
                subprocess.run(['node', 'tests/m1-14-refund-browser.mjs'], cwd=root, env=environment,
                               check=True, timeout=180)
        finally:
            if not demo:
                run('down', '-v', '--remove-orphans')

if not demo:
    print('PASS M1-14 refund worker verification completed and temporary services were cleaned up', flush=True)
