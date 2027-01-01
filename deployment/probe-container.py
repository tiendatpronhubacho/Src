"""Real restricted-container probe. Takes an unused opaque probe key only."""
import argparse
import asyncio
import importlib.util
import json
from pathlib import Path
import os
import pwd
import shutil
import subprocess
from types import SimpleNamespace

base = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('runtime_broker', base / 'runtime-broker.py')
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)
parser = argparse.ArgumentParser()
parser.add_argument('key')
args = parser.parse_args()
if not broker.USER_KEY.fullmatch(args.key):
    raise SystemExit('Invalid probe key')
account = pwd.getpwnam('deepseeknb')
config = SimpleNamespace(users_root='/var/lib/deepseeknb/users', volume_root='/var/lib/deepseeknb-runtime/volumes',
    uid=account.pw_uid, gid=account.pw_gid, docker='/usr/bin/docker', network='deepseeknb-tools',
    image='deepseeknb-tools:20261009', max_active=6)
runtime = broker.RuntimeBroker(config)
asyncio.run(runtime.resolve_network_gateway())
mountpoint = asyncio.run(runtime.volumes.prepare(args.key))
script = mountpoint / 'workspace' / 'smoke-tools.mjs'
shutil.copyfile(base / 'smoke-tools.mjs', script)
os.chown(script, config.uid, config.gid)
os.chmod(script, 0o600)
request = dict(action='run', key=args.key, scopeKey='0' * 64, model='probe', contextWindow=128000, maxTokens=4096)
argv = broker.docker_arguments(request, config)
probe = subprocess.run(argv[:-5] + ['/user/workspace/smoke-tools.mjs'], capture_output=True, text=True, timeout=280)
print(probe.stdout, end='', flush=True)
print(json.dumps({'containerSmokePassed': probe.returncode == 0}), flush=True)
quota_code = '''import os,json,errno
p='/user/workspace/.quota-probe'; n=0; blocked=False
try:
 with open(p,'wb',buffering=0) as f:
  while n < 1100:
   f.write(b'0'*1048576); n+=1
except OSError as e: blocked=e.errno in (errno.ENOSPC,errno.EDQUOT)
finally:
 try:os.unlink(p)
 except FileNotFoundError:pass
print(json.dumps({'hardDiskQuota':blocked,'writtenMiB':n}))
raise SystemExit(0 if blocked else 1)
'''
# The same fixed flags, mount and network are used; change only the trusted probe executable.
quota_argv = argv[:-5]
entry = quota_argv.index('--entrypoint')
quota_argv[entry + 1] = '/opt/python/bin/python'
quota = subprocess.run(quota_argv + ['-c', quota_code], capture_output=True, text=True, timeout=90)
print(quota.stdout, end='', flush=True)
print(json.dumps({'quotaProbePassed': quota.returncode == 0}), flush=True)
raise SystemExit(0 if probe.returncode == quota.returncode == 0 else 1)
