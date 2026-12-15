"""Omarsket worker protocol for a disposable Xvfb desktop (no host input devices)."""
import json
import subprocess
import sys
import time

SYMBOLS = {
    "CONTROL_LEFT": "Control_L", "CONTROL_RIGHT": "Control_R",
    "SHIFT_LEFT": "Shift_L", "SHIFT_RIGHT": "Shift_R", "ALT_LEFT": "Alt_L",
    "ALT_GR": "Alt_R", "WINDOWS": "Super_L", "ENTER": "Return",
    "ESCAPE": "Escape", "TAB": "Tab", "SPACE": "space", "BACKSPACE": "BackSpace",
    "DELETE": "Delete", "UP_ARROW": "Up", "DOWN_ARROW": "Down", "LEFT_ARROW": "Left",
    "RIGHT_ARROW": "Right", "PAGE_UP": "Prior", "PAGE_DOWN": "Next", "INSERT": "Insert",
    "HOME": "Home", "END": "End", "PRINT_SCREEN": "Print", "CAPS_LOCK": "Caps_Lock",
}
BUTTONS = {"LEFT_MOUSE": "1", "MIDDLE_MOUSE": "2", "RIGHT_MOUSE": "3"}


def x(*args):
    subprocess.run(["xdotool", *map(str, args)], check=True, stdout=subprocess.DEVNULL, timeout=5)


def keys(events):
    held = []
    try:
        # Registry Hub emits one chord per press; hold modifiers across its targets.
        for at, (ms, names) in sorted(events.items(), key=lambda row: int(row[0])):
            for key in names:
                button = key in BUTTONS
                symbol = BUTTONS.get(key) or SYMBOLS.get(key, key.lower() if len(key) == 1 else key)
                if symbol.startswith("-"):
                    raise ValueError("Invalid key")
                x("mousedown" if button else "keydown", symbol)
                held.append(("mouseup" if button else "keyup", symbol))
        time.sleep(min(ms, 1000) / 1000)
    finally:
        for event in reversed(held):
            x(*event)


def path(points, buttons):
    _, _, x0, y0 = points[0]
    x("mousemove", x0, y0)
    if not buttons:
        return
    try:
        x("mousedown", 1)
        _, duration, x1, y1 = points[1]
        for i in range(1, 21):
            x("mousemove", x0 + (x1 - x0) * i // 20, y0 + (y1 - y0) * i // 20)
            time.sleep(duration / 20000)
    finally:
        x("mouseup", 1)


def dispatch(action):
    kind = action["type"]
    if kind == "paste":
        subprocess.run(["xclip", "-selection", "clipboard", "-in"],
                       input=action["content"].encode(), check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        x("key", "--clearmodifiers", "ctrl+v")
        time.sleep(0.12)
    elif kind == "keyssequence":
        keys(action["keysmap"])
    elif kind == "cursormovements":
        path(action["cursormovsmap"], action["optionalkeysstroke"])
    elif kind == "scroll":
        v, h = action["vertical"], action["horizontal"]
        button = (4 if v < 0 else 5) if v else (6 if h < 0 else 7)
        x("click", "--repeat", abs(v or h), "--delay", 20, button)
    elif kind == "systemcommand" and action["sysCommandType"] == "executeprogram":
        import shlex
        args = [action["sysCommandParam1"], *shlex.split(action["sysCommandParam2"])]
        if args[:3] != ["/usr/bin/python3", "-I", "/opt/persephone/shell.py"] or len(args) != 5:
            raise ValueError("Unsupported program")
        subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    else:
        raise ValueError("Unsupported task")


if __name__ == "__main__":
    for line in sys.stdin:
        try:
            dispatch(json.loads(line))
            print('{"ok":true,"result":{}}', flush=True)
        except Exception:
            print('{"ok":false,"error":"Desktop action failed"}', flush=True)
