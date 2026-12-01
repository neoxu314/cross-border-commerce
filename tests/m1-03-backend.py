"""Native PostgreSQL and Shop API acceptance in an isolated Compose project."""
import pathlib
import subprocess
import sys
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-guest-' + uuid.uuid4().hex[:10]
base = [str(root/'scripts/docker'), 'compose', '-p', project]

def run(*args, script=None):
    subprocess.run(base + list(args), cwd=root, input=script, text=True, check=True, timeout=150)

try:
    run('up','-d','--wait','commerce','worker')
    test_script = root / (sys.argv[1] if len(sys.argv) > 1 else 'tests/m1-03-backend.cjs')
    run('exec','-T','commerce','node',script=test_script.read_text())
except subprocess.CalledProcessError:
    run('logs','--tail=25','commerce')
    raise
finally:
    run('down','-v','--remove-orphans')
