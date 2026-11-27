# Changelog

All notable changes to PeerStream are listed here. Versions follow [Semantic Versioning](https://semver.org/). PeerStream is experimental: anything before 1.0.0 may change without notice.

## [0.1.0] - 2026-11-27

First public experimental release.

### Calls and media
- Direct 1:1 video and audio calls between PeerStream desktops on the same LAN. Media goes peer to peer through browser WebRTC; there is no account, cloud service or media relay.
- Group calls for up to six participants over a direct full-mesh LAN connection.
- **Lobby-only hosting:** the host computer can run a group room without joining the call. It admits participants and relays signaling, sends no camera or microphone, and receives no media. All six slots go to participants.
- Screen sharing, text clipboard transfer, a peer speed and ping test, and Watch-only mode.
- Windows remote control of a shared single-monitor screen, which the sharer must grant explicitly. It is limited to 1:1 calls.
- Low-latency tuning: hardware-friendly codec preference, adaptive receiver buffering and quality tiers that adapt to network conditions.
- In group calls, each participant's uplink budget is divided among the other participants, so CPU and upload use stay bounded as the room grows.

### Joining
- Six-digit pairing codes are on by default. Code-free hosting must be chosen explicitly by the host.
- Browser-only guests can join over HTTPS (self-signed certificate) from Edge or Chrome without installing anything.
- A guest without a code can ask to join, and the host approves or rejects the request.
- Remembered peers reconnect in one click. Browser guests reconnect automatically after a page refresh.
- Optional mDNS discovery of waiting hosts. A discovery-free mode is available for restricted networks.
- Optional Raspberry Pi signaling appliance (ARMv7) for 1:1 calls.

### Reliability and diagnostics
- Calls survive wireless dropouts: an outage timer, controlled ICE restarts and bounded retries, with an optional setting to keep reconnecting indefinitely.
- Connection Doctor checks the browser, devices, signaling and WebRTC statistics. It keeps a session recording that can be exported as CSV or JSON. Diagnostic reports exclude codes, credentials, SDP and ICE candidates.

### Interface
- Side-by-side and picture-in-picture layouts, Fit/Fill framing, fullscreen and a group Focus mode.
- **Fix:** in group calls, your own video now follows the Fit/Fill toggle. Previously it was always cropped to fill its tile.
- A "What's new" dialog in the app footer shows this changelog.
- A Windows notification-area (tray) icon. Single executable builds for Windows x64, Linux x64 and Raspberry Pi ARMv7.
