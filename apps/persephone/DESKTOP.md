# A desktop for the public Discord bot

Use a **disposable guest**, not your own login. This grants the model a real
keyboard, pointer and Bash as the guest user. Start with a private test channel,
an explicit sender allowlist, `concurrency: 1` and `timeout: 240`. The authorization
and System One checks happen before guest startup. A new agent turn gets a new
guest, started on the first computer call. Within a turn all calls are serialized.
This deliberately doesn't keep an idle desktop shared between Discord users.

```text
Discord → Persephone → installed OMP (RPC, host tools only)
               ↕ one guest process, JSON lines on stdin/stdout
       guest bridge → Macrohelp Workflow.js → macrohelp-httpd (127.0.0.1:7777)
                                           → Omarsket control socket → desktop
```

The OMP-side tool is **one flat function**. There is no extra browser tool,
skill picker, nested menu, route, host path or secret in its input.

| action | arguments |
| --- | --- |
| `screenshot` | none |
| `move`, `click`, `double_click`, `right_click` | `x`, `y` |
| `drag` | `x`, `y`, `to_x`, `to_y` |
| `scroll` | `direction` up/down/left/right, optional `amount` (5), optional pair `x`, `y` |
| `type` | `text` (literal) |
| `key` | `keys`, e.g. `ctrl+l Return`, `Super_L+Return` (use `Win+Return` for the registry) |
| `open` | `url` (http or https) |
| `wait` | `seconds`, 1–10 |
| `run` | `command`, Bash as the guest user, 60 s maximum |

Every call accepts optional `share` (false). Every action except `run` returns
the current PNG to the model. `share: true` also attaches that frame to the final
Discord reply (six per turn). Use a single **1280×800, scale 1** display to
keep coordinates identical. Bash returns up to 46,000 bytes of terminal output
(stdout and stderr) plus exit status instead; timeout returns 124.
The screenshot doesn't touch the shelf. The guest never gets the Discord
token, model configuration, shelf mount or Docker socket.

### Why Macrohelp

The same compiler as the original Wayland overlay parses `{point 300,200}{click}`,
`{right}`, `{press ctrl l}{press Return}`, `{wheeldown 5}`, `{wait 500}`
and `{paste Z}`. Text and URLs are values of buffer Z, never part of the
workflow source. Drag calls the compiler's own `drag(rect)`. Horizontal
scroll uses the native scroll action. Registry Hub deliberately rejects
`{exec}`: `run` uses an explicitly permitted temporary `executeprogram`
task targeting the guest's output helper. There is no invented shell token.
The original MCP fronts overlay dialogs at :7778. This bridge uses the
same workflow compiler and the execution daemon underneath those dialogs:
POST `/temp-task` with cleanup, then GET `/check?id=…` through completion.
An observation alone doesn't queue a task. No saved registry entries or
changes to the installed OMP or MCP configuration are required.

## Option A · Ubuntu 24.04 desktop with Docker

Build on **Linux amd64**. For public service put the Docker engine **inside a
separate disposable VM** with no private routes or machine credentials. A
[container](https://docs.docker.com/engine/containers/run/) shares a kernel
and isn't itself a VM. Consider a [rootless daemon](https://docs.docker.com/engine/security/rootless/)
and [runsc](https://gvisor.dev/docs/user_guide/quick_start/docker/). The CLI
uses your operator-configured Docker context. Use a local engine or a protected
context targeting only the guest host, never an unauthenticated daemon.

From `apps/persephone` with trusted, clean checkouts of
[Macrohelp](https://github.com/CommanderTurtle/macrohelp) and
[Omarsket](https://github.com/CommanderTurtle/omarsket):

```sh
docker buildx build --load --platform linux/amd64 \
  --build-context macrohelp=/absolute/path/to/macrohelp \
  --build-context omarsket=/absolute/path/to/omarsket \
  -t persephone-desktop:local guest
```

The Dockerfile builds both Rust binaries and copies the original
`runtime/source/wld/qml/model/Workflow.js`. Reference sources: Macrohelp
`3e301bc`, Omarsket `ea5e782`. Use clean source directories, **not** an active
plugin directory containing credentials. Chrome comes from Google's signed amd64 APT repository.
The desktop runs unprivileged with Xvfb, Openbox and an Omarsket X11 worker
instead of needing Wayland on the host.

Add this field inside your `discord-public` profile:

```json
"computer": {
  "driver": "docker",
  "allowGuestExecution": true,
  "image": "persephone-desktop:local",
  "network": "none"
}
```

`run` and screenshots work offline. With [network none](https://docs.docker.com/engine/network/drivers/none/),
Chrome can open but cannot load remote sites. To allow browsing, provision
an isolated, outbound-filtered network named e.g. `persephone-web` on the
guest engine and set `network` to that exact name. **The name is not a
firewall**: enforce egress on that machine, deny private, metadata and host
destinations. Optionally set `runtime` to `runsc` after installing it.
The gateway doesn't pull an image, publish ports, mount files, forward input
devices or pass its account credentials. It requests a read-only root, tmpfs
home and /tmp, limited CPU, RAM and PIDs, and automatic removal. A 20-minute
hard lifetime bounds abandoned containers. If Chrome's sandbox cannot start
under your container policy, use a full VM rather than disabling the sandbox.

## Option B · disposable Omarchy VM

Use this for native Omarsket input. The Linux host example uses KVM and
[QEMU](https://www.qemu.org/docs/master/system/invocation.html) with a
virtio serial port. The only channel to the guest is a JSON line in and a
JSON line out per action. No SSH, clipboard integration, host display,
shared directory or TCP listener is required.

1. Provision your **own clean Omarchy VM** with UEFI, a virtio disk, a
   single monitor at 1280×800 scale 1 and a disposable, non-root account
   that starts Hyprland automatically. Install Macrohelp and Omarsket
   normally. Verify Win+Enter starts a terminal, Win+Shift+Enter opens the
   browser, and Omarsket's normal paste shortcut works. Set Chrome as
   default if desired.
2. Inside that guest install Node, Python, Pillow and grim. Put
   `guest/{bridge.py,registry.cjs,shell.py,omarchy-session.sh}` and the same
   Macrohelp `Workflow.js` in `/opt/persephone/`. Allow the desktop user to
   open only the needed serial device. For example in
   `/etc/udev/rules.d/90-persephone.rules` replace `demo` with that user:
   `SUBSYSTEM=="virtio-ports", ATTR{name}=="org.persephone.desktop", OWNER="demo", MODE="0600"`.
3. Start Omarsket and the Macrohelp HTTP daemon in this desktop session.
   Configure the **guest only** with `MACROHELP_ALLOW_SYSTEM=true`, loopback,
   a guest-only random API key, CORS off, and no personal workflows.
   Auto-start `bash /opt/persephone/omarchy-session.sh` after the daemon
   is ready, with the **same** guest `MACROHELP_API_KEY`, optional
   `MACROHELP_PORT` (default 7777), and the desktop's `XDG_RUNTIME_DIR` and
   `WAYLAND_DISPLAY`. Only start this hook when the virtio port is present.
4. Power off cleanly. On the host put the standalone disk at
   `~/.local/share/persephone-vm/base.qcow2`, with matching firmware files
   `OVMF_CODE.fd` and `OVMF_VARS.fd` from that guest. Keep them immutable
   between runs. The example [launcher](guest/omarchy-vm.sh) uses temporary
   snapshots, 6 GiB RAM and 4 vCPUs, no network and no shared directories.
   Tune firmware and display hardware for the image. First boot interactively
   during provisioning to verify compositor support and the display size.
5. Use the absolute path to the executable launcher. It receives **no
   arguments** and must start a new disposable guest, not forward commands
   to your workstation. Don't log to stdout.

```json
"computer": {
  "driver": "omarchy",
  "bridge": "/absolute/path/to/apps/persephone/guest/omarchy-vm.sh",
  "allowGuestExecution": true
}
```

## Smoke test before opening a channel

Start with `plan`, then `doctor` and a single allowed test sender. Request a
screenshot, open the terminal with `Win+Return`, type a line containing
literal braces, then try `run` with `printf 'hello\n'`. Ask to share
one harmless frame and verify that only that frame is posted. Check a new
turn starts clean. If the first action fails, inspect the guest launcher's
stderr outside Discord and verify the screen dimensions, socket, daemon
configuration and image. The first exchange allows up to 135 seconds
including boot; subsequent actions allow 75 seconds each. The overall turn
deadline still applies. A failed action may already have executed; actions
aren't replayed automatically.
