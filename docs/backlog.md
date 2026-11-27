# PeerStream Backlog

Items planned for upcoming releases that are not yet implemented.

## Option B — Raspberry Pi HTTPS Web UI & Signaling Hub (`peerstream-server-armv7`)

Serve the embedded PeerStream web frontend over HTTPS directly from the Raspberry Pi signaling appliance (`cmd/peerstream-server` / `internal/relay`), in addition to its existing `/relay/v1/*` and `/lan/v1/*` signaling endpoints.

### Goals
- Allow two devices — including a corporate laptop running only Edge or Chrome with no executable installed — to meet through the always-on Raspberry Pi (`https://<pi-ip>:47393` or optional `:443`) while keeping WebRTC audio, video, screen share, clipboard, and speed tests peer-to-peer between browsers.
- Reuse the same self-signed ECDSA P-256 TLS certificate generator (plus optional user-supplied TLS cert/key paths in `/etc/peerstream/server.conf`) so browsers only need to accept the certificate once per Pi host.
- Support both sender-initiated sessions (normal desktop/browser host starts a waiting session on the Pi) and viewer-first links, including full two-way webcam/audio and Watch-only mode.
- Keep host-side loopback controls (`/api/v1/*`, Windows `SendInput`, config files) completely absent from the Pi appliance.
