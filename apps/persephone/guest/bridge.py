"""Disposable Ubuntu guest, or stdin/stdout bridge in a dedicated Omarchy guest."""
import base64
import http.client
import io
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import time

from PIL import Image, ImageGrab

ROOT = Path("/opt/persephone")
RUNTIME = Path(os.environ["XDG_RUNTIME_DIR"])
PORT = int(os.environ.get("MACROHELP_PORT", "7777"))


def rpc(key, route, data=None):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=6)
    try:
        conn.request("POST" if data else "GET", route,
                     json.dumps(data).encode() if data else None,
                     {"X-Tasket-Key": key, "Content-Type": "application/json"})
        response = conn.getresponse()
        reply = json.loads(response.read(2_000_000))
        if response.status != 200 or not reply["success"]:
            raise RuntimeError("Registry request failed")
        return reply["data"]
    finally:
        conn.close()


def ready(check, timeout=15):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            if check():
                return
        except (ConnectionError, FileNotFoundError):
            pass
        time.sleep(0.05)
    raise TimeoutError("Guest did not become ready")


def boot():
    if os.getuid() == 0:
        raise PermissionError("Desktop must not run as root")
    if os.environ.get("WAYLAND_DISPLAY"):
        return os.environ["MACROHELP_API_KEY"], []
    RUNTIME.mkdir(mode=0o700, exist_ok=True)
    key = secrets.token_urlsafe(36)
    services = []

    def start(*args, env=None, pipe=False):
        child = subprocess.Popen(args, stdin=subprocess.PIPE if pipe else subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, env=env)
        services.append(child)

    start("Xvfb", ":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-noreset")
    ready(lambda: not subprocess.call(["xdpyinfo"], stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL))
    start("openbox", "--config-file", str(ROOT / "openbox.xml"))
    start("omarsket", "session", "--directory", str(RUNTIME / "actions"),
          "--control-socket", os.environ["OMARSKET_SOCKET"], pipe=True)
    ready(lambda: Path(os.environ["OMARSKET_SOCKET"]).is_socket())
    envfile = RUNTIME / "macro.env"
    envfile.touch(mode=0o600)
    start("macrohelp-httpd", "--env", str(envfile), env={**os.environ, "MACROHELP_API_KEY": key})
    ready(lambda: rpc(key, "/health"))
    return key, services


def screen():
    if os.environ.get("WAYLAND_DISPLAY"):
        image = Image.open(io.BytesIO(subprocess.check_output(["grim", "-"], timeout=5)))
    else:
        image = ImageGrab.grab(xdisplay=os.environ["DISPLAY"])
    if image.size != (1280, 800):
        raise ValueError("Set guest display to 1280x800 at 100%")
    image = image.convert("RGB")
    for colors in (None, 128, 32, 8):
        out = io.BytesIO()
        frame = image if not colors else image.quantize(colors, dither=Image.Dither.NONE)
        frame.save(out, format="PNG")
        if out.tell() <= 600000:
            return {"png": base64.b64encode(out.getvalue()).decode()}
    raise ValueError("Screen too large")


def execute(key, packet):
    document = subprocess.run(
        ["node", str(ROOT / "registry.cjs")], input=json.dumps(packet).encode(),
        stdout=subprocess.PIPE, check=True, timeout=5,
    )
    task = json.loads(document.stdout)
    if task["task"]["actions"]:
        response = rpc(key, "/temp-task", task)
        number = int(response["task"]["task_number"])
        end = time.monotonic() + 40
        while True:
            result = rpc(key, "/check?id=" + str(number))
            if result["name"] != task["name"]:
                raise RuntimeError("Stale task")
            if result["state"] == "finished":
                break
            if result["state"] not in ("scheduled", "running") or time.monotonic() > end:
                raise RuntimeError("Task interrupted")
            time.sleep(0.05)
    if "command" in packet["job"]:
        target = RUNTIME / ("result-" + packet["id"])
        ready(target.exists, 63)
        with open(target, "rb", opener=lambda path, flags: os.open(
                path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as result:
            if not stat.S_ISREG(os.fstat(result.fileno()).st_mode):
                raise ValueError("Invalid result")
            data = json.loads(result.read(600000))
        target.unlink()
        return {"stdout": data["stdout"], "exit": int(data["exit"])}
    time.sleep(0.12)
    return screen()


def main():
    key, services = boot()
    try:
        while line := sys.stdin.buffer.readline(1_000_000):
            packet = json.loads(line)
            uid = packet["id"]
            if not re.fullmatch(r"[0-9a-f-]{36}", uid):
                break
            try:
                result = execute(key, packet)
                print(json.dumps({"id": uid, "ok": True, **result}), flush=True)
            except Exception as error:
                print(type(error).__name__, file=sys.stderr)
                print(json.dumps({"id": uid, "ok": False}), flush=True)
                # The job might still own the desktop. Don't retry or interleave.
                break
    finally:
        for child in reversed(services):
            child.terminate()


if __name__ == "__main__":
    main()
