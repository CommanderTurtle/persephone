#!/usr/bin/env bash
# Linux host: the agent never supplies arguments to this launcher.
set -euo pipefail
cd "$HOME/.local/share/persephone-vm"
test -r base.qcow2
test -r OVMF_CODE.fd
test -r OVMF_VARS.fd
exec qemu-system-x86_64 \
  -machine q35,accel=kvm -cpu host -smp 4 -m 6144 \
  -drive if=pflash,unit=0,format=raw,readonly=on,file=OVMF_CODE.fd \
  -drive if=pflash,unit=1,format=raw,snapshot=on,file=OVMF_VARS.fd \
  -drive if=virtio,format=qcow2,snapshot=on,file=base.qcow2 \
  -no-reboot -display none -vga none -device virtio-vga \
  -nic none -serial none -monitor none \
  -device virtio-serial-pci \
  -chardev stdio,id=chat,signal=off,mux=off \
  -device virtserialport,chardev=chat,name=org.persephone.desktop
