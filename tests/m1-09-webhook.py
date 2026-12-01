"""Verify the local webhook and durable PostgreSQL inbox in a disposable Compose project."""
import os
import pathlib
import secrets
import subprocess
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-webhook-' + uuid.uuid4().hex[:10]
compose = [str(root/'scripts/docker'), 'compose', '-p', project]
environment = {**os.environ, 'PAYMENT_MODE': 'mock', 'DB_NAME': 'commerce_p1_mock',
               'LOCAL_WEBHOOK_SECRET': secrets.token_hex(32), 'WEBHOOK_TEST_MARKER': secrets.token_hex(32)}
scenario = (root/'tests/m1-09-webhook.cjs').read_text()


def run(*args, script=None, capture=False):
    return subprocess.run(compose + list(args), cwd=root, env=environment, input=script,
                          capture_output=capture, text=True, check=True, timeout=150)


def stage(name):
    run('exec', '-T', '-e', 'WEBHOOK_TEST_MARKER', '-e', 'WEBHOOK_TEST_STAGE='+name, 'commerce',
        'node', script=scenario)


try:
    run('up', '-d', '--wait', 'commerce')
    stage('deliver')
    run('restart', 'commerce')
    run('up', '-d', '--wait', 'commerce')
    stage('recover')
    output = run('logs', '--no-color', capture=True).stdout
    if any(environment[name] in output for name in ('LOCAL_WEBHOOK_SECRET', 'WEBHOOK_TEST_MARKER')):
        raise RuntimeError('Unexpected private content in the webhook fixture logs')
    print('PASS no test signing key or synthetic private payload values in runtime logs', flush=True)
finally:
    run('down', '-v', '--remove-orphans')

print('PASS M1-09 webhook verification completed and temporary services were cleaned up', flush=True)
