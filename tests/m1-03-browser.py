"""Runs browser writes on an isolated Compose database and temporary loopback port."""
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import urllib.request
import uuid
import time

root = pathlib.Path(__file__).resolve().parents[1]
project = 'commerce-cart-browser-' + uuid.uuid4().hex[:10]
with socket.socket() as listener:
    listener.bind(('127.0.0.1', 0))
    port = listener.getsockname()[1]

with tempfile.TemporaryDirectory() as folder:
    override = pathlib.Path(folder) / 'compose.yaml'
    override.write_text('services:\n  storefront:\n'
                        f'    ports: !override ["127.0.0.1:{port}:4310"]\n'
                        f'    environment: {{STOREFRONT_PUBLIC_PORT: "{port}"}}\n')
    base = [str(root/'scripts/docker'), 'compose', '-p', project,
            '-f', str(root/'compose.yaml'), '-f', str(override)]
    try:
        subprocess.run(base + ['up','-d','--wait'], cwd=root, check=True, timeout=160)
        req = urllib.request.Request(f'http://127.0.0.1:{port}/health',
                                     headers={'Host':f'atelier.localhost:{port}'})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for attempt in range(30):
            try:
                with opener.open(req, timeout=1) as res:
                    if res.status == 200:
                        break
            except OSError:
                if attempt == 29:
                    raise
            time.sleep(0.3)
        subprocess.run(['node',sys.argv[1] if len(sys.argv) > 1 else 'tests/m1-03-browser.mjs'], cwd=root, check=True,
                       env={**os.environ,'GUEST_TEST_PORT':str(port),'GUEST_TEST_PROJECT':project}, timeout=130)
    finally:
        subprocess.run(base + ['down','-v','--remove-orphans'], cwd=root, check=True, timeout=120)
