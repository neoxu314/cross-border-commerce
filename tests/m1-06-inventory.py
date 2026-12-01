"""Exercise the deployed Shop, PostgreSQL and Worker in a disposable Compose project."""
import pathlib
import subprocess
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-inventory-' + uuid.uuid4().hex[:10]
compose = [str(root/'scripts/docker'), 'compose', '-p', project]
scenario = (root/'tests/m1-06-inventory.cjs').read_text()

def run(*args, script=None):
    subprocess.run(compose + list(args), cwd=root, input=script, text=True, check=True, timeout=150)

def stage(name):
    run('exec', '-T', '-e', 'INVENTORY_TEST_STAGE='+name, 'commerce', 'node', script=scenario)

try:
    run('up', '-d', '--wait', 'commerce', 'worker')
    run('stop', 'worker')
    stage('reserve')
    run('start', 'worker')
    stage('recover')
finally:
    run('down', '-v', '--remove-orphans')

print('PASS M1-06 inventory verification completed and temporary services were cleaned up', flush=True)
