# syntax=docker/dockerfile:1
FROM rust:1-bookworm AS build
WORKDIR /build
COPY --from=omarsket Cargo.toml Cargo.lock ./omarsket/
COPY --from=omarsket src ./omarsket/src
COPY --from=macrohelp http-daemon/wld/Cargo.toml http-daemon/wld/Cargo.lock ./httpd/
COPY --from=macrohelp http-daemon/wld/src ./httpd/src
RUN cargo build --release --locked --manifest-path omarsket/Cargo.toml --bin omarsket
RUN cargo build --release --locked --manifest-path httpd/Cargo.toml --bin macrohelp-httpd

FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg python3 python3-pil nodejs openbox xterm x11-utils \
      xclip xdotool xvfb fonts-dejavu-core fonts-noto-color-emoji dbus-x11 \
    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub -o /tmp/google.pub \
    && gpg --batch --dearmor -o /usr/share/keyrings/chrome.gpg /tmp/google.pub \
    && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
    && test "$(id -u ubuntu)" = 1000
WORKDIR /opt/persephone
COPY --from=build /build/httpd/target/release/macrohelp-httpd /usr/local/bin/
COPY --from=build /build/omarsket/target/release/omarsket /usr/local/bin/
COPY --from=omarsket manifest.json /opt/omarsket/manifest.json
COPY --from=macrohelp runtime/source/wld/qml/model/Workflow.js ./
COPY bridge.py shell.py x11.py registry.cjs openbox.xml ./
ENV USER=ubuntu HOME=/home/ubuntu DISPLAY=:99 LANG=C.UTF-8 \
    XDG_RUNTIME_DIR=/tmp/desktop OMARSKET_INSTALL=/opt/omarsket \
    OMARSKET_SOCKET=/tmp/desktop/socket/control.sock \
    OMARSKET_PYTHON=/usr/bin/python3 OMARSKET_WORKER=/opt/persephone/x11.py \
    MACROHELP_ALLOW_SYSTEM=true MACROHELP_CORS=false
USER 1000:1000
ENTRYPOINT ["/usr/bin/timeout","--kill-after=5s","20m","/usr/bin/dbus-run-session","--","/usr/bin/python3","-I","/opt/persephone/bridge.py"]
