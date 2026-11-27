# PeerStream contributor instructions

These instructions apply to the entire repository.

## Project structure and constraints

- PeerStream is a Go application with an embedded browser frontend. Read `README.md` and the relevant sections of `docs/validation.md` before changing behavior.
- `cmd/peerstream` is the desktop entry point; `cmd/peerstream-server` is the Raspberry Pi signaling appliance.
- `internal/peer` manages desktop signaling, configuration, discovery, session lifecycle, and Windows tray integration. `internal/relay` implements appliance signaling. `internal/discovery` implements mDNS.
- `web` contains embedded HTML, CSS, JavaScript modules, icons, and branding. There is no frontend build step.
- Keep the runtime self-contained: Go standard library, embedded assets, no runtime Node/npm dependency, CDN, telemetry, or external media service. Node is a development test tool.
- Media travels directly through browser WebRTC. The desktop backend may apply explicitly granted, session-owned Windows input through its loopback control endpoint. Keep the appliance signaling-only; send clipboard and input between browsers over direct WebRTC.
- Preserve loopback control access checks, session ownership and leases, bounded signaling, stale-operation cancellation, and cleanup of listeners and capture tracks.
- Keep pairing codes enabled by default. Code-free hosting must be an explicit host choice. Never put credentials, codes, SDP, or raw ICE candidates into discovery records or diagnostic reports.
- Show unavailable measurements honestly. Never add fabricated runtime peers, media, statistics, or health readings.

## Version updates

- Update `internal/buildinfo/VERSION` for every completed change set that changes application behavior, UI, assets, or executable packaging. Do this before the final release build.
- Use semantic versioning: patch for fixes and small improvements, minor for new backward-compatible features, and major for breaking changes. Increment once per change set, not once per edit or test run.
- Documentation-only, instruction-only, and test-only changes do not require a version bump or executable rebuild unless they also affect the shipped application.
- Keep the version in `README.md` and any newly added release/validation notes consistent with the version file. Do not rewrite historical release entries.
- Application release version, configuration schema version, and signaling protocol version are independent. Do not bump the latter two unless their formats or compatibility require it.
- Use the existing build scripts to stamp the version and Git revision. Do not hardcode a separate release number in the frontend.

## Build executables before finishing

- After application changes, build all release targets with `./build.sh` from the repository root. A source-only change is not a finished application delivery.
- Expected outputs are:
  - `dist/PeerStream.exe`: Windows amd64 GUI application, including branding and tray integration.
  - `dist/peerstream`: Linux amd64 desktop application.
  - `dist/peerstream-server-armv7`: Linux ARMv7 signaling appliance for Raspberry Pi 3.
- On Windows, `./build.ps1` builds the Windows executable. It does not establish that Linux/Pi targets build; use an available environment to run the full release build or report the unbuilt targets explicitly.
- Rebuild after the last application source, asset, or version edit. Do not hand over a stale executable from an earlier iteration.
- If the user requests a commit, finish validation and commit the changes, then rebuild application binaries from that commit so their revision identifies the delivered source. Build scripts mark binaries made from modified working trees with `-dirty`; describe that accurately when applicable.
- Verify the resulting version with `./dist/peerstream -version` or another runnable release target. Check it against `internal/buildinfo/VERSION`.
- `dist/` is intentionally ignored. Do not force-add generated executables to Git unless explicitly requested. Provide the absolute path to the Windows executable when delivering a desktop update.
- Ordinary builds use the checked-in Windows resource file. After changing the branding symbol, run `./scripts/update-windows-icon.sh` and include the updated icon/resource assets before building.
- If a required tool is absent from PATH, check existing local toolchains before installing anything. Report actual build failures or missing targets instead of claiming success.

## Verification

- For application changes, run `go test -race ./...` and `go vet ./...`.
- For frontend logic changes, also run `node --test tests/frontend.test.mjs`.
- For Windows-specific Go changes, cross-build the Windows target and run `GOOS=windows GOARCH=amd64 go vet ./...`.
- Add focused regression coverage for meaningful behavior changes, especially pairing, settings persistence, session cleanup, recovery, and asynchronous media operations. Avoid tests that only duplicate markup or implementation details.
- For hosting, joining, video controls, media, or call lifecycle changes, use the real browser checks when Chromium is available:
  - `PEERSTREAM_CHROME=/path/to/chrome node scripts/validate-webrtc.mjs`
  - `PEERSTREAM_CHROME=/path/to/chrome PEERSTREAM_NO_PAIRING=1 node scripts/validate-webrtc.mjs` when pairing behavior changes.
- `PEERSTREAM_CHROME=/path/to/chrome node scripts/validate-browser.mjs` checks startup, settings, and capture failures; its expected missing-device checks require an environment without camera/microphone devices.
- Run browser checks against the freshly built binary. These scripts support `PEERSTREAM_BINARY` for an alternate executable path.
- Inspect screenshots for visual changes and verify controls remain usable in desktop, narrow, landscape, and short windows.
- Run `git diff --check` before finishing or committing.
- Cross-compilation and synthetic browser devices do not verify native Windows tray interaction, physical webcam quality, audible microphone playback, or real cable/Wi-Fi interruption. State which checks passed and which still need target-device validation.
- Update `docs/validation.md` for meaningful release behavior and verification results. Keep measurements tied to actual runs and preserve historical evidence.

## Git and delivery

- Inspect the current branch and working tree before editing. Preserve unrelated user changes.
- Commit to `main` when the user requests it. Otherwise follow the user's branch instructions; use the `codex/` prefix for newly created branches.
- Do not push, merge, or publish unless requested.
- Summarize the behavior changes, current version, relevant checks, remaining verification limits, and executable location. When committing, include the commit hash and report whether the working tree is clean.
