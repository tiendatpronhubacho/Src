"""Remove only explicitly named synthetic probe volumes after their containers stop."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

users = Path('/var/lib/deepseeknb/users')
volumes = Path('/var/lib/deepseeknb-runtime/volumes')
for base in (users, volumes):
    if base.resolve(strict=True) != base or base.is_symlink():
        raise SystemExit('Unexpected probe storage')
for key in sys.argv[1:]:
    if not re.fullmatch(r'[a-f0-9]{24}', key):
        raise SystemExit('Invalid probe key')
    containers = subprocess.run(['docker', 'ps', '--all', '--quiet', '--filter', 'name=^deepseeknb-runtime-' + key + '$'], check=True, capture_output=True, text=True).stdout.strip()
    if containers:
        raise SystemExit('Probe container still exists')
    root = users / key
    if root.exists():
        if root.is_symlink() or root.resolve(strict=True).parent != users:
            raise SystemExit('Unexpected probe directory')
        if subprocess.run(['mountpoint', '--quiet', str(root)]).returncode == 0:
            subprocess.run(['umount', str(root)], check=True, timeout=30)
        root.rmdir()
    if (volumes / (key + '.initial')).exists():
        raise SystemExit('Unexpected probe migration data')
    for suffix in ('.ready', '.formatted', '.img'):
        path = volumes / (key + suffix)
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o077:
            raise SystemExit('Unexpected probe volume file')
        path.unlink()
print(json.dumps({'probeVolumesRemoved': len(sys.argv) - 1}))
