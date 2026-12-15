#!/usr/bin/env bash
# Inside the disposable guest, from Hyprland's logged-in session. Never run as root.
set -euo pipefail
test "$(id -u)" != 0
: "${WAYLAND_DISPLAY:?Run inside the desktop session}"
: "${MACROHELP_API_KEY:?Supply the guest HTTP daemon key}"
exec 3<>/dev/virtio-ports/org.persephone.desktop
exec /usr/bin/python3 -I /opt/persephone/bridge.py <&3 >&3
