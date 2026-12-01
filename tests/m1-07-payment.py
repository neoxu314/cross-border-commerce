"""Run the payment contract against an isolated Compose database with the in-process mock."""
import os
import pathlib
import subprocess
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-payment-' + uuid.uuid4().hex[:10]
compose = [str(root/'scripts/docker'), 'compose', '-p', project]
environment = {**os.environ, 'PAYMENT_MODE': 'mock', 'DB_NAME': 'commerce_p1_mock'}
scenario = (root/'tests/m1-07-payment.cjs').read_text()

def run(*args, script=None):
    subprocess.run(compose + list(args), cwd=root, env=environment, input=script, text=True, check=True, timeout=150)

def stage(name):
    run('exec', '-T', '-e', 'PAYMENT_TEST_STAGE='+name, 'commerce', 'node', script=scenario)

try:
    run('up', '-d', '--wait', 'commerce', 'worker')
    stage('create')
    run('restart', 'commerce')
    stage('authenticate')
    run('restart', 'commerce')
    stage('recover')
finally:
    run('down', '-v', '--remove-orphans')

print('PASS M1-07 payment contract verified and temporary services cleaned up', flush=True)
