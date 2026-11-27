<p align="center"><img src="web/branding/peerstream-logo-banner.png" alt="PeerStream — Direct. Fast. Yours." width="460"></p>

<p align="center">
  <a href="https://github.com/jeatheak/peerstream/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/jeatheak/peerstream?include_prereleases&sort=semver"></a>
  <a href="https://github.com/jeatheak/peerstream/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jeatheak/peerstream/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Status: experimental" src="https://img.shields.io/badge/status-experimental-orange">
  <a href="LICENSE.md"><img alt="License: PolyForm Noncommercial 1.0.0" src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue"></a>
</p>

# PeerStream

PeerStream runs direct video and audio calls between computers on the same local network (LAN). You need no account and no cloud service. Media goes straight from one computer to the other.

The app is a single executable. It opens its interface in your normal web browser, and the browser's built-in WebRTC carries the encrypted audio and video directly between peers. The small Go backend handles pairing and signaling only.

> [!WARNING]
> **PeerStream is experimental.** It is a hobby project. It has not had a security audit, and behavior, settings and formats may change between versions without notice. Use it only on networks you trust. Do not rely on it for anything important.

> [!NOTE]
> **Made with AI.** Most of PeerStream's code, tests and documentation were written with AI coding assistants under human direction and review. The automated tests and browser checks in this repository have been run, but some behavior is still unverified on physical hardware (see [validation notes](docs/validation.md)).

## Screenshots

| Home | Start a session |
|---|---|
| ![Home screen](docs/screenshots/home.png) | ![Session options, including group call and lobby-only hosting](docs/screenshots/host-setup.png) |
| **Waiting for a peer** | **Browser-only guest (no install)** |
| ![Waiting screen with pairing code and addresses](docs/screenshots/waiting.png) | ![HTTPS browser guest join page](docs/screenshots/browser-guest.png) |
| **1:1 call** | **Group call (3 participants)** |
| ![One-to-one call](docs/screenshots/call.png) | ![Group call grid](docs/screenshots/group-call.png) |
| **Lobby-only host** | **What's new** |
| ![Lobby host that is not in the call](docs/screenshots/lobby-host.png) | ![Changelog dialog](docs/screenshots/whats-new.png) |

The screenshots come from the real application, captured with `scripts/capture-screenshots.mjs`. The video tiles show Chrome's synthetic test camera, and the LAN addresses have been replaced with an example address.

## Features

- **1:1 calls** with camera, microphone, screen sharing, a text clipboard, and a peer speed and ping test.
- **Group calls** for up to six participants over a direct full-mesh connection.
- **Lobby-only hosting:** a computer can run the room without being in the call.
- **Browser-only guests:** another computer can join over HTTPS in Edge or Chrome without installing anything.
- **Pairing codes** are on by default. Guests can also ask the host to approve them without a code.
- **Remote control** of a shared Windows screen, only after the sharer grants it (1:1 calls only).
- **Resilient reconnection** after Wi-Fi dropouts, and a **Connection Doctor** with live statistics and CSV/JSON export.
- Optional **mDNS discovery** of waiting hosts, and an optional **Raspberry Pi signaling appliance**.
- No telemetry, no CDN and no runtime dependencies beyond a modern Chromium-based browser.

See the [reference](docs/reference.md) for detailed behavior, and the [changelog](CHANGELOG.md) for release history. The changelog is also available in the app under **What's new**.

## Install and run

Download a build for your platform from the [latest release](https://github.com/jeatheak/peerstream/releases/latest):

| File | Platform |
|---|---|
| `PeerStream-<version>-windows-amd64.exe` | Windows 10/11 x64 desktop app (with tray icon) |
| `peerstream-<version>-linux-amd64` | Linux x64 desktop app (needs `xdg-open`) |
| `peerstream-server-<version>-linux-armv7` | Raspberry Pi 2/3/4 signaling appliance (optional) |
| `SHA256SUMS.txt` | Checksums for verifying the downloads |

**Windows:** double-click the `.exe`. Windows SmartScreen may warn about an unsigned download. Choose **More info → Run anyway** only if you trust the source. PeerStream opens in your default browser and adds a tray icon. Right-click the tray icon and choose **Quit PeerStream** to exit.

**Linux:**

```sh
chmod +x peerstream-*-linux-amd64
./peerstream-*-linux-amd64
```

**Make a call**

1. On the first computer, choose **Start new session**, pick your options and select **Start hosting**.
2. On the second computer, choose **Join session**, then enter the host address and the six-digit code. A computer without PeerStream can instead open the **Browser guest link (HTTPS)** in Edge or Chrome and accept the self-signed certificate.
3. Allow camera and microphone access when the browser asks, or choose **Watch-only**.

Computers in a call must reach each other directly on the LAN. PeerStream does not use STUN or TURN servers, so it does not work across the internet. It does not change firewall rules. If a host can't be reached, allow the app (TCP ports `47393`–`47394`) through the host's firewall.

For the Raspberry Pi appliance, see [docs/raspberry-pi.md](docs/raspberry-pi.md).

## Development

**Requirements:** [Go](https://go.dev/dl/) 1.22 or newer and Git. To run the frontend tests and browser checks, you also need [Node.js](https://nodejs.org/) 22 or newer and Chrome or Chromium. Node is a test tool only. PeerStream has no npm dependencies and no frontend build step.

```sh
git clone https://github.com/jeatheak/peerstream.git
cd peerstream
go run ./cmd/peerstream            # desktop app; opens your browser
go run ./cmd/peerstream -no-browser -no-discovery   # serve on http://127.0.0.1:47392 only
```

**Project layout**

| Path | Contents |
|---|---|
| `cmd/peerstream` | Desktop entry point (Windows, Linux) |
| `cmd/peerstream-server` | Raspberry Pi signaling appliance |
| `internal/peer` | Desktop signaling, sessions, settings, discovery and Windows tray |
| `internal/relay`, `internal/discovery`, `internal/control` | Appliance relay, mDNS, and Windows input |
| `web/` | Embedded HTML, CSS and JavaScript modules, served as-is |
| `scripts/` | Build, validation and screenshot tools |

**Build release binaries** (output goes to `dist/`):

```sh
./build.sh                    # POSIX shell, including Git Bash on Windows: all three targets
```

```powershell
./build.ps1                   # PowerShell: all three targets
./build.ps1 -WindowsOnly      # PowerShell: Windows only
```

The build scripts stamp the version from `internal/buildinfo/VERSION` and the Git revision into the binary. Check a build with `./dist/peerstream -version`.

**Test**

```sh
go test -race ./...
go vet ./...
node --test tests/frontend.test.mjs
```

The real-browser checks start the built binary and drive headless Chrome with a synthetic camera:

```sh
PEERSTREAM_CHROME=/path/to/chrome PEERSTREAM_BINARY=dist/peerstream node scripts/validate-webrtc.mjs
PEERSTREAM_CHROME=/path/to/chrome PEERSTREAM_BINARY=dist/peerstream node scripts/validate-group-https.mjs
PEERSTREAM_CHROME=/path/to/chrome PEERSTREAM_BINARY=dist/peerstream node scripts/capture-screenshots.mjs   # refresh README screenshots
```

Contributor and agent conventions are in [AGENTS.md](AGENTS.md).

## Releases

Pushing a tag such as `v0.1.0` runs [the release workflow](.github/workflows/release.yml). The workflow tests the code, builds the Windows, Linux and Raspberry Pi binaries, and publishes a GitHub release. The release notes come from that version's [CHANGELOG.md](CHANGELOG.md) section. The workflow keeps the five newest releases and deletes older ones.

1. Update `internal/buildinfo/VERSION` and add a section for the new version to `CHANGELOG.md`.
2. Commit, then tag and push:

```sh
git tag v0.1.1
git push origin main v0.1.1
```

The workflow fails if the tag does not match the `VERSION` file.

## License

PeerStream is **free for personal and other noncommercial use** under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). For **commercial use**, contact the author through [GitHub](https://github.com/jeatheak) first. Every copy and derivative must keep the attribution line:

```
Required Notice: Copyright (c) 2026 jeatheak (https://github.com/jeatheak)
```

The bundled Lucide icons are licensed separately under the ISC license ([web/icons/LICENSE](web/icons/LICENSE)).

## Disclaimer

PeerStream is provided **as is, without warranty of any kind**. It is experimental software that was largely written with AI assistance. You are responsible for deciding whether it is suitable and safe for your network and your use. The authors are not liable for any damage, data loss or security incident that results from using it.
