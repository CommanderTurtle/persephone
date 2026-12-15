"""Invoked only by a guest Omarsket executeprogram task, never on the bot host."""
import base64
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile


def run(task, payload):
    if not re.fullmatch(r"[0-9a-f-]{36}", task):
        raise ValueError("Bad action id")
    # All credentials, control sockets and state of the connector stay outside the desktop.
    env = {k: os.environ[k] for k in (
        "HOME", "USER", "LANG", "PATH", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "HYPRLAND_INSTANCE_SIGNATURE"
    ) if k in os.environ}
    script = base64.b64decode(payload, validate=True).decode()
    with tempfile.TemporaryFile() as output:
        proc = subprocess.Popen(
            ["/bin/bash", "--noprofile", "--norc", "-c", script],
            stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
            cwd=env["HOME"], env=env, start_new_session=True,
        )
        try:
            code = proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            code = 124
        raw = os.pread(output.fileno(), 46001, 0)
    text = raw[:46000].decode(errors="replace")
    if len(raw) > 46000:
        text += "\n[truncated]"
    target = Path(env["XDG_RUNTIME_DIR"]) / ("result-" + task)
    with tempfile.NamedTemporaryFile(mode="w", dir=target.parent, delete=False) as f:
        json.dump({"exit": code, "stdout": text}, f)
    os.replace(f.name, target)


if __name__ == "__main__":
    run(*sys.argv[1:])
