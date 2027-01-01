"""Select the tested release and restore the previous configuration on failure."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import time

release = '/opt/deepseeknb/releases/20261009-all-tools'
previous = '/opt/deepseeknb/releases/20261009-stream-referrals'
unit_path = Path('/etc/systemd/system/deepseeknb-bot.service')
env_path = Path('/etc/deepseeknb/bot.env')
ledger_path = Path('/var/lib/deepseeknb/token-ledger.json')
original_unit = unit_path.read_text()
original_env = env_path.read_text()
if previous not in original_unit:
    raise SystemExit('Unexpected active release')
for service in ['deepseeknb-runtime.service', 'deepseeknb-tools-network.service']:
    subprocess.run(['systemctl', 'is-active', '--quiet', service], check=True)

updated_unit = original_unit.replace(previous, release).replace('[Unit]\n', '[Unit]\nRequires=deepseeknb-runtime.service deepseeknb-tools-network.service\nAfter=deepseeknb-runtime.service deepseeknb-tools-network.service\n', 1)
updated_env = original_env
for key, value in [('TELEGRAM_TOOLS_ENABLED', '1'), ('TELEGRAM_MAX_ACTIVE_USERS', '3')]:
    line = key + '=' + value
    pattern = r'(?m)^\s*' + re.escape(key) + r'\s*=.*$'
    updated_env = re.sub(pattern, lambda _: line, updated_env) if re.search(pattern, updated_env) else updated_env.rstrip() + '\n' + line + '\n'

try:
    for path, content in [(Path('/etc/deepseeknb/previous-bot.service'), original_unit), (Path('/etc/deepseeknb/previous-bot.env'), original_env)]:
        path.touch(mode=0o600, exist_ok=True)
        path.chmod(0o600)
        path.write_text(content)
    subprocess.run(['systemctl', 'stop', 'deepseeknb-bot.service'], check=True, timeout=110)
    ledger_before = hashlib.sha256(ledger_path.read_bytes()).digest()
    unit_path.write_text(updated_unit)
    unit_path.chmod(0o644)
    env_path.write_text(updated_env)
    env_path.chmod(0o600)
    subprocess.run(['systemctl', 'daemon-reload'], check=True, timeout=30)
    stopped = subprocess.run(['systemctl', 'show', 'deepseeknb-bot.service', '--property=ActiveState', '--property=MainPID'], check=True, capture_output=True, text=True, timeout=10)
    stopped_state = dict(line.split('=', 1) for line in stopped.stdout.splitlines())
    if stopped_state.get('ActiveState') != 'inactive' or stopped_state.get('MainPID') != '0':
        raise RuntimeError('Bot must remain stopped during configuration changes')
    if hashlib.sha256(ledger_path.read_bytes()).digest() != ledger_before:
        raise RuntimeError('Token ledger changed while the bot was stopped')
    subprocess.run(['systemctl', 'start', 'deepseeknb-bot.service'], check=True, timeout=110)
    initial_pid = None
    initial_restarts = None
    for check in range(5):
        if check:
            time.sleep(1)
        status = subprocess.run(['systemctl', 'show', 'deepseeknb-bot.service', '--property=ActiveState', '--property=MainPID', '--property=NRestarts'], check=True, capture_output=True, text=True, timeout=10)
        state = dict(line.split('=', 1) for line in status.stdout.splitlines())
        pid = int(state['MainPID'])
        restarts = int(state['NRestarts'])
        if state.get('ActiveState') != 'active' or pid <= 0:
            raise RuntimeError('Bot did not remain active after activation')
        if initial_pid is None:
            initial_pid, initial_restarts = pid, restarts
        elif pid != initial_pid or restarts != initial_restarts:
            raise RuntimeError('Bot restarted after activation')
    print(json.dumps({'newReleaseSelected': True, 'ledgerPreservedAtActivation': True, 'active': True, 'mainPID': initial_pid, 'restarts': initial_restarts, 'healthChecks': 5}))
except BaseException as activation_error:
    rollback_stop_error = None
    try:
        subprocess.run(['systemctl', 'stop', 'deepseeknb-bot.service'], check=True, timeout=110)
    except BaseException as error:
        rollback_stop_error = type(error).__name__
    try:
        unit_path.write_text(original_unit)
        unit_path.chmod(0o644)
        env_path.chmod(0o600)
        env_path.write_text(original_env)
        subprocess.run(['systemctl', 'daemon-reload'], check=True, timeout=30)
        subprocess.run(['systemctl', 'start', 'deepseeknb-bot.service'], check=True, timeout=110)
        if rollback_stop_error is not None:
            raise RuntimeError('Could not confirm the new process stopped during rollback')
    except BaseException as rollback_error:
        print(json.dumps({'rolledBack': False, 'activationError': type(activation_error).__name__, 'rollbackError': type(rollback_error).__name__, 'rollbackStopError': rollback_stop_error}))
        raise
    print(json.dumps({'rolledBack': True, 'activationError': type(activation_error).__name__}))
    raise
