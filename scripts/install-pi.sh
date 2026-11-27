#!/usr/bin/env sh
set -eu
if [ "$(id -u)" -ne 0 ]; then
  echo 'Run this installer as root on the Raspberry Pi.' >&2
  exit 1
fi
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_dir=$(dirname "$script_dir")
binary=${1:-"$project_dir/dist/peerstream-server-armv7"}
if [ ! -f "$binary" ]; then
  echo 'Supply the built ARMv7 signaling server binary.' >&2
  exit 1
fi
if ! id peerstream >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin peerstream
fi
install -m 0755 "$binary" /usr/local/bin/peerstream-server
install -d -m 0755 /etc/peerstream
if [ ! -f /etc/peerstream/server.conf ]; then
  install -m 0644 "$project_dir/packaging/server.conf.example" /etc/peerstream/server.conf
fi
install -m 0644 "$project_dir/packaging/peerstream-server.service" /etc/systemd/system/peerstream-server.service
systemctl daemon-reload
systemctl enable --now peerstream-server.service
