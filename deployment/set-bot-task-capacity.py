"""Remove the host task cap for persistent per-user Node launchers, without restart."""

import json
import os
from pathlib import Path
import subprocess


SERVICE = "deepseeknb-bot.service"


def service_state():
    output = subprocess.check_output([
        "systemctl", "show", SERVICE,
        "--property=ActiveState,MainPID,InvocationID,ControlGroup,TasksCurrent,TasksMax",
    ], text=True, timeout=15)
    return dict(line.split("=", 1) for line in output.splitlines())


if os.geteuid() != 0:
    raise SystemExit("Task capacity configuration requires root")

before = service_state()
if before["ActiveState"] != "active" or int(before["MainPID"]) <= 0:
    raise SystemExit("Bot must be active for online task capacity verification")

# Node threads count toward TasksMax, independently of the Docker PID limit.
subprocess.run([
    "systemctl", "set-property", SERVICE, "TasksMax=infinity",
], check=True, timeout=30)
subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=30)

after = service_state()
if after["TasksMax"] != "infinity" or after["ActiveState"] != "active":
    raise RuntimeError("Bot task capacity was not applied")
if any(before[key] != after[key] for key in ("MainPID", "InvocationID")):
    raise RuntimeError("Bot restarted during task capacity configuration")

saved = Path("/etc/systemd/system.control") / (SERVICE + ".d") / "50-TasksMax.conf"
if "TasksMax=infinity" not in saved.read_text().splitlines():
    raise RuntimeError("Bot task capacity was not persisted")

group = Path("/sys/fs/cgroup") / after["ControlGroup"].lstrip("/")
if (group / "pids.max").exists() and (group / "pids.max").read_text().strip() != "max":
    raise RuntimeError("Bot task capacity remains limited by its cgroup")

print(json.dumps({
    "taskCapacityUnlimited": True, "persisted": True, "botRestarted": False,
    "tasksCurrent": int(after["TasksCurrent"]),
}))
