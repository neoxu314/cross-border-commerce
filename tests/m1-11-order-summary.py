"""Verify the native Shop order summary against an isolated local payment Worker."""
import os
import pathlib
import subprocess
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-order-summary-' + uuid.uuid4().hex[:10]
compose = [str(root / 'scripts/docker'), 'compose', '-p', project]
environment = {**os.environ, 'PAYMENT_MODE': 'mock', 'DB_NAME': 'commerce_p1_mock',
               'LOCAL_PAYMENT_WORKER': '1'}
scenario = (root / 'tests/m1-11-order-summary.cjs').read_text()


def run(*args, script=None):
    subprocess.run(compose + list(args), cwd=root, env=environment, input=script,
                   text=True, check=True, timeout=150)


try:
    run('up', '-d', '--wait', 'commerce', 'worker')
    run('exec', '-T', 'commerce', 'node', script=scenario)
finally:
    run('down', '-v', '--remove-orphans')

print('PASS M1-11 order summary verification completed and temporary services were cleaned up', flush=True)
