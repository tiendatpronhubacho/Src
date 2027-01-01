#!/usr/bin/env python3
"""Root-owned, narrowly scoped Docker broker for the trusted Telegram host.

Only the service UID may connect. The client selects an opaque user key and
model scope; all Docker flags, mounts, capabilities and commands remain fixed.
The first response is a control acknowledgement, followed by raw SDK stdio.
No upstream credential, administrator operation or arbitrary Docker request is
part of this protocol.
"""

import argparse
import asyncio
import fcntl
import json
import ipaddress
import hashlib
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shutil
import signal
import socket
import stat
import struct
import time
from copy import copy
from contextlib import asynccontextmanager
from collections import deque

USER_KEY = re.compile(r"[a-f0-9]{24}\Z")
SCOPE_KEY = re.compile(r"[a-f0-9]{64}\Z")
LABEL = "deepseeknb.runtime=1"
NAME_PREFIX = "deepseeknb-runtime-"
HEADER_LIMIT = 4096
FRAME_LIMIT = 16 * 1024 * 1024
LIFETIME_LIMIT = 256 * 1024 * 1024
MINUTE_LIMIT = 64 * 1024 * 1024
VOLUME_BYTES = 1024 * 1024 * 1024
GROWN_VOLUME_BYTES = 2 * 1024 * 1024 * 1024
VOLUME_GROWTH_INTERVAL_SECONDS = 5
VOLUME_IDLE_SECONDS = 300
VOLUME_IDLE_INTERVAL_SECONDS = 5
VOLUME_IDLE_BATCH = 8
VOLUME_RECLAIM_IO_FULL_MAX = 5.0
GROWTH_LOW_FREE_BYTES = 128 * 1024 * 1024
GROWTH_MARKER = ".bounded-growth-enabled"
MIN_FREE_BYTES = 15 * 1024 * 1024 * 1024
LOOP_DISCARD_MAX_BYTES = 64 * 1024 * 1024


class StreamBudget:
    """Count bytes without accumulating untrusted protocol data."""

    def __init__(self, frame_limit=FRAME_LIMIT, lifetime_limit=LIFETIME_LIMIT, minute_limit=MINUTE_LIMIT, clock=time.monotonic, line_limit=65536, minute_lines=16384):
        self.frame_limit = frame_limit
        self.lifetime_limit = lifetime_limit
        self.minute_limit = minute_limit
        self.clock = clock
        self.line_bytes = 0
        self.total = 0
        self.window = deque()
        self.window_bytes = 0
        self.lines = 0
        self.line_limit = line_limit
        self.minute_lines = minute_lines
        self.window_lines = 0

    def consume(self, chunk):
        now = int(self.clock())
        while self.window and now - self.window[0][0] > 60:
            _timestamp, count, lines = self.window.popleft()
            self.window_bytes -= count
            self.window_lines -= lines
        lines = chunk.count(b"\n")
        if self.total + len(chunk) > self.lifetime_limit or self.window_bytes + len(chunk) > self.minute_limit or self.lines + lines > self.line_limit or self.window_lines + lines > self.minute_lines:
            raise RuntimeError("Runtime stream budget exceeded")
        offset = 0
        while True:
            newline = chunk.find(b"\n", offset)
            end = len(chunk) if newline == -1 else newline + 1
            self.line_bytes += end - offset
            if self.line_bytes > self.frame_limit:
                raise RuntimeError("Runtime frame budget exceeded")
            if newline == -1:
                break
            self.line_bytes = 0
            offset = end
        self.total += len(chunk)
        self.lines += lines
        self.window_bytes += len(chunk)
        self.window_lines += lines
        if self.window and self.window[-1][0] == now:
            timestamp, count, prior_lines = self.window.pop()
            self.window.append((timestamp, count + len(chunk), prior_lines + lines))
        else:
            self.window.append((now, len(chunk), lines))


async def bounded_copy(reader, writer, budget):
    while chunk := await reader.read(32768):
        budget.consume(chunk)
        writer.write(chunk)
        await writer.drain()


def reject():
    raise ValueError("Invalid runtime request")


def no_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            reject()
        result[key] = value
    return result


def mountinfo_records(text):
    """Parse only kernel mount metadata; callers never emit targets or keys."""
    records = []
    def decode(value):
        return re.sub(r"\\([0-7]{3})", lambda match: chr(int(match.group(1), 8)), value)
    for line in text.splitlines():
        fields = line.split()
        try:
            separator = fields.index("-")
            if separator < 6 or len(fields) < separator + 4 or not re.fullmatch(r"[0-9]+:[0-9]+", fields[2]):
                raise ValueError()
            shared = [field[7:] for field in fields[6:separator] if field.startswith("shared:")]
            if len(shared) > 1 or shared and not shared[0].isdigit():
                raise ValueError()
            root, target = decode(fields[3]), decode(fields[4])
            # Kernel filesystem roots are not always pathnames: nsfs uses
            # net:[inode], and cgroup namespaces can report /.. . Retain these
            # opaque roots for unrelated mounts. Runtime parents/views below
            # must still have canonical absolute filesystem roots.
            if not target.startswith("/"):
                raise ValueError()
            records.append({"id": int(fields[0]), "parent": int(fields[1]), "device": fields[2],
                            "root": root, "target": target, "options": fields[5],
                            "shared": shared[0] if shared else None,
                            "fstype": fields[separator + 1], "source": decode(fields[separator + 2])})
        except (ValueError, IndexError):
            raise RuntimeError("Runtime mount inventory is invalid") from None
    return records


def validate_request(raw):
    if not isinstance(raw, bytes) or not raw.endswith(b"\n") or len(raw) > HEADER_LIMIT:
        reject()
    request = json.loads(raw.decode("utf-8", "strict"), object_pairs_hook=no_duplicate_keys)
    if not isinstance(request, dict):
        reject()
    action = request.get("action")
    fields = {"action", "key"} if action in ("stop", "storage") else {"action", "key", "scopeKey", "model", "contextWindow", "maxTokens"}
    if action not in ("run", "stop", "storage") or set(request) != fields:
        reject()
    if not isinstance(request["key"], str) or USER_KEY.fullmatch(request["key"]) is None:
        reject()
    if action in ("stop", "storage"):
        return request
    if not isinstance(request["scopeKey"], str) or SCOPE_KEY.fullmatch(request["scopeKey"]) is None:
        reject()
    model = request["model"]
    if not isinstance(model, str) or not 1 <= len(model) <= 200 or any(ord(c) <= 32 or ord(c) == 127 for c in model):
        reject()
    context = request["contextWindow"]
    maximum = request["maxTokens"]
    # bool is deliberately excluded: Python bool is an int subclass.
    if type(context) is not int or not 1024 <= context <= 2097152:
        reject()
    if type(maximum) is not int or not 1 <= maximum <= min(128000, context):
        reject()
    return request


def checked_user_root(users_root, key):
    if not isinstance(key, str) or USER_KEY.fullmatch(key) is None:
        reject()
    base = Path(users_root)
    if not base.is_absolute() or str(base.resolve(strict=True)) != str(base):
        reject()
    # Reject symlinks in every mount-source component, including parent paths.
    current = Path(base.anchor)
    for component in (base / key).parts[1:]:
        current /= component
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
            reject()
    root = base / key
    if root.resolve(strict=True).parent != base:
        reject()
    return root


def docker_arguments(request, config):
    root = checked_user_root(config.users_root, request["key"])
    name = NAME_PREFIX + request["key"]
    return [
        config.docker, "run", "--interactive", "--rm", "--init",
        "--name", name, "--label", LABEL, "--log-driver", "none",
        "--user", f"{config.uid}:{config.gid}", "--read-only",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--pids-limit", "192", "--memory", "2048m", "--cpu-shares", "1024",
        "--network", config.network, "--add-host", "host.docker.internal:" + config.host_gateway,
        "--sysctl", "net.ipv6.conf.all.disable_ipv6=1",
        "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=256m",
        "--mount", f"type=bind,src={root},dst=/user",
        "--mount", "type=bind,src=/opt/deepseeknb/target-guard/target-v2/data,dst=/app/target-data,readonly",
        "--workdir", "/app", "--entrypoint", "/usr/local/bin/node",
        "--env", "HOME=/user", "--env", "DSH_HOME=/user/dsh-home",
        "--env", "DSH_TELEMETRY_DISABLED=1",
        "--env", "TELEGRAM_LLM_BASE_URL=http://host.docker.internal:24081/v1",
        "--env", "TELEGRAM_LLM_API_KEY=" + request["scopeKey"],
        "--env", "TELEGRAM_LLM_MODEL=" + request["model"],
        "--env", "TELEGRAM_LLM_CONTEXT_WINDOW=" + str(request["contextWindow"]),
        "--env", "TELEGRAM_LLM_MAX_TOKENS=" + str(request["maxTokens"]),
        config.image, "/app/node_modules/@deepseek-ai/dsh/lib/bin.js",
        "--profile", "sdk", "--patch", "/app/config/telegram-tools.cordis.yml",
    ]


async def terminate_command(process):
    """Reap a child before releasing a filesystem lock, even on cancellation."""
    if process.returncode is None:
        try:
            process.kill()
        except ProcessLookupError:
            pass
    waiting = asyncio.create_task(process.wait())
    while True:
        try:
            await asyncio.shield(waiting)
            return
        except asyncio.CancelledError:
            if waiting.cancelled():
                waiting = asyncio.create_task(process.wait())


async def quiet_command(*argv, timeout=12):
    process = await asyncio.create_subprocess_exec(*argv, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    try:
        return await asyncio.wait_for(process.wait(), timeout)
    except asyncio.TimeoutError:
        await terminate_command(process)
        return -1
    except asyncio.CancelledError:
        await terminate_command(process)
        raise


async def capture_command(*argv, timeout=15):
    process = await asyncio.create_subprocess_exec(*argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, env={**os.environ, "LC_ALL": "C"})
    try:
        output, _ = await asyncio.wait_for(process.communicate(), timeout)
    except asyncio.TimeoutError:
        await terminate_command(process)
        raise RuntimeError("Runtime filesystem command timed out")
    except asyncio.CancelledError:
        await terminate_command(process)
        raise
    if process.returncode != 0 or len(output) > 1024 * 1024:
        raise RuntimeError("Runtime filesystem command failed")
    return output


def protected_directory(path, create=False):
    path = Path(path)
    if not path.is_absolute():
        reject()
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    current = Path(path.anchor)
    for component in path.parts[1:]:
        current /= component
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
            reject()
        if info.st_uid != 0 or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            raise RuntimeError("Runtime volume ancestors must be protected")
    info = path.lstat()
    if info.st_uid != 0 or info.st_mode & 0o077:
        raise RuntimeError("Runtime volume directory must be root owned and private")
    return path


def tree_fingerprint(root):
    """Verify migration in memory; do not emit any file name or contents."""
    entries = {}
    root = Path(root)
    for parent, directories, files in os.walk(root, followlinks=False):
        for name in directories + files:
            path = Path(parent) / name
            relative = str(path.relative_to(root))
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                value = ("directory", stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
            elif stat.S_ISLNK(info.st_mode):
                value = ("symlink", os.readlink(path), info.st_uid, info.st_gid)
            elif stat.S_ISREG(info.st_mode):
                digest = hashlib.sha256()
                descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
                with os.fdopen(descriptor, "rb") as stream:
                    while chunk := stream.read(1024 * 1024):
                        digest.update(chunk)
                value = ("file", info.st_size, digest.digest(), stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
            else:
                raise RuntimeError("Unsupported file in runtime migration")
            entries[relative] = value
    return entries


def disable_loop_discard(source):
    """Disable TRIM at the verified loop device, before exposing its filesystem."""
    if not isinstance(source, str) or re.fullmatch(r"/dev/loop[0-9]+", source) is None:
        reject()
    attribute = Path("/sys/block") / source.removeprefix("/dev/") / "queue/discard_max_bytes"
    descriptor = None
    try:
        descriptor = os.open(attribute, os.O_WRONLY | os.O_NOFOLLOW)
        if os.write(descriptor, b"0\n") != 2:
            raise RuntimeError("Runtime loop discard could not be disabled")
        os.close(descriptor)
        descriptor = None
        descriptor = os.open(attribute, os.O_RDONLY | os.O_NOFOLLOW)
        if os.read(descriptor, 64).strip() != b"0":
            raise RuntimeError("Runtime loop discard remains enabled")
    except OSError:
        raise RuntimeError("Runtime loop discard could not be disabled") from None
    finally:
        if descriptor is not None:
            os.close(descriptor)


def enable_loop_discard(source):
    """Enable bounded TRIM only after verifying the loop and backing image."""
    if not isinstance(source, str) or re.fullmatch(r"/dev/loop[0-9]+", source) is None:
        reject()
    queue = Path("/sys/block") / source.removeprefix("/dev/") / "queue"
    descriptor = None
    try:
        descriptor = os.open(queue / "discard_max_hw_bytes", os.O_RDONLY | os.O_NOFOLLOW)
        hardware = os.read(descriptor, 64).strip()
        os.close(descriptor)
        descriptor = None
        if re.fullmatch(rb"[0-9]+", hardware) is None:
            raise RuntimeError("Runtime loop discard hardware limit is invalid")
        maximum = min(int(hardware), LOOP_DISCARD_MAX_BYTES) // 4096 * 4096
        if maximum == 0:
            raise RuntimeError("Runtime loop discard is not supported")
        value = str(maximum).encode() + b"\n"
        attribute = queue / "discard_max_bytes"
        descriptor = os.open(attribute, os.O_WRONLY | os.O_NOFOLLOW)
        if os.write(descriptor, value) != len(value):
            raise RuntimeError("Runtime loop discard could not be enabled")
        os.close(descriptor)
        descriptor = None
        descriptor = os.open(attribute, os.O_RDONLY | os.O_NOFOLLOW)
        if os.read(descriptor, 64).strip() != str(maximum).encode():
            raise RuntimeError("Runtime loop discard limit was not verified")
    except OSError:
        raise RuntimeError("Runtime loop discard could not be enabled") from None
    finally:
        if descriptor is not None:
            os.close(descriptor)


def reclaim_io_is_healthy(read_pressure=None, max_full_avg10=VOLUME_RECLAIM_IO_FULL_MAX):
    """Defer optional unmounts while the kernel reports stalled I/O.

    Unknown pressure is not permission to add more filesystem work. This only
    gates the background reclaimer; it does not reject or limit user requests.
    """
    try:
        if not 0 < max_full_avg10 <= 100:
            return False
        pressure = (read_pressure or (lambda: Path("/proc/pressure/io").read_text()))()
        rows = [line.split() for line in pressure.splitlines() if line.startswith("full ")]
        if len(rows) != 1:
            return False
        values = [field.removeprefix("avg10=") for field in rows[0][1:] if field.startswith("avg10=")]
        if len(values) != 1 or re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", values[0]) is None:
            return False
        return float(values[0]) < max_full_avg10
    except (OSError, ValueError, TypeError):
        return False


class UserVolumes:
    """Isolated sparse loop files with authorized incremental online growth."""

    def __init__(self, config, capture=capture_command, run=quiet_command):
        self.config = config
        self.capture = capture
        self.run = run
        self.base = Path(config.volume_root)
        self.users = Path(config.users_root)
        self.sparse = getattr(config, "sparse_volumes", False)
        self.allow_new_growth = getattr(config, "allow_new_growth", True)
        self.locks = {}

    def volume_lock(self, key):
        if not isinstance(key, str) or USER_KEY.fullmatch(key) is None:
            reject()
        # Only the trusted service UID can request keys. Holding a different
        # user's lock must never delay access to an already mounted volume.
        return self.locks.setdefault(key, asyncio.Lock())

    def paths(self, key):
        if not isinstance(key, str) or USER_KEY.fullmatch(key) is None:
            reject()
        return self.base / (key + ".img"), self.base / (key + ".initial"), self.base / (key + ".ready"), self.users / key

    def mount_records(self):
        return mountinfo_records(Path("/proc/self/mountinfo").read_text())

    def alias_targets(self, records, key):
        """Derive equivalent user paths from their shared parent bind mounts."""
        if USER_KEY.fullmatch(key) is None:
            reject()
        users = PurePosixPath(str(self.users))
        ancestors = [record for record in records if users.is_relative_to(PurePosixPath(record["target"]))]
        if not ancestors:
            raise RuntimeError("Runtime users mount is missing")
        depth = max(len(PurePosixPath(record["target"]).parts) for record in ancestors)
        parents = [record for record in ancestors if len(PurePosixPath(record["target"]).parts) == depth]
        if len(parents) != 1:
            raise RuntimeError("Runtime users mount is ambiguous")
        parent = parents[0]
        if any(not parent[field].startswith("/") or ".." in PurePosixPath(parent[field]).parts for field in ("root", "target")):
            raise RuntimeError("Runtime parent mount path is not canonical")
        underlying = PurePosixPath(parent["root"]) / users.relative_to(PurePosixPath(parent["target"])) / key
        targets = {str(users / key)}
        if parent["shared"] is not None:
            for record in records:
                if record["device"] == parent["device"] and record["fstype"] == parent["fstype"] and record["shared"] == parent["shared"]:
                    if any(not record[field].startswith("/") or ".." in PurePosixPath(record[field]).parts for field in ("root", "target")):
                        raise RuntimeError("Runtime parent mount alias is not canonical")
                    root = PurePosixPath(record["root"])
                    if underlying.is_relative_to(root):
                        targets.add(str(PurePosixPath(record["target"]) / underlying.relative_to(root)))
        if len(targets) > 8:
            raise RuntimeError("Runtime mount aliases exceed the verified bound")
        return targets

    def mounted_views(self, key, records, expected_source=None, expected_targets=None):
        targets = self.alias_targets(records, key)
        if expected_targets is not None and targets != expected_targets:
            raise RuntimeError("Runtime parent mount aliases changed")
        views = [record for record in records if record["target"] in targets]
        if len({record["target"] for record in views}) != len(views):
            raise RuntimeError("Stacked runtime mounts cannot be reclaimed")
        for record in records:
            target = PurePosixPath(record["target"])
            if any(target != PurePosixPath(base) and target.is_relative_to(PurePosixPath(base)) for base in targets):
                raise RuntimeError("Nested runtime mounts cannot be reclaimed")
        if not views and expected_source is None:
            return targets, views
        source = expected_source or views[0]["source"]
        if re.fullmatch(r"/dev/loop[0-9]+", source) is None:
            raise RuntimeError("Unexpected runtime unmount source")
        device = "7:" + source.removeprefix("/dev/loop")
        related = [record for record in records if record["source"] == source or record["device"] == device]
        if any(record not in views for record in related):
            raise RuntimeError("Runtime loop has an unverified mount alias")
        shared = views[0]["shared"] if views else None
        for record in views:
            if record["source"] != source or record["device"] != device or record["fstype"] != "ext4" or record["root"] != "/" or record["shared"] != shared:
                raise RuntimeError("Unexpected runtime unmount identity")
            if len(views) > 1 and shared is None:
                raise RuntimeError("Runtime aliases do not share mount propagation")
            checked_user_root(Path(record["target"]).parent, key)
        return targets, views

    async def verify_unmount_backing(self, image, descriptor, source):
        current = self.checked_image_descriptor(image, descriptor)
        output = await self.capture("/usr/sbin/losetup", "--json", "--list", "--output", "NAME,BACK-FILE,BACK-INO,BACK-MAJ:MIN,OFFSET,SIZELIMIT,RO", source, timeout=15)
        loops = json.loads(output.decode("utf-8", "strict"), object_pairs_hook=no_duplicate_keys).get("loopdevices", [])
        if len(loops) != 1:
            raise RuntimeError("Runtime unmount backing is ambiguous")
        loop = loops[0]
        if loop.get("name") != source or loop.get("back-file") != str(image) or str(loop.get("back-ino")) != str(current.st_ino) or str(loop.get("back-maj:min", "")).strip() != f"{os.major(current.st_dev)}:{os.minor(current.st_dev)}" or loop.get("offset") not in (0, "0") or loop.get("sizelimit") not in (0, "0") or loop.get("ro") not in (False, 0, "0"):
            raise RuntimeError("Runtime unmount backing identity changed")
        self.checked_image_descriptor(image, descriptor)

    def verify_unmounted_directories(self, key, targets):
        for target in targets:
            root = checked_user_root(Path(target).parent, key)
            info = root.lstat()
            if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
                raise RuntimeError("Unmounted runtime directory is not protected")

    async def unmount_idle(self, key):
        """Ordinary unmount only, called under the broker's per-key barrier.

        The caller owns this key's volume lock. Unknown mounts, changed backing identity,
        and partial reclamation raise: the broker keeps the barrier fail-closed.
        A busy mount may be retained without blocking requests only when every
        original mount ID and identity is still present and unchanged.
        """
        self.secure_base()
        image, initial, ready, mountpoint = self.paths(key)
        self.validate_marker(ready)
        self.validate_marker(self.base / (key + ".formatted"))
        if initial.exists() or initial.is_symlink():
            raise RuntimeError("Incomplete runtime migration cannot be reclaimed")
        checked_user_root(self.users, key)
        before = self.validate_image(image, require_reserved=False)
        descriptor = os.open(image, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            current = self.checked_image_descriptor(image, descriptor)
            if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino):
                raise RuntimeError("Runtime backing changed before unmount")
            targets, views = self.mounted_views(key, self.mount_records())
            if not views:
                self.verify_unmounted_directories(key, targets)
                return True
            originals = {record["id"]: record for record in views}
            source = views[0]["source"]
            for _attempt in range(len(views)):
                await self.verify_unmount_backing(image, descriptor, source)
                _targets, current_views = self.mounted_views(key, self.mount_records(), source, targets)
                if not current_views:
                    break
                if any(originals.get(record["id"]) != record for record in current_views):
                    raise RuntimeError("Runtime mount changed before unmount")
                target = str(mountpoint) if any(record["target"] == str(mountpoint) for record in current_views) else current_views[0]["target"]
                result = await self.run("/usr/bin/umount", "--", target, timeout=30)
                _targets, remaining = self.mounted_views(key, self.mount_records(), source, targets)
                if any(originals.get(record["id"]) != record for record in remaining):
                    raise RuntimeError("Runtime mount changed during unmount")
                if result != 0:
                    if {record["id"]: record for record in remaining} == originals and {record["target"] for record in remaining} == targets:
                        return False
                    raise RuntimeError("Runtime unmount was only partially confirmed")
                if len(remaining) >= len(current_views):
                    raise RuntimeError("Runtime unmount was not confirmed")
                if not remaining:
                    break
            _targets, remaining = self.mounted_views(key, self.mount_records(), source, targets)
            if remaining:
                raise RuntimeError("Runtime mount aliases remain in use")
            self.checked_image_descriptor(image, descriptor)
            self.verify_unmounted_directories(key, targets)
            return True
        finally:
            os.close(descriptor)

    def secure_base(self):
        protected_directory(self.base, create=True)
        if not self.users.is_absolute() or str(self.users.resolve(strict=True)) != str(self.users):
            reject()
        current = Path(self.users.anchor)
        for component in self.users.parts[1:]:
            current /= component
            info = current.lstat()
            if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
                reject()

    async def mount_identity(self, mountpoint, image):
        # findmnt --target can identify a parent filesystem; require exact target.
        output = await self.capture("/usr/bin/findmnt", "--json", "--target", str(mountpoint), "--output", "TARGET,SOURCE,FSTYPE", timeout=15)
        data = json.loads(output.decode("utf-8", "strict"))
        rows = data.get("filesystems", [])
        if len(rows) != 1 or rows[0].get("target") != str(mountpoint):
            return False
        source = rows[0].get("source", "")
        if rows[0].get("fstype") != "ext4" or re.fullmatch(r"/dev/loop[0-9]+", source) is None:
            raise RuntimeError("Unexpected runtime mount")
        backing = await self.capture("/usr/sbin/losetup", "--list", "--noheadings", "--output", "BACK-FILE", source, timeout=15)
        if backing.decode("utf-8", "strict").strip() != str(image):
            raise RuntimeError("Unexpected runtime backing file")
        # Sparse mode permits trusted fstrim; preallocated mode preserves its
        # reservation by blocking discard at the verified loop queue.
        if self.sparse:
            enable_loop_discard(source)
        else:
            disable_loop_discard(source)
        return True

    def reserve_image(self, image):
        if shutil.disk_usage(self.base).free < MIN_FREE_BYTES + VOLUME_BYTES:
            raise RuntimeError("Insufficient reserved runtime disk capacity")
        descriptor = os.open(image, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            os.fchown(descriptor, 0, 0)
            if self.sparse:
                os.ftruncate(descriptor, VOLUME_BYTES)
            else:
                os.posix_fallocate(descriptor, 0, VOLUME_BYTES)
            os.fsync(descriptor)
        except BaseException:
            os.close(descriptor)
            image.unlink(missing_ok=True)
            raise
        else:
            os.close(descriptor)

    @staticmethod
    def validate_image_info(info, require_reserved=True):
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or not VOLUME_BYTES <= info.st_size < 2 ** 63 or info.st_size % VOLUME_BYTES or info.st_nlink != 1:
            raise RuntimeError("Invalid runtime backing file")
        if require_reserved and info.st_blocks * 512 < info.st_size:
            raise RuntimeError("Runtime backing file is not fully reserved")

    def validate_image(self, image, require_reserved=None):
        info = image.lstat()
        if require_reserved is None:
            require_reserved = not self.sparse
        self.validate_image_info(info, require_reserved)
        return info

    def reserve_existing_image(self, image):
        """Verify identity, restoring preallocation only when sparse mode is off."""
        before = self.validate_image(image, require_reserved=False)
        descriptor = os.open(image, (os.O_RDONLY if self.sparse else os.O_WRONLY) | os.O_NOFOLLOW)
        try:
            current = os.fstat(descriptor)
            self.validate_image_info(current, require_reserved=False)
            if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino):
                raise RuntimeError("Runtime backing file changed during reservation")
            if not self.sparse:
                missing = max(0, current.st_size - current.st_blocks * 512)
                if missing and shutil.disk_usage(self.base).free < MIN_FREE_BYTES + missing:
                    raise RuntimeError("Insufficient reserved runtime disk capacity")
                # mkfs zeroout can punch holes even with nodiscard. fallocate
                # preserves bytes while restoring the full reservation.
                os.posix_fallocate(descriptor, 0, current.st_size)
                os.fsync(descriptor)
            self.validate_image_info(os.fstat(descriptor), require_reserved=not self.sparse)
            after = image.lstat()
            if (after.st_dev, after.st_ino) != (current.st_dev, current.st_ino):
                raise RuntimeError("Runtime backing file changed during reservation")
            self.validate_image_info(after, require_reserved=not self.sparse)
        except OSError:
            raise RuntimeError("Runtime backing reservation could not be restored") from None
        finally:
            os.close(descriptor)

    def validate_marker(self, marker):
        info = marker.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or info.st_nlink != 1:
            raise RuntimeError("Invalid runtime backing file")

    def growth_enabled(self):
        if not self.allow_new_growth:
            return False
        marker = self.base / GROWTH_MARKER
        try:
            before = marker.lstat()
        except FileNotFoundError:
            return False
        if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1:
            raise RuntimeError("Invalid runtime growth authorization")
        descriptor = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            current = os.fstat(descriptor)
            after = marker.lstat()
            if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino) or (after.st_dev, after.st_ino) != (current.st_dev, current.st_ino):
                raise RuntimeError("Runtime growth authorization changed")
            for info in (current, after):
                if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
                    raise RuntimeError("Invalid runtime growth authorization")
        finally:
            os.close(descriptor)
        return True

    def checked_image_descriptor(self, image, descriptor):
        current = os.fstat(descriptor)
        after = self.validate_image(image, require_reserved=False)
        self.validate_image_info(current, require_reserved=False)
        if (after.st_dev, after.st_ino) != (current.st_dev, current.st_ino) or after.st_size != current.st_size:
            raise RuntimeError("Runtime backing file changed during growth")
        return current

    def completed_ext4_size(self, image):
        """Read only the fixed ext4 superblock, never a user's file contents.

        This is a read-only fast path for already complete volumes. All growth
        still goes through mount, loop backing/inode and block-device checks.
        """
        before = self.validate_image(image, require_reserved=False)
        descriptor = os.open(image, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            current = self.checked_image_descriptor(image, descriptor)
            if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino):
                raise RuntimeError("Runtime backing file changed before capacity check")
            header = os.pread(descriptor, 1024, 1024)
            if len(header) != 1024 or struct.unpack_from("<H", header, 0x38)[0] != 0xEF53:
                return False
            exponent = struct.unpack_from("<I", header, 0x18)[0]
            if exponent > 6:
                return False
            blocks = struct.unpack_from("<I", header, 0x04)[0]
            if struct.unpack_from("<I", header, 0x60)[0] & 0x80:
                blocks |= struct.unpack_from("<I", header, 0x150)[0] << 32
            self.checked_image_descriptor(image, descriptor)
            return blocks * (1024 << exponent) == current.st_size
        finally:
            os.close(descriptor)

    async def growth_identity(self, mountpoint, image, descriptor, expected_source=None):
        """Bind the ext4 superblock and kernel loop backing to the open inode."""
        current = self.checked_image_descriptor(image, descriptor)
        output = await self.capture("/usr/bin/findmnt", "--json", "--target", str(mountpoint), "--output", "TARGET,SOURCE,FSTYPE,OPTIONS", timeout=15)
        rows = json.loads(output.decode("utf-8", "strict")).get("filesystems", [])
        if len(rows) != 1 or rows[0].get("target") != str(mountpoint) or rows[0].get("fstype") != "ext4" or "rw" not in rows[0].get("options", "").split(","):
            raise RuntimeError("Unexpected runtime growth mount")
        source = rows[0].get("source", "")
        if re.fullmatch(r"/dev/loop[0-9]+", source) is None or expected_source is not None and source != expected_source:
            raise RuntimeError("Unexpected runtime growth loop")
        output = await self.capture("/usr/sbin/losetup", "--json", "--list", "--output", "NAME,BACK-FILE,BACK-INO,BACK-MAJ:MIN,OFFSET,SIZELIMIT,RO", source, timeout=15)
        loops = json.loads(output.decode("utf-8", "strict")).get("loopdevices", [])
        if len(loops) != 1:
            raise RuntimeError("Unexpected runtime growth backing")
        loop = loops[0]
        expected_device = f"{os.major(current.st_dev)}:{os.minor(current.st_dev)}"
        backing_device = loop.get("back-maj:min")
        if loop.get("name") != source or loop.get("back-file") != str(image) or str(loop.get("back-ino")) != str(current.st_ino) or not isinstance(backing_device, str) or backing_device.strip() != expected_device or loop.get("offset") not in (0, "0") or loop.get("sizelimit") not in (0, "0") or loop.get("ro") not in (False, 0, "0"):
            raise RuntimeError("Unexpected runtime growth backing")
        output = await self.capture("/usr/sbin/blockdev", "--getsize64", source, timeout=15)
        if re.fullmatch(rb"[0-9]+\s*", output) is None:
            raise RuntimeError("Invalid runtime loop capacity")
        loop_bytes = int(output)
        output = await self.capture("/usr/sbin/dumpe2fs", "-h", source, timeout=15)
        fields = {}
        for line in output.decode("utf-8", "strict").splitlines():
            name, separator, value = line.partition(":")
            if separator and name in ("Block count", "Block size"):
                if name in fields or re.fullmatch(r"\s*[0-9]+\s*", value) is None:
                    raise RuntimeError("Invalid runtime ext4 capacity")
                fields[name] = int(value)
        filesystem_bytes = fields.get("Block count", 0) * fields.get("Block size", 0)
        if loop_bytes < VOLUME_BYTES or loop_bytes % VOLUME_BYTES or not VOLUME_BYTES <= filesystem_bytes <= loop_bytes or loop_bytes > current.st_size:
            raise RuntimeError("Unexpected runtime growth capacity")
        self.checked_image_descriptor(image, descriptor)
        return source, loop_bytes, filesystem_bytes

    async def _grow_mounted_image(self, mountpoint, image):
        before = self.validate_image(image, require_reserved=False)
        descriptor = os.open(image, os.O_WRONLY | os.O_NOFOLLOW)
        capacity_descriptor = None
        try:
            # The protected directory is a stable root-owned global lock inode.
            # Serialize capacity decisions across different users/processes,
            # then take the per-image lock in the same order everywhere.
            capacity_descriptor = os.open(self.base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            while True:
                try:
                    fcntl.flock(capacity_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    await asyncio.sleep(0.05)
            capacity_info = os.fstat(capacity_descriptor)
            capacity_path = self.base.lstat()
            if not stat.S_ISDIR(capacity_info.st_mode) or capacity_info.st_uid != 0 or capacity_info.st_mode & 0o077 or (capacity_info.st_dev, capacity_info.st_ino) != (capacity_path.st_dev, capacity_path.st_ino):
                raise RuntimeError("Runtime capacity lock directory changed")
            # Never block the broker event loop while a second process owns the
            # inode lock. Cancellation while waiting cannot strand a worker thread.
            while True:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    await asyncio.sleep(0.05)
            current = self.checked_image_descriptor(image, descriptor)
            if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino):
                raise RuntimeError("Runtime backing file changed before growth")
            if current.st_size == VOLUME_BYTES:
                # A minimum-sized image cannot have a pending larger step.
                # Avoid expensive kernel metadata calls for the common case.
                capacity = os.statvfs(mountpoint)
                if not self.growth_enabled() or capacity.f_bavail * capacity.f_frsize >= GROWTH_LOW_FREE_BYTES or shutil.disk_usage(self.base).free < MIN_FREE_BYTES + VOLUME_BYTES:
                    return False
            source, loop_bytes, filesystem_bytes = await self.growth_identity(mountpoint, image, descriptor)
            target_bytes = current.st_size
            if loop_bytes == current.st_size and filesystem_bytes == current.st_size:
                capacity = os.statvfs(mountpoint)
                if capacity.f_bavail * capacity.f_frsize >= GROWTH_LOW_FREE_BYTES:
                    return False
                target_bytes = current.st_size + VOLUME_BYTES
                # Recheck authorization and the host reserve immediately before
                # the irreversible size increase, after reading kernel metadata.
                if target_bytes >= 2 ** 63 or not self.growth_enabled() or shutil.disk_usage(self.base).free < MIN_FREE_BYTES + VOLUME_BYTES:
                    return False
                # Grow only. A later failure preserves this inode and is resumed
                # at the already enlarged size rather than adding or shrinking.
                if self.sparse:
                    os.ftruncate(descriptor, target_bytes)
                else:
                    os.posix_fallocate(descriptor, 0, target_bytes)
                os.fsync(descriptor)
                self.checked_image_descriptor(image, descriptor)
            if await self.run("/usr/sbin/losetup", "--set-capacity", source, timeout=30) != 0:
                raise RuntimeError("Runtime loop capacity growth failed")
            _source, loop_bytes, _filesystem_bytes = await self.growth_identity(mountpoint, image, descriptor, expected_source=source)
            if loop_bytes != target_bytes:
                raise RuntimeError("Runtime loop capacity growth was not verified")
            if await self.run("/usr/sbin/resize2fs", source, str(target_bytes // 1024) + "K", timeout=120) != 0:
                raise RuntimeError("Runtime ext4 growth failed")
            _source, loop_bytes, filesystem_bytes = await self.growth_identity(mountpoint, image, descriptor, expected_source=source)
            if loop_bytes != target_bytes or filesystem_bytes != target_bytes:
                raise RuntimeError("Runtime ext4 growth was not verified")
            os.fsync(descriptor)
            self.reserve_existing_image(image)
            return True
        except OSError:
            raise RuntimeError("Runtime backing growth failed") from None
        finally:
            os.close(descriptor)
            if capacity_descriptor is not None:
                os.close(capacity_descriptor)

    async def grow_mounted_image(self, mountpoint, image):
        # An enlarged image may be left after an interrupted transaction. Finishing
        # its loop/ext4 capacity does not authorize any new backing allocation.
        if image.lstat().st_size == VOLUME_BYTES and not self.growth_enabled():
            return False
        if self.completed_ext4_size(image):
            capacity = os.statvfs(mountpoint)
            if capacity.f_bavail * capacity.f_frsize >= GROWTH_LOW_FREE_BYTES:
                return False
        operation = asyncio.create_task(self._grow_mounted_image(mountpoint, image))
        try:
            return await asyncio.shield(operation)
        except asyncio.CancelledError:
            # Keep the inode lock until resize2fs has finished. Merely shielding
            # without waiting would let prepare release its outer lock too soon.
            while not operation.done():
                try:
                    await asyncio.shield(operation)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            if not operation.cancelled():
                operation.exception()
            raise

    async def prepare(self, key):
        async with self.volume_lock(key):
            self.secure_base()
            image, initial, ready, mountpoint = self.paths(key)
            formatted = self.base / (key + ".formatted")
            ready_present = ready.exists() or ready.is_symlink()
            if ready_present:
                self.validate_marker(ready)
            if initial.exists() or initial.is_symlink():
                protected_directory(initial)
            created = False
            if not image.exists():
                if image.is_symlink() or any(os.path.lexists(marker) for marker in (ready, formatted, initial)):
                    reject()
                self.reserve_image(image)
                created = True
            # Existing files may contain holes from TRIM or mkfs zeroout.
            self.validate_image(image, require_reserved=False)
            if not formatted.exists():
                if not created:
                    raise RuntimeError("Existing runtime filesystem has no format marker")
                if ready.exists() or initial.exists() or formatted.is_symlink():
                    reject()
                metadata = ("discard" if self.sparse else "nodiscard") + ",lazy_itable_init=0,lazy_journal_init=0"
                if await self.run("/usr/sbin/mkfs.ext4", "-q", "-F", "-m", "0", "-E", metadata, str(image), timeout=90) != 0:
                    image.unlink(missing_ok=True)
                    raise RuntimeError("Runtime filesystem creation failed")
                self.reserve_existing_image(image)
                descriptor = os.open(formatted, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                os.fchown(descriptor, 0, 0)
                os.fsync(descriptor)
                os.close(descriptor)
            self.validate_marker(formatted)
            if mountpoint.exists() or mountpoint.is_symlink():
                checked_user_root(self.users, key)
                mounted = await self.mount_identity(mountpoint, image)
            else:
                mounted = False
            if ready_present and mounted and not (initial.exists() or initial.is_symlink()):
                # A storage lease often reads a file in an existing volume.
                # Repeated chmod/chown/sync here dirtied and flushed the whole
                # filesystem on every access. Only a complete, identity-checked
                # setup may skip those writes; missing/changed directories take
                # the repair path below and are committed before acknowledgement.
                complete = True
                for directory in (mountpoint, mountpoint / "dsh-home", mountpoint / "workspace"):
                    try:
                        info = directory.lstat()
                    except FileNotFoundError:
                        complete = False
                        continue
                    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
                        reject()
                    if info.st_uid != self.config.uid or info.st_gid != self.config.gid or stat.S_IMODE(info.st_mode) != 0o700:
                        complete = False
                if complete:
                    # Sparse validation is read-only. Non-sparse mode must
                    # still repair allocation holes before exposing the volume.
                    before = self.validate_image(image, require_reserved=False)
                    if self.sparse or before.st_blocks * 512 >= before.st_size:
                        descriptor = os.open(image, os.O_RDONLY | os.O_NOFOLLOW)
                        try:
                            current = self.checked_image_descriptor(image, descriptor)
                            if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino):
                                raise RuntimeError("Runtime backing changed before ready access")
                        finally:
                            os.close(descriptor)
                        # Preserve recovery of a partly completed size change.
                        # The ordinary completed/capacity-available path is
                        # read-only and does not sync or alter directory modes.
                        await self.grow_mounted_image(mountpoint, image)
                        return mountpoint
            # A mounted volume's discard policy has already been verified.
            # Recheck backing identity before exposing a tool process.
            self.reserve_existing_image(image)
            if not mounted:
                if mountpoint.exists() and any(mountpoint.iterdir()):
                    if ready.exists() or initial.exists():
                        raise RuntimeError("Unexpected files below a stopped runtime mount")
                    # Move the entire original tree to a protected path first.
                    mountpoint.rename(initial)
                    os.chown(initial, 0, 0)
                    os.chmod(initial, 0o700)
                mountpoint.mkdir(mode=0o700, exist_ok=True)
                os.chown(mountpoint, 0, 0)
                os.chmod(mountpoint, 0o700)
                if await self.run("/usr/bin/mount", "-t", "ext4", "-o", "loop,nodev,nosuid,nodiscard", str(image), str(mountpoint), timeout=30) != 0:
                    raise RuntimeError("Runtime filesystem mount failed")
                if not await self.mount_identity(mountpoint, image):
                    raise RuntimeError("Runtime filesystem mount was not verified")
            await self.grow_mounted_image(mountpoint, image)
            if initial.exists():
                # Retry after an interrupted copy. The trusted cp preserves symlinks
                # rather than following them, and hashes only the original files.
                original = await asyncio.to_thread(tree_fingerprint, initial)
                if await self.run("/usr/bin/cp", "-a", "--", str(initial) + "/.", str(mountpoint), timeout=120) != 0:
                    raise RuntimeError("Runtime data migration failed")
                migrated = await asyncio.to_thread(tree_fingerprint, mountpoint)
                if "lost+found" not in original:
                    migrated.pop("lost+found", None)
                if original != migrated:
                    raise RuntimeError("Runtime data migration was not verified")
                if await self.run("/usr/bin/sync", "--file-system", str(mountpoint), timeout=90) != 0:
                    raise RuntimeError("Runtime data migration was not committed")
                await asyncio.to_thread(shutil.rmtree, initial)
            os.chown(mountpoint, self.config.uid, self.config.gid)
            os.chmod(mountpoint, 0o700)
            for name in ("dsh-home", "workspace"):
                child = mountpoint / name
                child.mkdir(mode=0o700, exist_ok=True)
                # A live runtime owns /user and may rename a child after any
                # pathname check. Apply privileges only through a no-follow
                # directory descriptor, never a raced path to another target.
                descriptor = os.open(child, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    if not stat.S_ISDIR(os.fstat(descriptor).st_mode):
                        reject()
                    os.fchown(descriptor, self.config.uid, self.config.gid)
                    os.fchmod(descriptor, 0o700)
                finally:
                    os.close(descriptor)
            if await self.run("/usr/bin/sync", "--file-system", str(mountpoint), timeout=90) != 0:
                raise RuntimeError("Runtime filesystem was not committed")
            if not ready.exists():
                descriptor = os.open(ready, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                os.fchown(descriptor, 0, 0)
                os.fsync(descriptor)
                os.close(descriptor)
                directory_descriptor = os.open(self.base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    os.fsync(directory_descriptor)
                finally:
                    os.close(directory_descriptor)
            return mountpoint

    async def restore(self):
        """Inventory protected ready images without mounting dormant users.

        A broker restart may inherit mounts. Register them conservatively for
        later identity-checked reclamation, with a fresh full idle grace period.
        Unknown/incomplete images are never candidates for automatic unmount.
        """
        self.secure_base()
        ready_keys = []
        skipped = 0
        for marker in self.base.glob("*.ready"):
            key = marker.name[:-6]
            if USER_KEY.fullmatch(key) is None:
                continue
            try:
                image, initial, ready, _mountpoint = self.paths(key)
                self.validate_marker(ready)
                self.validate_marker(self.base / (key + ".formatted"))
                self.validate_image(image, require_reserved=False)
                checked_user_root(self.users, key)
                if initial.exists() or initial.is_symlink():
                    raise RuntimeError("Incomplete runtime volume migration")
                ready_keys.append(key)
            except (OSError, ValueError, RuntimeError):
                skipped += 1
        if skipped:
            print(json.dumps({"runtimeStorageInventory": "unverified-retained", "count": skipped}), flush=True)
        return ready_keys

    async def trim_existing(self, skip_unmounted=False):
        if not self.sparse:
            raise RuntimeError("Runtime volume trim requires sparse mode")
        self.secure_base()
        count = before_bytes = after_bytes = skipped = 0
        for image in sorted(self.base.glob("*.img")):
            key = image.name[:-4]
            if USER_KEY.fullmatch(key) is None:
                continue
            async with self.volume_lock(key):
                self.reserve_existing_image(image)
                before = self.validate_image(image)
                mountpoint = checked_user_root(self.users, key)
                if not await self.mount_identity(mountpoint, image):
                    if skip_unmounted:
                        skipped += 1
                        continue
                    raise RuntimeError("Runtime filesystem mount was not verified")
                if await self.run("/usr/sbin/fstrim", str(mountpoint), timeout=90) != 0:
                    raise RuntimeError("Runtime filesystem trim failed")
                self.reserve_existing_image(image)
                after = self.validate_image(image)
                if (after.st_dev, after.st_ino) != (before.st_dev, before.st_ino):
                    raise RuntimeError("Runtime backing file changed during trim")
                count += 1
                before_bytes += before.st_blocks * 512
                after_bytes += after.st_blocks * 512
        result = {"volumes": count, "beforeBytes": before_bytes, "afterBytes": after_bytes}
        if skip_unmounted:
            result["skippedUnmounted"] = skipped
        return result


def protected_json(path, maximum=65536):
    """Read root-controlled routing metadata without following links."""
    path = Path(path)
    if not path.is_absolute() or str(path.resolve(strict=True)) != str(path):
        raise RuntimeError("Runtime storage metadata path is not canonical")
    current = Path(path.anchor)
    for component in path.parent.parts[1:]:
        current /= component
        info = current.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            raise RuntimeError("Runtime storage metadata ancestors are not protected")
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1 or before.st_size > maximum:
            raise RuntimeError("Runtime storage metadata must be root owned and private")
        with os.fdopen(os.dup(descriptor), "rb") as stream:
            raw = stream.read(maximum + 1)
        after = path.lstat()
        if len(raw) > maximum or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
            raise RuntimeError("Runtime storage metadata changed while reading")
        return json.loads(raw.decode("utf-8", "strict"), object_pairs_hook=no_duplicate_keys)
    finally:
        os.close(descriptor)


class MountedUserVolumes(UserVolumes):
    """Keep all existing volume protections, guarded by a verified parent disk."""

    def __init__(self, config, pool, root_id, capture, run):
        super().__init__(config, capture, run)
        self.pool, self.root_id = pool, root_id

    def secure_base(self):
        self.pool.validate_root(self.root_id)
        super().secure_base()

    def reserve_image(self, image):
        self.pool.validate_root(self.root_id)
        return super().reserve_image(image)

    def reserve_existing_image(self, image):
        self.pool.validate_root(self.root_id)
        return super().reserve_existing_image(image)

    async def grow_mounted_image(self, mountpoint, image):
        self.pool.validate_root(self.root_id)
        return await super().grow_mounted_image(mountpoint, image)


class VolumePool:
    """Permanent per-user routing across explicitly identified physical disks.

    The service can clear conversations and unmount idle volumes, but cannot
    alter these root-owned placements. Missing disks never create replacement
    storage on another disk or below an unmounted mountpoint.
    """

    def __init__(self, config, capture=capture_command, run=quiet_command):
        self.config = config
        self.users = Path(config.users_root)
        self.allow_new_growth = getattr(config, "allow_new_growth", True)
        self.locks = {}
        metadata = protected_json(config.volume_storage_config)
        if not isinstance(metadata, dict) or set(metadata) != {"version", "placementRoot", "roots"} or type(metadata["version"]) is not int or metadata["version"] != 1:
            raise RuntimeError("Invalid runtime storage configuration")
        roots = metadata["roots"]
        if not isinstance(roots, list) or not 2 <= len(roots) <= 8:
            raise RuntimeError("Invalid runtime storage roots")
        self.root_specs = {}
        for entry in roots:
            required = {"id", "path", "mountpoint", "uuid"}
            if not isinstance(entry, dict) or set(entry) not in (required, required | {"filesystem", "mountRoot"}) or any(not isinstance(value, str) for value in entry.values()):
                raise RuntimeError("Invalid runtime storage root")
            identity, path, mountpoint, uuid = entry["id"], Path(entry["path"]), Path(entry["mountpoint"]), entry["uuid"]
            filesystem = entry.get("filesystem", "ext4")
            mount_root = PurePosixPath(entry.get("mountRoot", "/"))
            if not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", identity) or identity in self.root_specs or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", uuid):
                raise RuntimeError("Invalid runtime storage root identity")
            if filesystem not in ("ext4", "xfs") or not mount_root.is_absolute() or ".." in mount_root.parts or str(mount_root) != entry.get("mountRoot", "/"):
                raise RuntimeError("Invalid runtime storage mount identity")
            if not path.is_absolute() or not mountpoint.is_absolute() or ".." in path.parts or ".." in mountpoint.parts or str(path) != entry["path"] or str(mountpoint) != entry["mountpoint"] or mountpoint == Path("/") or path == mountpoint or not path.is_relative_to(mountpoint):
                raise RuntimeError("Invalid runtime storage root path")
            if any((uuid == other["uuid"] and (filesystem != other["filesystem"] or mount_root.is_relative_to(PurePosixPath(other["mountRoot"])) or PurePosixPath(other["mountRoot"]).is_relative_to(mount_root))) or path.is_relative_to(Path(other["path"])) or Path(other["path"]).is_relative_to(path) or mountpoint.is_relative_to(Path(other["mountpoint"])) or Path(other["mountpoint"]).is_relative_to(mountpoint) for other in self.root_specs.values()):
                raise RuntimeError("Runtime storage roots overlap")
            self.root_specs[identity] = {**entry, "filesystem": filesystem, "mountRoot": str(mount_root)}
        self.primary = roots[0]["id"]
        if roots[0]["path"] != config.volume_root:
            raise RuntimeError("Runtime primary volume root does not match configuration")
        placement = metadata["placementRoot"]
        if not isinstance(placement, str):
            raise RuntimeError("Invalid runtime placement path")
        self.placement_root = Path(placement)
        if not self.placement_root.is_absolute() or str(self.placement_root) != placement or ".." in self.placement_root.parts:
            raise RuntimeError("Invalid runtime placement path")
        ancestors = [identity for identity, spec in self.root_specs.items() if self.placement_root.is_relative_to(Path(spec["mountpoint"]))]
        if len(ancestors) != 1 or self.placement_root == Path(self.root_specs[ancestors[0]]["mountpoint"]) or self.placement_root.is_relative_to(self.users) or self.users.is_relative_to(self.placement_root) or any(self.placement_root.is_relative_to(Path(spec["path"])) or Path(spec["path"]).is_relative_to(self.placement_root) for spec in self.root_specs.values()):
            raise RuntimeError("Runtime placement records require a separate protected directory")
        self.placement_disk = ancestors[0]
        self.children = {}
        # Parse only after reading the current kernel snapshot. This bounded
        # single-entry cache never substitutes a timed/stale mount inventory.
        self._mountinfo_text = None
        self._mountinfo_records = None
        self._mountinfo_targets = None
        self._mountinfo_paths = None
        for identity, spec in self.root_specs.items():
            child_config = copy(config)
            child_config.volume_root = spec["path"]
            self.children[identity] = MountedUserVolumes(child_config, self, identity, capture, run)
        self.check_placement_root()

    def mount_records(self):
        text = Path("/proc/self/mountinfo").read_text()
        if text != self._mountinfo_text:
            records = mountinfo_records(text)
            targets, paths = self.index_mount_records(records)
            # Publish only a successfully parsed complete snapshot. Failed
            # reads/parses continue to fail closed, including after a hit.
            self._mountinfo_records = records
            self._mountinfo_targets = targets
            self._mountinfo_paths = paths
            self._mountinfo_text = text
        return self._mountinfo_records

    @staticmethod
    def index_mount_records(records):
        targets, paths = {}, set()
        for record in records:
            # Keep every exact match: stacked mounts must remain ambiguous.
            targets.setdefault(record["target"], []).append(record)
            # Preserve Path's original normalization for ancestor checks.
            paths.add(str(PurePosixPath(record["target"])))
        return targets, paths

    def validate_root(self, root_id, records=None):
        spec = self.root_specs[root_id]
        mountpoint, base = Path(spec["mountpoint"]), Path(spec["path"])
        records = self.mount_records() if records is None else records
        if records is self._mountinfo_records:
            targets, paths = self._mountinfo_targets, self._mountinfo_paths
        else:
            targets, paths = self.index_mount_records(records)
        exact = targets.get(str(mountpoint), ())
        if len(exact) != 1 or exact[0]["root"] != spec["mountRoot"] or exact[0]["fstype"] != spec["filesystem"] or "rw" not in exact[0]["options"].split(","):
            raise RuntimeError("Runtime storage disk is missing or not writable")
        device = Path("/dev/disk/by-uuid") / spec["uuid"]
        info = device.stat()
        if not stat.S_ISBLK(info.st_mode) or exact[0]["device"] != f"{os.major(info.st_rdev)}:{os.minor(info.st_rdev)}":
            raise RuntimeError("Runtime storage disk UUID does not match")
        if str(mountpoint.resolve(strict=True)) != str(mountpoint) or mountpoint.stat().st_dev != info.st_rdev:
            raise RuntimeError("Runtime storage mount identity changed")
        # These directories are provisioned by the administrator, never created
        # by allocation: an absent mount must not populate the OS filesystem.
        protected_directory(base)
        if base.stat().st_dev != info.st_rdev or any(str(parent) in paths for parent in (base, *base.parents) if parent != mountpoint and parent.is_relative_to(mountpoint)):
            raise RuntimeError("Runtime storage root is on an unexpected mount")
        return spec

    def check_placement_root(self, records=None):
        self.validate_root(self.placement_disk, records)
        protected_directory(self.placement_root)
        if self.placement_root.stat().st_dev != Path(self.root_specs[self.placement_disk]["path"]).stat().st_dev:
            raise RuntimeError("Runtime placement storage identity changed")

    def volume_lock(self, key):
        if not isinstance(key, str) or USER_KEY.fullmatch(key) is None:
            reject()
        return self.locks.setdefault(key, asyncio.Lock())

    def read_placement(self, key):
        self.volume_lock(key)
        # This entire method is synchronous. Share one fresh kernel snapshot
        # only within this call, never across an await or a subsequent request.
        # UUID, owner, path and device checks still run for each root.
        records = self.mount_records()
        self.check_placement_root(records)
        root_id = self._read_placement_record(key)
        if root_id is not None:
            self.validate_root(root_id, records)
            if any(identity != root_id and self.artifacts_present(child, key) for identity, child in self.children.items()):
                raise RuntimeError("Runtime user has conflicting storage locations")
        return root_id

    def _read_placement_record(self, key):
        """Caller has already verified the protected placement filesystem."""
        path = self.placement_root / (key + ".json")
        try:
            value = protected_json(path, maximum=1024)
        except FileNotFoundError:
            # A dangling symlink is corruption, never an absent assignment.
            if path.is_symlink():
                raise RuntimeError("Invalid runtime placement record") from None
            return None
        if not isinstance(value, dict) or set(value) != {"version", "key", "root"} or type(value["version"]) is not int or value["version"] != 1 or value["key"] != key or not isinstance(value["root"], str) or value["root"] not in self.children:
            raise RuntimeError("Invalid runtime placement record")
        return value["root"]

    def write_placement(self, key, root_id):
        """Commit while select_child owns the shared placement-directory lock."""
        self.volume_lock(key)
        self.check_placement_root()
        self.validate_root(root_id)
        path = self.placement_root / (key + ".json")
        temporary = self.placement_root / (".pending-" + os.urandom(16).hex())
        raw = (json.dumps({"version": 1, "key": key, "root": root_id}, separators=(",", ":")) + "\n").encode()
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            os.fchown(descriptor, 0, 0)
            with os.fdopen(os.dup(descriptor), "wb") as stream:
                stream.write(raw)
                stream.flush()
            os.fsync(descriptor)
            # All production writers hold the cross-process directory flock.
            # Rename keeps a single link even if the server crashes immediately
            # after commit, unlike link/unlink (which can strand nlink=2).
            if os.path.lexists(path):
                raise FileExistsError("Runtime placement is already permanent")
            os.rename(temporary, path)
        finally:
            os.close(descriptor)
            temporary.unlink(missing_ok=True)
        directory = os.open(self.placement_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    @asynccontextmanager
    async def placement_transaction(self):
        self.check_placement_root()
        descriptor = os.open(self.placement_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            while True:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    await asyncio.sleep(0.05)
            self.check_placement_root()
            current, actual = os.fstat(descriptor), self.placement_root.lstat()
            if (current.st_dev, current.st_ino) != (actual.st_dev, actual.st_ino):
                raise RuntimeError("Runtime placement lock changed")
            yield
        finally:
            os.close(descriptor)

    @staticmethod
    def artifacts_present(child, key):
        return any(os.path.lexists(child.base / (key + suffix)) for suffix in (".img", ".initial", ".ready", ".formatted"))

    def discover_existing(self, key):
        found = []
        for root_id, child in self.children.items():
            self.validate_root(root_id)
            if self.artifacts_present(child, key):
                found.append(root_id)
        if len(found) > 1:
            raise RuntimeError("Runtime user has conflicting storage locations")
        return found[0] if found else None

    def existing_child(self, key):
        root_id = self.read_placement(key)
        if root_id is None:
            root_id = self.discover_existing(key)
        if root_id is None:
            raise RuntimeError("Runtime user has no allocated storage")
        return self.children[root_id]

    async def select_child(self, key):
        self.volume_lock(key)
        async with self.placement_transaction():
            root_id = self.read_placement(key)
            if root_id is not None:
                return self.children[root_id]
            root_id = self.discover_existing(key)
            if root_id is None:
                mountpoint = self.users / key
                if os.path.lexists(mountpoint):
                    checked_user_root(self.users, key)
                    if any(mountpoint.iterdir()):
                        # Pre-loop legacy data stays on its original disk. The
                        # existing migration uses same-filesystem rename.
                        root_id = self.primary
                if root_id is None:
                    available = [(shutil.disk_usage(child.base).free, identity) for identity, child in self.children.items()]
                    free, root_id = max(available, key=lambda pair: pair[0])
                    if free < MIN_FREE_BYTES + VOLUME_BYTES:
                        raise RuntimeError("Insufficient runtime disk capacity")
            self.write_placement(key, root_id)
            return self.children[root_id]

    def paths(self, key):
        return self.existing_child(key).paths(key)

    async def prepare(self, key):
        async with self.volume_lock(key):
            child = await self.select_child(key)
            return await child.prepare(key)

    async def unmount_idle(self, key):
        # The broker already owns this pool's per-user lock.
        async with self.placement_transaction():
            root_id = self.read_placement(key)
            if root_id is None:
                root_id = self.discover_existing(key)
            if root_id is None:
                # stop() is also valid before a user's first successful run.
                # Such a key has nothing to unmount, but absence must be proven
                # across every configured disk, mount alias and user path.
                child = self.children[self.primary]
                targets, views = child.mounted_views(key, self.mount_records())
                if views:
                    raise RuntimeError("Unallocated runtime has mounted storage")
                for target in targets:
                    path = Path(target)
                    parent = path.parent
                    if str(parent.resolve(strict=True)) != str(parent) or not parent.is_dir():
                        raise RuntimeError("Unallocated runtime parent is not canonical")
                    if os.path.lexists(path):
                        root = checked_user_root(parent, key)
                        info = root.lstat()
                        if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700 or any(root.iterdir()):
                            raise RuntimeError("Unallocated runtime contains unverified data")
                return True
            child = self.children[root_id]
        return await child.unmount_idle(key)

    async def grow_mounted_image(self, mountpoint, image):
        image = Path(image)
        key = image.name.removesuffix(".img")
        child = self.existing_child(key)
        expected, _initial, _ready, target = child.paths(key)
        if image != expected or Path(mountpoint) != target:
            raise RuntimeError("Runtime growth storage location changed")
        return await child.grow_mounted_image(mountpoint, image)

    async def restore(self):
        # Discover both disks before exposing any inherited mount. No image or
        # user files are rewritten during the inventory.
        self.check_placement_root()
        locations = {}
        for identity, child in self.children.items():
            self.validate_root(identity)
            for suffix in (".img", ".initial", ".ready", ".formatted"):
                for path in child.base.glob("*" + suffix):
                    key = path.name[:-len(suffix)]
                    if USER_KEY.fullmatch(key):
                        locations.setdefault(key, set()).add(identity)
        for key, found in locations.items():
            assigned = self._read_placement_record(key)
            if len(found) != 1 or assigned is not None and assigned not in found:
                raise RuntimeError("Runtime placement conflicts with existing storage")
        restored = []
        for identity, child in self.children.items():
            self.validate_root(identity)
            restored.extend(await child.restore())
        return restored

    async def trim_existing(self):
        await self.restore()
        total = {"volumes": 0, "beforeBytes": 0, "afterBytes": 0, "skippedUnmounted": 0}
        for child in self.children.values():
            result = await child.trim_existing(skip_unmounted=True)
            for field in total:
                total[field] += result[field]
        return total


def make_user_volumes(config):
    return VolumePool(config) if getattr(config, "volume_storage_config", None) else UserVolumes(config)


async def confirm_container_removed(config, name):
    await quiet_command(config.docker, "rm", "--force", name)
    selector = "id=" + name if re.fullmatch(r"[a-f0-9]{12,64}", name) else "name=^" + name + "$"
    process = await asyncio.create_subprocess_exec(config.docker, "ps", "--all", "--quiet", "--filter", selector, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 12)
    except asyncio.TimeoutError:
        process.kill()
        await process.wait()
        raise RuntimeError("Runtime cleanup could not be confirmed")
    if process.returncode != 0 or output.strip():
        raise RuntimeError("Runtime cleanup could not be confirmed")


class ActiveRuntime:
    def __init__(self, key, config):
        self.key = key
        self.config = config
        self.process = None
        self.started = asyncio.Event()
        self.stopping = None

    async def stop(self):
        # A transient Docker failure must be retryable. Keep successful tasks:
        # a late finalizer for this instance must not remove its replacement.
        if self.stopping is None or (self.stopping.done() and (self.stopping.cancelled() or self.stopping.exception() is not None)):
            self.stopping = asyncio.create_task(self._stop())
        await asyncio.shield(self.stopping)

    async def _stop(self):
        await self.started.wait()
        process = self.process
        name = NAME_PREFIX + self.key
        if process is not None and process.returncode is None:
            try:
                process.terminate()
            except ProcessLookupError:
                pass
        await quiet_command(self.config.docker, "rm", "--force", name)
        if process is not None:
            try:
                await asyncio.wait_for(process.wait(), 5)
            except asyncio.TimeoutError:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
                await process.wait()
        # A second removal covers Docker's create/attach boundary during cancellation.
        await confirm_container_removed(self.config, name)


class RuntimeBroker:
    def __init__(self, config, clock=time.monotonic, reclaim_pressure=None):
        self.config = config
        self.active = {}
        self.lock = asyncio.Lock()
        self.volumes = make_user_volumes(config)
        self.stop_jobs = {}
        self.storage_leases = {}
        self.last_use = {}
        self.idle_jobs = {}
        self.clock = clock
        self.reclaim_pressure = reclaim_pressure or reclaim_io_is_healthy
        self.reclaim_pressure_paused = False

    def admission_reclamation(self, key):
        """Called under the broker lock; retry uncertainty, never discard it."""
        previous = self.idle_jobs.get(key)
        if previous is not None and previous.done() and (previous.cancelled() or previous.exception() is not None):
            # The idle timer delays optional background work, not recovery of
            # a requested user's failed check. Every waiter shares this new
            # verification, which retains the barrier again on any failure.
            previous = asyncio.create_task(self.reclaim_one(key, requires_confirmation=True, on_demand=True))
            self.idle_jobs[key] = previous
        return previous

    async def reserve_storage(self, key):
        while True:
            async with self.lock:
                reclaiming = self.admission_reclamation(key)
                if reclaiming is None:
                    self.storage_leases[key] = self.storage_leases.get(key, 0) + 1
                    self.last_use[key] = self.clock()
                    return
            # A new lease cannot race ordinary unmount. Other users remain free.
            await asyncio.shield(reclaiming)

    async def release_storage(self, key):
        async with self.lock:
            remaining = self.storage_leases.get(key, 0) - 1
            if remaining < 0:
                raise RuntimeError("Runtime storage lease accounting mismatch")
            if remaining:
                self.storage_leases[key] = remaining
            else:
                self.storage_leases.pop(key, None)
            self.last_use[key] = self.clock()

    def reclaimable(self, key, *, on_demand=False):
        return (key in self.last_use and (on_demand or self.clock() - self.last_use[key] > VOLUME_IDLE_SECONDS)
                and key not in self.active and key not in self.stop_jobs and not self.storage_leases.get(key))

    async def reclaim_one(self, key, requires_confirmation=False, *, on_demand=False):
        acquired = False
        settled = False
        reclaimed = False
        try:
            # Always broker -> per-user volume when both locks are needed.
            # Never wait for a busy volume while holding broker admission.
            volume_lock = self.volumes.volume_lock(key)
            async with self.lock:
                if not self.reclaimable(key, on_demand=on_demand) or volume_lock.locked():
                    if requires_confirmation:
                        raise RuntimeError("Runtime reclamation remains unverified")
                    settled = True
                    return False
                await volume_lock.acquire()
                acquired = True
            reclaimed = await self.volumes.unmount_idle(key)
            settled = True
            return reclaimed
        finally:
            if acquired:
                volume_lock.release()
            # A failed/cancelled unmount keeps its completed job as a barrier;
            # another idle sweep or requested operation may reverify it.
            async with self.lock:
                if settled and self.idle_jobs.get(key) is asyncio.current_task():
                    self.idle_jobs.pop(key, None)
                    if reclaimed:
                        self.last_use.pop(key, None)
                    elif acquired:
                        self.last_use[key] = self.clock()
                elif not settled and key in self.last_use:
                    # Retry uncertain mounts after another full grace period;
                    # one bad volume must not monopolize each small idle batch.
                    self.last_use[key] = self.clock()

    async def reclaim_idle_once(self):
        attempted = set()
        results = []
        for _attempt in range(VOLUME_IDLE_BATCH):
            # Check before each ordinary unmount, including inside a batch.
            # Never cancel an in-flight filesystem command or release its
            # safety barrier merely because pressure rises.
            healthy = self.reclaim_pressure()
            if not healthy:
                if not self.reclaim_pressure_paused:
                    print(json.dumps({"runtimeStorageIdle": "paused-io-pressure"}), flush=True)
                self.reclaim_pressure_paused = True
                break
            if self.reclaim_pressure_paused:
                print(json.dumps({"runtimeStorageIdle": "resumed-io-pressure"}), flush=True)
                self.reclaim_pressure_paused = False
            job = None
            async with self.lock:
                for key in sorted(self.last_use, key=self.last_use.get):
                    previous = self.idle_jobs.get(key)
                    if key in attempted or not self.reclaimable(key) or self.volumes.volume_lock(key).locked() or previous is not None and not previous.done():
                        continue
                    job = asyncio.create_task(self.reclaim_one(key, requires_confirmation=previous is not None))
                    self.idle_jobs[key] = job
                    attempted.add(key)
                    break
            if job is None:
                break
            results.extend(await asyncio.gather(job, return_exceptions=True))
        if results:
            print(json.dumps({"runtimeStorageIdle": "checked", "reclaimed": sum(result is True for result in results),
                              "retained": sum(result is False for result in results),
                              "unverified": sum(isinstance(result, BaseException) for result in results)}), flush=True)

    async def watch_idle_volumes(self):
        while True:
            await asyncio.sleep(VOLUME_IDLE_INTERVAL_SECONDS)
            await self.reclaim_idle_once()

    async def register_runtime(self, key):
        while True:
            async with self.lock:
                reclaiming = self.admission_reclamation(key)
                if reclaiming is None:
                    if key in self.active or key in self.stop_jobs or (self.config.max_active > 0 and len(self.active) >= self.config.max_active):
                        reject()
                    runtime = ActiveRuntime(key, self.config)
                    self.active[key] = runtime
                    self.last_use[key] = self.clock()
                    return runtime
            await asyncio.shield(reclaiming)

    async def stop_runtime(self, runtime):
        await runtime.stop()
        async with self.lock:
            if self.active.get(runtime.key) is runtime:
                del self.active[runtime.key]
                self.last_use[runtime.key] = self.clock()

    async def grow_active_volumes_once(self):
        """Check only ready live instances; growth never stops an active task."""
        for runtime in list(self.active.values()):
            # A complete/healthy volume takes the synchronous fast path below.
            # Yield outside every broker/volume lock so a large retained pool
            # cannot monopolize the relay event loop. Recheck identity after it.
            await asyncio.sleep(0)
            if self.active.get(runtime.key) is not runtime or not runtime.started.is_set() or runtime.process is None or runtime.process.returncode is not None or runtime.stopping is not None:
                continue
            try:
                # Cheap host metadata only; never traverse or read user files.
                async with self.volumes.volume_lock(runtime.key):
                    if self.active.get(runtime.key) is not runtime or runtime.stopping is not None:
                        continue
                    image, _initial, _ready, mountpoint = self.volumes.paths(runtime.key)
                    if await self.volumes.grow_mounted_image(mountpoint, image):
                        print(json.dumps({"runtimeStorageGrowth": "completed"}), flush=True)
            except (OSError, ValueError, RuntimeError):
                # One unsafe/unavailable volume must not stop another user's
                # runtime or the watcher. A later pass retries partial growth.
                print(json.dumps({"runtimeStorageGrowth": "retry-required"}), flush=True)

    async def watch_active_volumes(self):
        while True:
            await asyncio.sleep(VOLUME_GROWTH_INTERVAL_SECONDS)
            await self.grow_active_volumes_once()

    async def stop_key(self, key):
        while True:
            async with self.lock:
                reclaiming = self.admission_reclamation(key)
                if reclaiming is None:
                    job = self.stop_jobs.get(key)
                    if job is None or job.done():
                        running = self.active.get(key)
                        async def perform():
                            if running is not None:
                                await self.stop_runtime(running)
                            else:
                                await confirm_container_removed(self.config, NAME_PREFIX + key)
                            # A failed cleanup remains a barrier until a later
                            # stop request confirms container removal.
                            async with self.lock:
                                if self.stop_jobs.get(key) is asyncio.current_task():
                                    del self.stop_jobs[key]
                                    self.last_use[key] = self.clock()
                        job = asyncio.create_task(perform())
                        self.stop_jobs[key] = job
                    break
            await asyncio.shield(reclaiming)
        await asyncio.shield(job)

    async def handle(self, reader, writer):
        runtime = None
        storage_key = None
        ready = False
        tasks = []
        try:
            peer = writer.get_extra_info("socket")
            _pid, uid, _gid = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
            if uid != self.config.uid:
                reject()
            raw = await asyncio.wait_for(reader.readline(), 5)
            request = validate_request(raw)
            key = request["key"]
            if request["action"] == "stop":
                await self.stop_key(key)
                writer.write(b'{"ok":true}\n')
                await writer.drain()
                return
            if request["action"] == "storage":
                await self.reserve_storage(key)
                storage_key = key
                await self.volumes.prepare(key)
                writer.write(b'{"ok":true}\n')
                await writer.drain()
                ready = True
                # This is a lifetime lease, not an arbitrary file protocol.
                # EOF releases it; any extra client data is invalid.
                if await reader.read(1):
                    reject()
                return
            runtime = await self.register_runtime(key)
            try:
                await self.volumes.prepare(key)
                argv = docker_arguments(request, self.config)
                runtime.process = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            finally:
                runtime.started.set()
            process = runtime.process
            writer.write(b'{"ok":true}\n')
            await writer.drain()
            ready = True

            async def incoming():
                try:
                    await bounded_copy(reader, process.stdin, StreamBudget())
                except (ConnectionError, BrokenPipeError):
                    pass
                finally:
                    process.stdin.close()

            async def outgoing():
                await bounded_copy(process.stdout, writer, StreamBudget())

            tasks = [asyncio.create_task(incoming()), asyncio.create_task(outgoing())]
            done, _pending = await asyncio.wait(tasks[:2], return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
            if tasks[0] in done:
                # stdin EOF gets a short graceful window, then the entire container dies.
                try:
                    await asyncio.wait_for(asyncio.shield(tasks[1]), 10)
                except asyncio.TimeoutError:
                    pass
        except (ValueError, UnicodeError, OSError, RuntimeError, asyncio.TimeoutError, asyncio.LimitOverrunError, ConnectionError, BrokenPipeError):
            if not ready:
                writer.write(b'{"ok":false}\n')
                try:
                    await writer.drain()
                except (ConnectionError, BrokenPipeError):
                    pass
        finally:
            try:
                for task in tasks:
                    task.cancel()
                if tasks:
                    await asyncio.gather(*tasks, return_exceptions=True)
                if runtime is not None:
                    await self.stop_runtime(runtime)
            finally:
                if storage_key is not None:
                    releasing = asyncio.create_task(self.release_storage(storage_key))
                    # Even repeated cancellation cannot strand a reference count.
                    while not releasing.done():
                        try:
                            await asyncio.shield(releasing)
                        except asyncio.CancelledError:
                            continue
                    releasing.result()
                writer.close()
                try:
                    await writer.wait_closed()
                except (ConnectionError, BrokenPipeError):
                    pass

    async def cleanup_stale(self):
        process = await asyncio.create_subprocess_exec(self.config.docker, "ps", "--all", "--quiet", "--filter", "label=" + LABEL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        output, _ = await asyncio.wait_for(process.communicate(), 15)
        if process.returncode != 0:
            raise RuntimeError("Docker runtime is unavailable")
        for identifier in output.decode("ascii", "strict").splitlines():
            if re.fullmatch(r"[a-f0-9]{12,64}", identifier):
                await confirm_container_removed(self.config, identifier)

    async def resolve_network_gateway(self):
        process = await asyncio.create_subprocess_exec(self.config.docker, "network", "inspect", "--format", "{{json .IPAM.Config}}", self.config.network, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        output, _ = await asyncio.wait_for(process.communicate(), 15)
        if process.returncode != 0 or len(output) > 16384:
            raise RuntimeError("Managed runtime network is unavailable")
        self.config.host_gateway = validated_network_gateway(output)

    async def serve(self):
        task = asyncio.current_task()
        loop = asyncio.get_running_loop()
        for signum in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(signum, task.cancel)
        await self.cleanup_stale()
        await self.resolve_network_gateway()
        restored = await self.volumes.restore()
        self.last_use.update((key, self.clock()) for key in restored)
        target = Path(self.config.socket)
        target.parent.mkdir(mode=0o750, parents=True, exist_ok=True)
        parent_info = target.parent.lstat()
        if stat.S_ISLNK(parent_info.st_mode) or parent_info.st_uid != 0 or parent_info.st_mode & 0o022:
            raise RuntimeError("Runtime socket directory must be root owned and protected")
        os.chown(target.parent, 0, self.config.gid)
        os.chmod(target.parent, 0o750)
        if target.exists() or target.is_symlink():
            existing = target.lstat()
            if not stat.S_ISSOCK(existing.st_mode) or existing.st_uid != 0:
                raise RuntimeError("Unexpected runtime socket target")
            target.unlink()
        server = await asyncio.start_unix_server(self.handle, path=str(target), limit=HEADER_LIMIT)
        os.chown(target, 0, self.config.gid)
        os.chmod(target, 0o660)
        growth_watcher = asyncio.create_task(self.watch_active_volumes()) if self.volumes.allow_new_growth else None
        idle_watcher = asyncio.create_task(self.watch_idle_volumes())
        try:
            async with server:
                await server.serve_forever()
        finally:
            idle_watcher.cancel()
            await asyncio.gather(idle_watcher, return_exceptions=True)
            if growth_watcher is not None:
                growth_watcher.cancel()
                await asyncio.gather(growth_watcher, return_exceptions=True)
            await asyncio.gather(*(runtime.stop() for runtime in list(self.active.values())), return_exceptions=True)
            target.unlink(missing_ok=True)


def validated_network_gateway(output):
    configuration = json.loads(output.decode("utf-8", "strict"), object_pairs_hook=no_duplicate_keys)
    if not isinstance(configuration, list):
        reject()
    gateways = []
    for entry in configuration:
        if not isinstance(entry, dict):
            reject()
        address = ipaddress.ip_address(entry.get("Gateway", ""))
        subnet = ipaddress.ip_network(entry.get("Subnet", ""), strict=True)
        if address.version == 6:
            continue
        if subnet.version != 4 or address not in subnet or not address.is_private or address.is_loopback or address.is_link_local or address == subnet.network_address or address == subnet.broadcast_address:
            reject()
        gateways.append(str(address))
    if len(gateways) != 1:
        reject()
    return gateways[0]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", default="/run/deepseeknb/runtime.sock")
    parser.add_argument("--users-root", default="/var/lib/deepseeknb/users")
    parser.add_argument("--volume-root", default="/var/lib/deepseeknb-runtime/volumes")
    parser.add_argument("--volume-storage-config", help="Protected JSON disk identities and permanent per-user storage placements")
    parser.add_argument("--service-user", default="deepseeknb")
    parser.add_argument("--image", default="deepseeknb-tools:icp-lookup-fix-20261024")
    parser.add_argument("--network", default="deepseeknb-tools")
    parser.add_argument("--docker", default="/usr/bin/docker")
    parser.add_argument("--max-active", type=int, default=0, help="Maximum concurrent runtimes (0 disables the limit)")
    parser.add_argument("--sparse-volumes", action="store_true", help="Allocate 1 GiB user volumes on demand and allow trusted TRIM")
    parser.add_argument("--trim-volumes", action="store_true", help="Trim verified existing sparse volumes and report aggregate disk usage")
    config = parser.parse_args()
    if os.geteuid() != 0 or not 0 <= config.max_active <= 64:
        raise SystemExit("Runtime broker requires a protected root service")
    account = pwd.getpwnam(config.service_user)
    config.uid, config.gid = account.pw_uid, account.pw_gid
    if config.trim_volumes:
        if not config.sparse_volumes:
            raise SystemExit("Runtime volume trim requires --sparse-volumes")
        print(json.dumps(asyncio.run(make_user_volumes(config).trim_existing())))
        return
    try:
        asyncio.run(RuntimeBroker(config).serve())
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass


if __name__ == "__main__":
    main()
