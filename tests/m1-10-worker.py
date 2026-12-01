"""Run M1-10 against the actual Worker and an isolated Compose PostgreSQL database."""
import os
import pathlib
import secrets
import subprocess
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-worker-' + uuid.uuid4().hex[:10]
compose = [str(root/'scripts/docker'), 'compose', '-p', project]
environment = {**os.environ, 'PAYMENT_MODE': 'mock', 'DB_NAME': 'commerce_p1_mock',
               'LOCAL_PAYMENT_WORKER': '1', 'LOCAL_WEBHOOK_SECRET': secrets.token_hex(32)}
scenario = (root/'tests/m1-10-worker.cjs').read_text()


def run(*args, script=None, capture=False):
    return subprocess.run(compose + list(args), cwd=root, env=environment, input=script,
                          capture_output=capture, text=True, check=True, timeout=150)


def stage(name):
    run('exec', '-T', '-e', 'WORKER_TEST_STAGE='+name, 'commerce', 'node', script=scenario)


try:
    run('up', '-d', '--wait', 'commerce')
    stage('prepare')
    run('up', '-d', '--wait', 'worker')
    stage('interrupted')
    run('stop', 'worker')
    stage('restore')
    run('up', '-d', '--wait', 'worker')
    stage('recovered')
    logs = run('logs', '--no-color', capture=True)
    if environment['LOCAL_WEBHOOK_SECRET'] in logs.stdout + logs.stderr:
        raise RuntimeError('Unexpected signing secret in the local worker logs')
    print('PASS ephemeral signing secret is absent from the integration runtime logs', flush=True)
finally:
    run('down', '-v', '--remove-orphans')

print('PASS M1-10 Worker verification completed and temporary services were cleaned up', flush=True)
