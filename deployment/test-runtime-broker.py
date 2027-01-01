#!/usr/bin/env python3
"""Offline Linux checks for privileged broker request and mount confinement."""

import importlib.util
import json
import asyncio
import os
from pathlib import Path
import shutil
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

spec = importlib.util.spec_from_file_location("runtime_broker", Path(__file__).with_name("runtime-broker.py"))
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)


class BrokerSecurityTests(unittest.TestCase):
    def setUp(self):
        self.request = {"action": "run", "key": "a" * 24, "scopeKey": "b" * 64, "model": "test-model", "contextWindow": 128000, "maxTokens": 4096}

    def encode(self, request):
        return (json.dumps(request) + "\n").encode()

    def test_protocol_accepts_only_scoped_run_or_stop(self):
        self.assertEqual(broker.validate_request(self.encode(self.request)), self.request)
        self.assertEqual(broker.validate_request(self.encode({"action": "stop", "key": self.request["key"]})), {"action": "stop", "key": self.request["key"]})
        for change in ({"key": "../host"}, {"scopeKey": "upstream-secret"}, {"model": "x\n--privileged"}, {"maxTokens": True}, {"maxTokens": "4096"}, {"contextWindow": 2097153}, {"maxTokens": 65537}, {"image": "custom"}, {"args": ["--privileged"]}, {"mount": "/etc"}, {"action": "exec"}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                broker.validate_request(self.encode(dict(self.request, **change)))

    def test_duplicate_headers_and_overlong_headers_are_rejected(self):
        for raw in (b'{"action":"stop","key":"' + b"a" * 24 + b'","key":"' + b"b" * 24 + b'"}\n', b"x" * 4097 + b"\n", b'{"action":"stop"}'):
            with self.assertRaises(ValueError):
                broker.validate_request(raw)

    @unittest.skipUnless(os.name == "posix", "Linux symlink permissions")
    def test_the_mount_root_and_its_parents_cannot_be_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve() / "users"
            base.mkdir()
            user = base / self.request["key"]
            user.mkdir()
            self.assertEqual(broker.checked_user_root(base, self.request["key"]), user)
            user.rmdir()
            user.symlink_to(base, target_is_directory=True)
            with self.assertRaises(ValueError):
                broker.checked_user_root(base, self.request["key"])
            user.unlink()
            alias = Path(tmp).resolve() / "alias"
            alias.symlink_to(base, target_is_directory=True)
            with self.assertRaises(ValueError):
                broker.checked_user_root(alias, self.request["key"])

    def test_docker_flags_are_fixed_and_expose_only_the_users_mount_and_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve() / "users"
            user = base / self.request["key"]
            user.mkdir(parents=True)
            config = SimpleNamespace(users_root=str(base), docker="/usr/bin/docker", uid=1001, gid=1001, network="deepseeknb-tools", image="deepseeknb-tools:20261009", host_gateway="172.30.0.1")
            argv = broker.docker_arguments(self.request, config)
            mounts = [argv[i + 1] for i, value in enumerate(argv[:-1]) if value == "--mount"]
            self.assertEqual(mounts, [f"type=bind,src={user},dst=/user", "type=bind,src=/opt/deepseeknb/target-guard/target-v2/data,dst=/app/target-data,readonly"])
            self.assertIn("--read-only", argv)
            self.assertIn("no-new-privileges", argv)
            self.assertIn("ALL", argv)
            self.assertIn("2048m", argv)
            self.assertIn("192", argv)
            self.assertIn("/tmp:rw,exec,nosuid,nodev,size=256m", argv)
            self.assertIn("none", argv)
            self.assertIn("host.docker.internal:172.30.0.1", argv)
            self.assertNotIn("--privileged", argv)
            self.assertNotIn("--pid", argv)
            self.assertNotIn("--volume", argv)
            self.assertNotIn("host", argv)
            self.assertFalse(any("docker.sock" in arg or "bot.env" in arg or "prompt" in arg or "token-ledger" in arg for arg in argv))
            self.assertIn("TELEGRAM_LLM_API_KEY=" + self.request["scopeKey"], argv)
            self.assertEqual(argv[-5:], ["/app/node_modules/@deepseek-ai/dsh/lib/bin.js", "--profile", "sdk", "--patch", "/app/config/telegram-tools.cordis.yml"])

    def test_gateway_is_derived_from_the_managed_network_and_must_be_a_single_private_ipv4(self):
        self.assertEqual(broker.validated_network_gateway(b'[{"Subnet":"172.30.0.0/16","Gateway":"172.30.0.1"}]'), "172.30.0.1")
        for output in (b'[]', b'[{"Subnet":"172.30.0.0/16","Gateway":"127.0.0.1"}]', b'[{"Subnet":"169.254.0.0/16","Gateway":"169.254.0.1"}]', b'[{"Subnet":"8.8.8.0/24","Gateway":"8.8.8.1"}]', b'[{"Subnet":"172.30.0.0/16","Gateway":"172.31.0.1"}]', b'[{"Subnet":"172.30.0.0/16","Gateway":"172.30.0.1"},{"Subnet":"172.31.0.0/16","Gateway":"172.31.0.1"}]'):
            with self.subTest(output=output), self.assertRaises(ValueError):
                broker.validated_network_gateway(output)


class StreamBudgetTests(unittest.IsolatedAsyncioTestCase):
    def test_fragmented_lines_are_bounded_without_buffering(self):
        budget = broker.StreamBudget(frame_limit=8, lifetime_limit=100, minute_limit=100)
        budget.consume(b"abcd")
        budget.consume(b"efg\n")
        budget.consume(b"12345678")
        with self.assertRaises(RuntimeError):
            budget.consume(b"9")

    def test_many_small_lines_still_hit_lifetime_and_event_limits(self):
        budget = broker.StreamBudget(frame_limit=20, lifetime_limit=12, minute_limit=100)
        for _ in range(3):
            budget.consume(b"abc\n")
        with self.assertRaises(RuntimeError):
            budget.consume(b"abc\n")
        events = broker.StreamBudget(line_limit=2)
        events.consume(b"x\nx\n")
        with self.assertRaises(RuntimeError):
            events.consume(b"x\n")

    def test_rolling_minute_limit_expires_and_bucket_memory_is_bounded(self):
        now = [3]
        budget = broker.StreamBudget(frame_limit=20000, lifetime_limit=20000, minute_limit=10000, clock=lambda: now[0])
        for _ in range(10000):
            budget.consume(b"x")
        self.assertEqual(len(budget.window), 1)
        with self.assertRaises(RuntimeError):
            budget.consume(b"x")
        now[0] = 64
        budget.consume(b"x")
        self.assertEqual(budget.window_bytes, 1)

    async def test_oversized_chunk_is_never_forwarded_to_host(self):
        reader = SimpleNamespace(read=AsyncMock(side_effect=[b"abc", b"defgh", b""]))
        writer = SimpleNamespace(write=Mock(), drain=AsyncMock())
        with self.assertRaises(RuntimeError):
            await broker.bounded_copy(reader, writer, broker.StreamBudget(frame_limit=7))
        writer.write.assert_called_once_with(b"abc")


class LoopDiscardTests(unittest.TestCase):
    def test_verified_loop_queue_is_set_to_zero_and_read_back(self):
        with patch.object(broker.os, "O_NOFOLLOW", 0, create=True), patch.object(broker.os, "open", side_effect=[91, 92]) as opened, patch.object(broker.os, "write", return_value=2) as write, patch.object(broker.os, "read", return_value=b"0\n") as read, patch.object(broker.os, "close") as close:
            broker.disable_loop_discard("/dev/loop7")
        expected = Path("/sys/block/loop7/queue/discard_max_bytes")
        self.assertEqual([call.args[0] for call in opened.call_args_list], [expected, expected])
        write.assert_called_once_with(91, b"0\n")
        read.assert_called_once_with(92, 64)
        self.assertEqual([call.args[0] for call in close.call_args_list], [91, 92])

    def test_invalid_or_arbitrary_loop_paths_never_touch_sysfs(self):
        with patch.object(broker.os, "open") as opened:
            for source in ("/dev/sda", "/dev/loop7/../../sda", "/dev/loop7\n", "/dev/loop-1", "/dev/loop7p1", "/sys/block/loop7"):
                with self.subTest(source=source), self.assertRaises(ValueError):
                    broker.disable_loop_discard(source)
        opened.assert_not_called()

    def test_queue_write_or_readback_failure_is_fail_closed_and_closes_descriptors(self):
        with patch.object(broker.os, "O_NOFOLLOW", 0, create=True), patch.object(broker.os, "open", side_effect=[91, 92]), patch.object(broker.os, "write", return_value=2), patch.object(broker.os, "read", return_value=b"4096\n"), patch.object(broker.os, "close") as close:
            with self.assertRaises(RuntimeError):
                broker.disable_loop_discard("/dev/loop7")
        self.assertEqual([call.args[0] for call in close.call_args_list], [91, 92])
        with patch.object(broker.os, "O_NOFOLLOW", 0, create=True), patch.object(broker.os, "open", side_effect=[91, PermissionError()]), patch.object(broker.os, "write", return_value=2), patch.object(broker.os, "close") as close:
            with self.assertRaises(RuntimeError):
                broker.disable_loop_discard("/dev/loop7")
        close.assert_called_once_with(91)


@unittest.skipUnless(os.name == "posix", "Loop filesystem contracts require Linux filesystem semantics")
class VolumeContractTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve() / "volumes"
        self.users = Path(self.tmp.name).resolve() / "users"
        self.base.mkdir(mode=0o700)
        self.users.mkdir(mode=0o700)
        self.key = "a" * 24
        self.config = SimpleNamespace(volume_root=str(self.base), users_root=str(self.users), uid=os.getuid(), gid=os.getgid())
        self.volumes = broker.UserVolumes(self.config)
        patcher = patch.object(broker, "disable_loop_discard")
        self.discard = patcher.start()
        self.addCleanup(patcher.stop)

    def marker(self, path):
        path.touch(mode=0o600)
        path.chmod(0o600)

    def existing_image(self, ready=False):
        # Keep the backing file real: prepare now checks its descriptor and
        # capacity before considering authorized growth. A zero-byte marker
        # with validate_image mocked out is no longer a valid mounted fixture.
        # Scale only the allocation unit so offline tests reserve 64 KiB,
        # retaining the production ownership, mode, inode and allocation checks.
        patcher = patch.object(broker, "VOLUME_BYTES", 65536)
        patcher.start()
        self.addCleanup(patcher.stop)
        image, initial, marker, mountpoint = self.volumes.paths(self.key)
        self.marker(image)
        with image.open("r+b") as stream:
            stream.write(b"synthetic backing fixture")
            os.posix_fallocate(stream.fileno(), 0, broker.VOLUME_BYTES)
        self.volumes.validate_image(image)
        self.marker(self.base / (self.key + ".formatted"))
        if ready:
            self.marker(marker)
        self.volumes.reserve_existing_image = Mock(wraps=self.volumes.reserve_existing_image)
        mountpoint.mkdir(mode=0o700)
        return image, initial, marker, mountpoint

    def test_image_allocation_reserves_one_gib_and_keeps_fifteen_gib_host_free(self):
        image = self.volumes.paths(self.key)[0]
        with patch.object(broker.shutil, "disk_usage", return_value=SimpleNamespace(free=broker.MIN_FREE_BYTES + broker.VOLUME_BYTES - 1)):
            with self.assertRaises(RuntimeError):
                self.volumes.reserve_image(image)
        self.assertFalse(image.exists())
        with patch.object(broker.shutil, "disk_usage", return_value=SimpleNamespace(free=broker.MIN_FREE_BYTES + broker.VOLUME_BYTES)), patch.object(broker.os, "posix_fallocate", side_effect=lambda descriptor, _offset, length: os.ftruncate(descriptor, length)) as allocate:
            self.volumes.reserve_image(image)
        self.assertEqual(allocate.call_args.args[1:], (0, broker.VOLUME_BYTES))
        self.assertEqual(image.stat().st_size, broker.VOLUME_BYTES)
        self.assertEqual(image.stat().st_mode & 0o777, 0o600)
        self.assertEqual(image.stat().st_uid, 0)

    def test_sparse_or_symlink_replacements_are_not_trusted_backing_files(self):
        image = self.volumes.paths(self.key)[0]
        with image.open("wb") as stream:
            stream.truncate(broker.VOLUME_BYTES)
        image.chmod(0o600)
        with self.assertRaises(RuntimeError):
            self.volumes.validate_image(image)
        image.unlink()
        image.symlink_to(self.users, target_is_directory=True)
        with self.assertRaises(RuntimeError):
            self.volumes.validate_image(image)

    async def test_mount_verification_requires_ext4_loop_and_the_exact_backing_image(self):
        image, _initial, _ready, mountpoint = self.volumes.paths(self.key)
        self.volumes.capture = AsyncMock(return_value=json.dumps({"filesystems": [{"target": str(self.users), "source": "/dev/root", "fstype": "ext4"}]}).encode())
        self.assertFalse(await self.volumes.mount_identity(mountpoint, image))
        self.volumes.capture = AsyncMock(return_value=json.dumps({"filesystems": [{"target": str(mountpoint), "source": "/dev/root", "fstype": "ext4"}]}).encode())
        with self.assertRaises(RuntimeError):
            await self.volumes.mount_identity(mountpoint, image)
        correct = json.dumps({"filesystems": [{"target": str(mountpoint), "source": "/dev/loop7", "fstype": "ext4"}]}).encode()
        self.volumes.capture = AsyncMock(side_effect=[correct, b"/different/image\n"])
        with self.assertRaises(RuntimeError):
            await self.volumes.mount_identity(mountpoint, image)
        self.volumes.capture = AsyncMock(side_effect=[correct, str(image).encode() + b"\n"])
        self.assertTrue(await self.volumes.mount_identity(mountpoint, image))
        self.discard.assert_called_once_with("/dev/loop7")

    async def test_ready_mounted_volume_restores_reservation_without_formatting_or_replacing_history(self):
        image, _initial, _ready, mountpoint = self.existing_image(ready=True)
        (mountpoint / "dsh-home").mkdir(mode=0o700)
        history = mountpoint / "dsh-home/history.json"
        history.write_text("retained mounted history", encoding="utf-8")
        before = image.stat()
        before_bytes = image.read_bytes()
        self.volumes.mount_identity = AsyncMock(return_value=True)
        self.volumes.reserve_image = Mock(side_effect=AssertionError("must not allocate existing volume"))
        self.volumes.run = AsyncMock(return_value=0)
        self.assertEqual(await self.volumes.prepare(self.key), mountpoint)
        self.assertTrue((mountpoint / "dsh-home").is_dir())
        self.assertTrue((mountpoint / "workspace").is_dir())
        self.assertEqual(history.read_text(), "retained mounted history")
        self.assertEqual(image.read_bytes(), before_bytes)
        self.assertEqual((image.stat().st_dev, image.stat().st_ino), (before.st_dev, before.st_ino))
        self.volumes.validate_image(image)
        self.volumes.reserve_existing_image.assert_called_once()
        self.volumes.run.assert_awaited_once_with("/usr/bin/sync", "--file-system", str(mountpoint), timeout=90)

    def sparse_history_image(self, length=65536):
        image = self.volumes.paths(self.key)[0]
        with image.open("wb") as stream:
            stream.write(b"preserved history bytes")
            stream.truncate(length)
        image.chmod(0o600)
        return image

    def test_sparse_existing_image_is_reserved_in_place_without_overwriting_history(self):
        image = self.sparse_history_image()
        before = image.stat()
        with patch.object(broker, "VOLUME_BYTES", 65536), patch.object(broker.shutil, "disk_usage", return_value=SimpleNamespace(free=broker.MIN_FREE_BYTES + 65536)), patch.object(broker.os, "posix_fallocate", wraps=os.posix_fallocate) as allocate:
            self.volumes.reserve_existing_image(image)
            self.volumes.validate_image(image)
        allocate.assert_called_once()
        self.assertEqual(allocate.call_args.args[1:], (0, 65536))
        self.assertEqual(image.read_bytes()[:23], b"preserved history bytes")
        self.assertEqual((image.stat().st_dev, image.stat().st_ino), (before.st_dev, before.st_ino))
        self.assertGreaterEqual(image.stat().st_blocks * 512, 65536)

    def test_sparse_repair_checks_missing_blocks_against_the_host_free_reserve(self):
        image = self.sparse_history_image()
        before = image.read_bytes()
        missing = 65536 - image.stat().st_blocks * 512
        with patch.object(broker, "VOLUME_BYTES", 65536), patch.object(broker.shutil, "disk_usage", return_value=SimpleNamespace(free=broker.MIN_FREE_BYTES + missing - 1)), patch.object(broker.os, "posix_fallocate") as allocate:
            with self.assertRaises(RuntimeError):
                self.volumes.reserve_existing_image(image)
        allocate.assert_not_called()
        self.assertEqual(image.read_bytes(), before)

    def test_invalid_image_identity_or_permissions_cannot_trigger_reallocation(self):
        image = self.sparse_history_image()
        with patch.object(broker, "VOLUME_BYTES", 65536), patch.object(broker.os, "posix_fallocate") as allocate:
            image.chmod(0o644)
            with self.assertRaises(RuntimeError):
                self.volumes.reserve_existing_image(image)
            image.chmod(0o600)
            alias = self.base / "alias.img"
            os.link(image, alias)
            with self.assertRaises(RuntimeError):
                self.volumes.reserve_existing_image(image)
            alias.unlink()
            image.unlink()
            image.symlink_to(self.users, target_is_directory=True)
            with self.assertRaises(RuntimeError):
                self.volumes.reserve_existing_image(image)
        allocate.assert_not_called()

    def test_failed_reallocation_preserves_the_existing_backing_file(self):
        image = self.sparse_history_image()
        before = image.read_bytes()
        with patch.object(broker, "VOLUME_BYTES", 65536), patch.object(broker.shutil, "disk_usage", return_value=SimpleNamespace(free=broker.MIN_FREE_BYTES + 65536)), patch.object(broker.os, "posix_fallocate", side_effect=OSError("allocation failure")):
            with self.assertRaises(RuntimeError):
                self.volumes.reserve_existing_image(image)
        self.assertTrue(image.exists())
        self.assertEqual(image.read_bytes(), before)

    async def test_ready_sparse_volume_recovers_without_any_mkfs_call(self):
        image = self.sparse_history_image()
        _image, _initial, ready, mountpoint = self.volumes.paths(self.key)
        self.marker(self.base / (self.key + ".formatted"))
        self.marker(ready)
        mountpoint.mkdir(mode=0o700)
        self.volumes.mount_identity = AsyncMock(return_value=True)
        self.volumes.run = AsyncMock(return_value=0)
        with patch.object(broker, "VOLUME_BYTES", 65536), patch.object(broker.shutil, "disk_usage", return_value=SimpleNamespace(free=broker.MIN_FREE_BYTES + 65536)):
            await self.volumes.prepare(self.key)
            self.volumes.validate_image(image)
        self.assertEqual(image.read_bytes()[:23], b"preserved history bytes")
        self.volumes.run.assert_awaited_once_with("/usr/bin/sync", "--file-system", str(mountpoint), timeout=90)

    async def test_mkfs_zeroout_holes_are_reserved_again_before_the_formatted_marker(self):
        image, _initial, ready, mountpoint = self.volumes.paths(self.key)
        commands = []
        async def command(*argv, **_kwargs):
            commands.append(argv)
            if argv[0] == "/usr/sbin/mkfs.ext4":
                # Simulate mkfs zeroout leaving a hole even with nodiscard.
                with image.open("wb") as stream:
                    stream.write(b"filesystem header")
                    stream.truncate(65536)
            return 0
        self.volumes.run = command
        self.volumes.mount_identity = AsyncMock(return_value=True)
        with patch.object(broker, "VOLUME_BYTES", 65536), patch.object(broker.shutil, "disk_usage", return_value=SimpleNamespace(free=broker.MIN_FREE_BYTES + 65536)), patch.object(broker.os, "posix_fallocate", wraps=os.posix_fallocate) as allocate:
            await self.volumes.prepare(self.key)
            self.volumes.validate_image(image)
        self.assertGreaterEqual(allocate.call_count, 3)
        self.assertEqual(image.read_bytes()[:17], b"filesystem header")
        self.assertTrue(ready.exists())
        self.assertEqual(sum(argv[0] == "/usr/sbin/mkfs.ext4" for argv in commands), 1)
        self.assertIn(("/usr/sbin/mkfs.ext4", "-q", "-F", "-m", "0", "-E", "nodiscard,lazy_itable_init=0,lazy_journal_init=0", str(image)), commands)
        self.assertIn(("/usr/bin/mount", "-t", "ext4", "-o", "loop,nodev,nosuid,nodiscard", str(image), str(mountpoint)), commands)

    async def test_migration_verifies_contents_and_removes_the_original_only_after_success(self):
        _image, initial, ready, mountpoint = self.existing_image()
        old = mountpoint / "dsh-home"
        old.mkdir(mode=0o700)
        (old / "history.json").write_text("test history", encoding="utf-8")
        self.volumes.mount_identity = AsyncMock(side_effect=[False, True])
        async def command(*argv, **_kwargs):
            if argv[0] == "/usr/bin/cp":
                shutil.copytree(initial, mountpoint, dirs_exist_ok=True, symlinks=True)
            return 0
        self.volumes.run = command
        await self.volumes.prepare(self.key)
        self.assertEqual((mountpoint / "dsh-home/history.json").read_text(), "test history")
        self.assertFalse(initial.exists())
        self.assertTrue(ready.exists())
        self.assertEqual(ready.stat().st_mode & 0o777, 0o600)

    async def test_failed_copy_verification_retains_the_original_and_can_resume(self):
        _image, initial, ready, mountpoint = self.existing_image()
        (mountpoint / "history.json").write_text("original history", encoding="utf-8")
        self.volumes.mount_identity = AsyncMock(side_effect=[False, True])
        self.volumes.run = AsyncMock(return_value=0)
        with self.assertRaises(RuntimeError):
            await self.volumes.prepare(self.key)
        self.assertTrue(initial.exists())
        self.assertFalse(ready.exists())
        self.assertEqual((initial / "history.json").read_text(), "original history")
        self.volumes.mount_identity = AsyncMock(return_value=True)
        async def command(*_argv, **_kwargs):
            if _argv[0] == "/usr/bin/cp":
                shutil.copytree(initial, mountpoint, dirs_exist_ok=True, symlinks=True)
            return 0
        self.volumes.run = command
        await self.volumes.prepare(self.key)
        self.assertFalse(initial.exists())
        self.assertTrue(ready.exists())


class StopRaceTests(unittest.IsolatedAsyncioTestCase):
    async def test_no_active_cleanup_blocks_new_runtime_until_removal_is_confirmed(self):
        config = SimpleNamespace(users_root="/var/lib/deepseeknb/users", volume_root="/var/lib/deepseeknb-runtime/volumes", uid=1001, max_active=6)
        runtime = broker.RuntimeBroker(config)
        key = "a" * 24
        entered, release = asyncio.Event(), asyncio.Event()
        async def cleanup(*_args):
            entered.set()
            await release.wait()
        with patch.object(broker, "confirm_container_removed", side_effect=cleanup):
            stopping = asyncio.create_task(runtime.stop_key(key))
            await entered.wait()
            self.assertIn(key, runtime.stop_jobs)
            request = {"action": "run", "key": key, "scopeKey": "b" * 64, "model": "test", "contextWindow": 128000, "maxTokens": 4096}
            reader = SimpleNamespace(readline=AsyncMock(return_value=(json.dumps(request) + "\n").encode()))
            sock = SimpleNamespace(getsockopt=lambda *_args: struct.pack("3i", 123, 1001, 1001))
            writer = SimpleNamespace(get_extra_info=lambda _name: sock, write=Mock(), drain=AsyncMock(), close=Mock(), wait_closed=AsyncMock())
            runtime.volumes.prepare = AsyncMock()
            with patch.object(broker.socket, "SO_PEERCRED", 17, create=True):
                await runtime.handle(reader, writer)
            writer.write.assert_called_once_with(b'{"ok":false}\n')
            runtime.volumes.prepare.assert_not_awaited()
            release.set()
            await stopping
            self.assertNotIn(key, runtime.stop_jobs)


if __name__ == "__main__":
    unittest.main()
