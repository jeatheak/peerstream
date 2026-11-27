# Raspberry Pi 3 signaling appliance

The appliance carries signaling only. Both desktop browsers still exchange encrypted media directly. It supports one two-person session on a reachable trusted LAN, with no Docker or browser on the Pi.

1. Build with `./build.sh`. Copy `dist/peerstream-server-armv7`, `scripts/install-pi.sh`, and `packaging/` to the Pi, preserving the directory layout. Go is not required on the Pi.
2. On Raspberry Pi OS, run `sudo ./scripts/install-pi.sh ./dist/peerstream-server-armv7`. This installs a dedicated service user, the executable and systemd unit, and starts the service.
3. Select an interface by setting `PEERSTREAM_LISTEN=192.168.1.50:47393` in `/etc/peerstream/server.conf`, using the Pi's actual LAN IP. The default listens on all Pi interfaces. Run `sudo systemctl restart peerstream-server` after changes.
4. Check `systemctl status peerstream-server`, `journalctl -u peerstream-server`, and `curl http://<pi-address>:47393/lan/v1/health`. The health response reports the protocol version and idle/waiting/paired state and excludes credentials.
5. On the host desktop, set **Settings → Signaling appliance** to the Pi address. Start a session and share its displayed address and code. The second desktop uses **Join session**. Neither desktop opens a LAN listener in this mode.

The installer does not change firewall rules. Arrange access under your network policy if the listening port is unreachable. Pairing codes expire after five minutes or five failed attempts. Waiting sessions expire and paired sessions without signaling clients are cleared after six minutes. End session promptly frees the room. Active tokens and codes are held in memory only.

To stop the appliance: `sudo systemctl disable --now peerstream-server`. To remove it, delete `/etc/systemd/system/peerstream-server.service`, `/usr/local/bin/peerstream-server`, and `/etc/peerstream/server.conf`, then run `sudo systemctl daemon-reload`.

Physical Raspberry Pi deployment remains a release validation step; cross-compilation and the real HTTP desktop/appliance integration test run in development.
