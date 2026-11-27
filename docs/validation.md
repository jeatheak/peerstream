# Spec implementation and release validation

> **Version numbering note:** the public repository starts at **0.1.0**. Sections below that mention versions 0.2.0 to 0.13.1 describe internal pre-release builds made before the history and version reset. They are kept as historical test evidence.

Validated on Linux amd64 on 2026-10-01. Runtime application data comes from the real backend, media APIs and WebRTC statistics. There are no sample peers, prerecorded feeds or invented health/quality readings. Test fixtures exist only in test files and are not embedded in the executables.

## Implemented

| Specification area | Implementation and evidence |
|---|---|
| Packaging and frontend | Embedded HTML/CSS/native JavaScript modules; Go standard library backend. Windows, Linux and Pi are compact single binaries; the desktop UI uses the existing default browser. No runtime Node/npm dependencies. |
| Startup and single instance | Loopback UI; existing-instance health verification; browser opens after listener binds. Real second-process reuse check. Windows PE GUI subsystem and embedded icon group 1 with seven icon sizes verified in built binary. |
| Leases and shutdown | Session owner heartbeat, 60-second lease, orphan cleanup, temporary LAN listener shutdown. Tests cover another tab remaining open and real paired-session abandonment. |
| Pairing and remembered peers | Random 128-bit IDs and 256-bit tokens, six-digit code, five-minute expiry, five failures, single use. Role/method persistence and stable revocable reconnect credentials. Remembered roles are retained, but hosting starts explicitly; legacy auto-host preferences are ignored. Both apps must be running; waiting expires after five minutes. |
| Signaling isolation | Versioned session IDs on every event/request; bounded bodies/queues and long polling; loopback control guard; LAN routes restricted to signaling. Stale offers, hangups and delayed successful pairing responses cannot replace newer operations. Race tests cover cancellation. |
| Media | Real getUserMedia, 720p30 initial target, audio processing, browser negotiation/congestion control, coarse quality tiers with hysteresis/cooldowns and sender-parameter fallback, trickle ICE, bounded pre-description ICE candidates, real remote tracks, explicit mute/off controls and fullscreen. No Go media transport, STUN or TURN. |
| Recovery | Configurable 30-second default grace period with countdown, one automatic ICE restart, bounded deadline, retained call/capture on timeout, manual retry and generation/attempt cancellation and propagated HTTP signaling cancellation. Deterministic frontend tests cover timeout, disposal and subsequent interruptions. |
| Doctor and reports | Live local/config/browser/device/signaling checks; separate pairing, SDP, ICE gathering/connectivity, data channel and media stages. Selected candidate types/protocol, RTT and separate capture/send/receive/decode/render telemetry. Interval loss, bitrate, FPS, drops, freezes and limitation reasons from browser stats. Network and sender/receiver health states are distinct. Four-second active-call sampling, one second for expanded technical details. Missing fields remain unavailable. Report allowlist excludes codes, tokens, SDP and candidate dumps. |
| Pi appliance | Two outbound desktop clients, signaling-only server, status endpoint, ARMv7 build, SIGTERM support, systemd service, installer and interface configuration. Real HTTP integration covers offer/answer/candidate/hangup and cancellation of waiting rooms. |
| Accessibility and privacy | Keyboard buttons, focus styles, explicit toggle text and aria-pressed, live status, collapsed technical details; Doctor refresh preserves summary focus. No telemetry, remote assets or automatic firewall changes. |

## Commands and measurements

- `go test -race ./...` and `go vet ./...` pass.
- `node --test tests/frontend.test.mjs` passes. This development-only suite tests recovery and diagnostic parsing; it does not supply runtime data.
- `./build.sh` produces a Windows x64 GUI executable, Linux amd64 static executable, and Linux ARMv7 static executable using Go only.
- `python3 scripts/validate-release.py --verify-idle` measures actual release processes with isolated temporary configuration. Results: [Linux measurements](linux-measurements.json).
- `PEERSTREAM_CHROME=/path/to/chrome node scripts/validate-browser.mjs` requires a machine without capture devices for its expected failure check. The headless Chromium UI check uses the actual executable and real HTTP pairing with no synthetic camera or microphone. Results: [browser checks](browser-measurements.json). No physical devices are available in this environment; the expected capture failure is surfaced in Doctor.

The process measurements are specific to this development machine. Backend startup target is <250 ms; frontend render target is <100 ms. Measurements do not establish performance on Windows, a Pi or another browser.

## Required physical release validation

These checks remain pending and cannot be established by cross-compilation or unit tests:

Compact browser build update (2026-10-01): the user reports successful calls with both the earlier compact executable and embedded version on two personal laptops, with no Defender popup there. This is user-reported physical validation; company-managed devices remain subject to their policy. The current release returns to the compact browser architecture with supplied logos and the native Windows browser launcher.

1. Windows: double-click startup, branded executable/browser-tab icon, second-launch activation and browser permission handling. Ubuntu: graphical browser launch.
2. Bidirectional real camera/microphone between two LAN machines on supported Chromium/Edge and Firefox; direct selected host candidates, audible playback, mute/off, fullscreen and device/speaker selection.
3. Call setup <2 seconds excluding permissions; measured RTP/audio/video quality and conservative 1080p upgrade under good conditions.
4. Actual cable/Wi-Fi interruption, browser ICE restart interoperability, recovery deadline, manual reconnect and host listener cleanup.
5. One-click reconnect on two machines after relaunch; verify changed/unreachable host addresses produce actionable diagnostics.
6. Keyboard, screen-reader, contrast and increased-zoom review on graphical supported browsers.
7. Pi 3 systemd installation, interface selection, restart/uninstall and two outbound clients under applicable network policy.

Appliance sessions intentionally use fresh pairing codes; persistent one-click credentials apply to direct desktop hosting. No claim of physical media interoperability or complete release acceptance is made until these checks pass.

## Latency-first WebRTC update (2026-10-01)

The Go process still handles signaling/control only, with one additional startup timestamp and request-context propagation for outbound signaling. Browser WebRTC retains media transport, codec negotiation, congestion control and buffering. No native encoder, media proxy, transport controller or runtime package dependency was added. The call status stays sparse; performance and developer measurements stay inside Doctor. Camera/mic/end controls now use embedded upstream Lucide icons with the upstream license.

Verification for this branch includes sixteen frontend tests covering interval arithmetic/reset handling, independent pipeline measurements, sender parameters/fallback, audio allocation hints, receiver buffer/processing delay, hysteresis/cooldowns, unavailable stats, frozen/stalled media, obsolete async work and sanitized reports. Go race tests and vet pass, and all three release targets build. The missing-device Chromium smoke test passes against the rebuilt executable; its latest measured render interval is recorded in `browser-measurements.json` and is not evidence that the <100 ms target is met.

`PEERSTREAM_CHROME=/path/to/chrome node scripts/validate-webrtc.mjs` passes with two actual Chromium peers and synthetic browser devices. It verifies direct negotiation, embedded assets, toggle icons, preservation of playing media through Doctor, sender parameter support, capture/encode/decode telemetry, presented-frame timing, live details/focus preservation, end-call cleanup and local-only application requests. Synthetic devices do not establish physical camera/audio quality, perceptual latency, hardware acceleration or real LAN congestion behavior.

Setup telemetry distinguishes application startup → UI ready, navigation → UI ready, connect/start → signaling, signaling → ICE, ICE → first observed audio RTP and ICE → first presented video (first playable video fallback where frame callbacks are unavailable). Startup includes browser launch or a later tab opening; host timing can include the human wait for a joiner. Audio timing is bounded by the sampling interval and cannot confirm audible output.

Physical validation remains required: CPU/bandwidth throttling, losses and delay, tier downgrade/upgrade stability, real freezes/decoder stalls, camera mute, browser parameter fallback, Edge/Firefox interoperability and actual cable/Wi-Fi interruption. Tune the centralized constants using these measurements. Screen sharing is absent, so this update adds only a camera profile and does not introduce screen-sharing functionality.

Browser API field meanings follow the [W3C WebRTC Statistics specification](https://www.w3.org/TR/webrtc-stats/) and sender constraints follow the [W3C WebRTC specification](https://www.w3.org/TR/webrtc/). The application leaves missing optional statistics unavailable.

## Recovery, application layout and discovery update (2026-10-01)

The latency-first implementation was committed separately as `ecdde26`. This follow-up adds a persisted 5–300 second reconnection grace setting (default 30), applies the grace to disconnected and failed WebRTC states, retains signaling polling inside the recovery window, and keeps the session/media alive after the one automatic restart fails. A short signaling probe allows recovery feedback to clear without waiting for an idle 25-second long poll. Countdown, reconnect progress, stable failure and manual retry are explicit in the call UI. Real host hangup/session expiry remains authoritative.

Automatic hosting on fresh frontend launch is removed, including migration of an existing true `resumeHosting` preference. Restoring an already active manually created session does not create a new listener. Settings and diagnostics scroll inside a fixed viewport; the call's video area flexes around navigation, feedback and controls. Main video uses contain rather than cropping.

Discovery browses and advertises only `_peerstream._tcp.local.` with IPv4 mDNS/DNS-SD, using standard-library sockets and a bounded DNS codec/cache. Each process uses a random instance/hostname. Private/link-local IPv4 endpoints and protocol version 1 are accepted; unrelated service records are ignored. Records contain only service metadata. Advertisement is limited to unpaired direct hosts with unexpired rooms, and TTL-zero withdrawal plus a thirty-second TTL removes old entries. Discovery can be disabled live. If UDP 5353 cannot be opened, discovery reports unavailable. The optional signaling appliance is not advertised by this desktop discovery implementation.

Validation includes Go race/vet checks, all release builds, a real multicast discovery/withdrawal integration check, DNS compression/truncation/filtering/expiry tests, a five-second DNS parser fuzz run, config persistence/legacy migration tests and seventeen frontend tests including grace countdown and early recovery. The browser scripts check remembered hosts stay idle after reload, actual discovery selection followed by code pairing, controls fitting 1366×768 / 390×844 / 844×390 / 640×480, and simulated HTTP signaling loss/recovery while retaining WebRTC media elements. Synthetic device checks still do not validate physical microphone/camera quality or an unplugged network cable.

Physical Windows shared mDNS sockets/firewall behavior, Linux desktop windowing, cable/Wi-Fi loss, IP-address changes and real inter-VLAN discovery still need validation. Cross-VLAN mDNS requires network-side reflection/proxying; a working routed WebRTC call does not establish multicast discovery reachability. No router changes, subnet scanning or cloud service were introduced.

## Follow-up fixes from physical LAN feedback

- Waiting, Join, Settings and Doctor use a compact task layout with two columns on wider windows, one column on phones, and a compact landscape layout. Screenshot-size checks verify primary actions at 1460×665; call controls remain tested at desktop, phone, landscape and short-window sizes. Long expanded diagnostics still scroll inside the app.
- A client hangup releases the old browser media and returns an explicitly started host to waiting with a new session and pairing code. A short transition permits the old listener/appliance room to drain; generation checks prevent cancellation or newer operations from being overwritten. A second real browser call verifies the fresh session works. Explicit host End/Cancel and opening the frontend still leave hosting stopped.
- The remote host holds idle signaling polls for 25 seconds. The local proxy now has a 30-second deadline, leaving response headroom instead of racing the remote timeout. A Go test checks deadline headroom; browser validation watches DOM mutations through a 27-second idle interval for transient false warnings.
- WebRTC connection state governs media recovery. Brief signaling failures do not trigger an ICE restart or media-interruption banner while media remains connected. A sustained control failure gets one warning after five seconds; diagnostic reachability is recorded immediately. The browser suite verifies short and sustained HTTP outages while retaining the same media elements/tracks. Actual media disconnection retains the configurable 30-second grace and bounded recovery controller.
- No Alpine/Bulma dependency was introduced: these changes address task layout, signaling deadlines and lifecycle behavior directly in the existing offline frontend. Physical Ethernet/Wi-Fi retesting and Windows browser appearance remain release checks.

## Version 0.2.0 usability update (2026-10-02)

The footer and both binaries’ `-version` output identify the application release. Build scripts embed the Git revision, with a dirty marker for local changes. Config schema and signaling protocol versions remain independent. The monitor icon now uses inline SVG rather than a font glyph. Hosting offers a pairing-code checkbox, enabled by default; disabling it allows one guest to join by address, including through the appliance. Returning to waiting retains the choice; a new explicitly started session asks again.

Quality settings now offer Automatic, Low (540p24), Medium (720p30), and High (1080p30). Presets persist and apply on the next call; Automatic retains adaptation. Ideal capture dimensions allow lower-resolution webcams to open, with sender/capture caps limiting output. Fullscreen has a visible button, double-click support, an exit button, and browser Escape support. Mute and recovery updates preserve the fullscreen video stage and playback elements.

The native Windows tray uses Shell_NotifyIconW with the embedded executable icon, Open/Quit actions, and icon restoration after Explorer restarts. The tray keeps the process available after browser closure while the existing session lease still releases abandoned calls. `-no-browser` does not enable the tray. Linux keeps its existing browser/process lifecycle.

Validated: all three release builds, Go race tests and Linux/Windows vet checks, eighteen frontend tests, saved quality selection in Chromium, and two-browser synthetic WebRTC calls with pairing enabled and disabled. Fullscreen entry/exit, mute while fullscreen, preserved media elements, rehosting, discovery, and responsive layouts are exercised. Native Windows tray appearance/menu interaction, actual webcam quality, and physical media/network tests still require target-device validation.

## Screen sharing and latency history — 0.3.0 (2026-10-02)

Connection Doctor refresh preserves the scroll position of its scrolling ancestors and restores summary focus with `preventScroll`. Full Doctor renders retain its main scroll position and the latency panel's open state. The Chromium regression keeps a summary focused outside the viewport and checks scroll/focus across multiple live refreshes.

**Share screen** uses browser `getDisplayMedia` following an explicit click and replaces the existing video sender track. Microphone audio continues on its own sender; system/tab audio is excluded. The camera stays captured with its track disabled during sharing, camera controls and camera adaptation pause, and stopping in PeerStream or through the browser returns to the previous camera on/off state. Call teardown stops display capture. Pending picker/replacement completions cannot attach media to a superseding call. Picker cancellation keeps the camera; failures release newly captured tracks and camera-restoration failures allow retry.

Doctor's **Latency history and export** panel keeps at most 3,600 local in-memory samples for the current or most recently ended call, resets on a new call, and exports an explicit numeric/enum allowlist as CSV. The most recent 120 samples form a transport RTT trend with gaps for unavailable measurements; latest, arithmetic average, 95th percentile and maximum RTT use measured values only. Exports include UTC timestamps, elapsed time, connection state/video source, transport/data-channel/signaling RTT, video/audio jitter and jitter-buffer delay, and video decode/receiver processing delay where available. Empty CSV fields mean unavailable. No addresses, capture labels, codes, credentials, SDP or raw ICE candidates are exported. RTT is round-trip delay; one-way and end-to-end media latency remain unavailable. Sampling follows the existing four-second/expanded-details one-second cadence, with extra observations during explicit diagnostic actions.

Validation on Linux amd64:

- `go test -race ./...`, `go vet ./...`, 26 frontend tests, and `git diff --check` pass. New tests cover share/restore, browser stop, picker cancellation, obsolete capture/replacement cleanup, replacement/restore failures, history retention/reset, sanitized CSV, and plot timing/missing measurements.
- `./build.sh` builds Windows amd64 GUI, Linux amd64 desktop, and Linux ARMv7 appliance targets. `./dist/peerstream -version` reports `PeerStream 0.3.0 (a0b74c3-dirty)`; source changes are uncommitted. Build outputs stay ignored.
- Headless Chromium 145 with two real WebRTC peers and synthetic camera/microphone/display devices verifies screen replacement, remote presented frames, microphone continuity, explicit and browser-driven restoration, camera-off restoration, active display teardown, Doctor scroll/focus preservation, plotted measurements and CSV export. Existing pairing, recovery, fullscreen, rehosting, local-only requests and cleanup checks also pass. Results: [0.3.0 browser call checks](webrtc-0.3.0.json).
- Startup/settings/missing-device checks pass against the final executable. Latest frontend render measurement: 213 ms in this environment ([browser measurements](browser-measurements.json)); this does not meet or establish the <100 ms target. An earlier run under heavy toolchain load measured 7,803 ms. Neither measurement describes native Windows or Pi performance.
- Screenshots inspected for desktop, 390×844 narrow, 844×390 landscape, and 640×480 short windows; call controls stay usable. Doctor diagnostics/history scroll inside the app.

Physical webcam quality, audible microphone playback, real cable/Wi-Fi interruption, browser screen/window selection on target devices, and native Windows tray interactions remain pending. Synthetic capture and cross-compilation cannot establish those results.

## Native screen control and text clipboard — 0.4.0 (2026-10-02)

The prior 0.3.0 work was committed as `fa84725` and rebuilt from that clean commit before creating `codex/remote-control-clipboard`. This change adds a separate reliable WebRTC peer-tools channel with a versioned capability handshake. Older peers keep their existing call behavior; tools remain unavailable unless both peers acknowledge support. The signaling protocol and configuration schema remain unchanged.

Windows amd64 desktop input is an explicitly authorized exception to the desktop's previous signaling-only role. The appliance remains signaling-only, media remains browser-to-browser, and clipboard/input payloads travel directly between browsers over encrypted WebRTC. A loopback-only desktop endpoint applies approved input with Windows SendInput. Grants require the active session's owning request ID, a fresh permission token, and renewal within three seconds. Input validation, 150 events/second limits and a bounded/coalesced browser queue constrain input. Permission revocation, session end, abandonment and application shutdown release held keys/buttons; missing controller heartbeats release held input after two seconds even if the sharer's permission lease is still renewed. Stale tokens cannot inject input or revoke a newer grant. Grant responses arriving after sharing stops are revoked.

Control requires a whole-monitor share on a single-monitor Windows desktop; window/tab shares and multiple monitors are disabled because browser capture does not expose a reliable native desktop origin. A Linux peer can control an eligible Windows sharer. The sharer chooses Allow control and can Revoke control. The controller chooses Control screen, focuses the shared video, and can release control with Escape. Pointer coordinates account for contained-video letterboxing. Mouse buttons/dragging/wheel, letters/numbers, navigation keys, modifiers and F1–F12 are supported; browser-reserved shortcuts and receiving keyboard layouts impose limits. Windows secure/elevated windows can block input ([SendInput restrictions](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)). Sharing stop, browser capture stop, hidden sharer tabs, channel loss and call teardown revoke permission.

Clipboard support is text-only and explicit: read/paste locally, Send text, then Copy received text. Incoming text is rendered literally in a readonly text box and never automatically replaces the local clipboard. Limits are 16,000 UTF-16 code units, 64 KB encoded per message and one accepted incoming clipboard update per second. Clipboard text/drafts are in memory only, excluded from diagnostics, and cleared on call end. Browser permission errors offer manual paste/select/copy fallback. The call controls wrap on narrow windows and the clipboard panel scrolls; a minimum video height preserves the shared view in short windows.

Validation on Linux amd64:

- `go test -race ./...`, `go vet ./...`, Windows amd64 `go vet ./...`, 33 frontend tests and `git diff --check` pass. Tests cover owning-session checks, loopback guards, stale tokens, lease expiry, held-input cleanup, rate limits, concurrent renewal/revocation, session cleanup, missing heartbeats, obsolete permission responses, clipboard bounds and handshake compatibility. A pre-existing pairing test's shared session updates now take its application mutex, fixing a race observed during this validation.
- `./build.sh` builds Windows amd64 GUI, Linux amd64 desktop and Linux ARMv7 appliance targets. `./dist/peerstream -version` reports `PeerStream 0.4.0 (fa84725-dirty)` for the new uncommitted implementation. All release outputs remain ignored.
- Chromium 131 headless shell runs two actual browser WebRTC peers with synthetic capture. Explicit clipboard read/write and bidirectional text transfer, literal text rendering, new-call cleanup, camera/microphone continuity, screen sharing/restoration, fullscreen, recovery, rehosting, responsive controls and local-only requests pass. The Windows capability/input driver is simulated only inside the development browser script; real WebRTC transports the permission, pointer/button, keyboard and wheel messages. Grant/revoke, Escape release and share-stop revocation pass. These checks do not establish native Windows input. Results: [0.4.0 browser call checks](webrtc-0.4.0.json).
- Startup/settings/missing-device checks pass against the rebuilt executable; the actual frontend render measurement is in [browser measurements](browser-measurements.json). Screenshots were inspected at 1366×768, 390×844, 844×390 and 640×480, including the clipboard panel. The full Chromium binary's screenshot command timed out in this environment; the installed headless shell completed screenshot validation.

Target-device validation remains required for Windows mouse movement/clicks/dragging, keyboard layouts and shortcuts, monitor scaling/configuration changes, permission revocation while other applications are focused, secure/elevated windows, native tray interaction, physical webcam quality, audible playback and real cable/Wi-Fi interruptions. Synthetic input-driver tests and cross-compilation cannot establish these results.

## Review fixes and clipboard layout — 0.4.1 (2026-10-03)

A fresh screenshot review found that the inline clipboard panel reduced landscape video to a thin strip and hid copy actions below its scrolling region. Clipboard now opens in a native modal dialog with fixed visible actions, labelled send/receive fields, a Close action, explicit Tab wrapping and Escape dismissal that returns focus to the Clipboard button. The editor remains outside the app renderer so peer messages preserve its focus, selection and draft. Call teardown removes the dialog before further UI updates, preventing an open private draft from being restored by the old render path. The video retains its full call layout behind the dialog. Unavailable control buttons are hidden; active grants/control have visible instructions, and a revoke action remains available in Settings and Doctor.

Clipboard messages now include an optional transfer ID and receipt. The sender shows success only on a matching acknowledgement; rate-limited transfers are rejected explicitly and missing receipts time out as unconfirmed. Older peers without receipts remain compatible, but delivery is labelled unconfirmed. Received text is still copied only by explicit user action, and its badge clears when the clipboard is opened. Remote input forwards key repeat and retains small trackpad deltas instead of converting every wheel event into a full notch. Held input is keyed by its canonical key/button identity, so unrelated payload fields cannot grow the held-input map. The native named-key lookup is allocated once instead of rebuilt on every input event.

Validation on Linux amd64: Go race tests, Linux and Windows amd64 vet, 36 frontend tests, `git diff --check`, and all three release builds pass. The Linux binary reports `PeerStream 0.4.1 (fa84725-dirty)`. Two real Chromium 131 browser peers exercise clipboard delivery, unchanged literal text, editor focus/selection, Tab wrapping, Escape/focus return, teardown with an open private draft, new-call clearing, small scrolling deltas, key repeat, and revoke visibility in Doctor using the existing simulated native driver. Existing sharing, recovery, pairing, rehosting, fullscreen, diagnostics and local-only request checks pass. Startup/settings/missing-device checks pass; the latest single-run frontend render interval is in `browser-measurements.json` and does not establish performance on other devices.

Fresh screenshots were inspected at desktop, 390×844, 844×390 and 640×480 sizes, including clipboard and active control. The [UI review](ui-review-0.4.1.md) records the captured evidence and corrections. Browser results are recorded in [0.4.1 call checks](webrtc-0.4.1.json). Native Windows input, Windows tray behavior, keyboard layouts, screen scaling, physical media and actual cable/Wi-Fi interruption remain target-device checks. Keyboard/browser tests and screenshots do not establish full accessibility compliance.

## Low-latency LAN streaming, reconnection, and cross-platform builds — 0.5.0 (2026-11-27)

Windows portability fixes resolve two issues discovered when building and running tests on Windows: pairing expiry/lockout checks in `internal/peer` and `internal/relay` now use `!time.Now().Before(expires)` and backdate locked-out rooms by one second so coarse Windows system timers never accept an immediate 6th attempt as `403` instead of `410`, and config-persistence tests isolate both `XDG_CONFIG_HOME` and `APPDATA`. `build.ps1` now cross-builds Windows amd64 (`dist/PeerStream.exe`), Ubuntu/Linux amd64 (`dist/peerstream`), and Raspberry Pi ARMv7 (`dist/peerstream-server-armv7`) by default (with `-WindowsOnly` available) while restoring caller environment variables. `README.md` removes outdated MVP wording and documents the current LAN feature set.

Low-latency streaming enhancements (inspired by Moonlight/Sunshine pipelines within browser WebRTC):
- `preferLowLatencyCodecs` prioritizes `video/h264` → `video/av1` → `video/vp9` → `video/vp8` on video transceivers when `RTCRtpSender.getCapabilities` and `setCodecPreferences` are supported, keeping all fallback and RTX/FEC codecs intact.
- `configureLowLatencyReceiver` sets `jitterBufferTarget = 0` and `playoutDelayHint = 0` on inbound receivers where browsers expose those properties.
- `ScreenShare` requests 60 fps display capture constraints (`ideal: 60, max: 60`) and `applyScreenShareProfile` applies `scaleResolutionDownBy = 1`, `maxFramerate = 60`, `maxBitrate = 8000000`, `degradationPreference = "maintain-resolution"`, and high network priority, restoring camera tier parameters when sharing stops.
- Remote pointer moves sample up to ~83 Hz (12 ms interval) with existing move coalescing and backend 150 events/s rate limits. Connection Doctor Technical details display the active codec preference, receiver buffer hint, and video profile.

Disconnect and reconnect improvements:
- Both `iceConnectionState` (`disconnected`, `failed`, `connected`/`completed`) and `connectionState` (`connected`, `disconnected`, `failed`, `closed`) drive `RecoveryController` and revoke active remote-control grants on link loss.
- Signal polling stays active during the `interrupted` phase so peer-initiated ICE restarts or hangups still arrive, and `makeOffer` rolls back an overlapping `have-local-offer` before creating an ICE-restart offer.
- Remembered-peer settings refresh immediately after pairing and call teardown without reloading the page; Join, Recent peer cards, and interrupted/home error views provide one-click **Reconnect** / **Rejoin host** actions using saved credentials.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay` (including multicast discovery and relay integration tests outside the sandbox).
- `node --test tests/frontend.test.mjs` passes all 40 tests (36 existing + 4 new tests covering low-latency codec preference ordering/fallback, receiver buffer hints, 60 fps / 8 Mbps screen-share profile/cancellation, and 60 fps screen capture constraints).
- `.\build.ps1` builds `dist/PeerStream.exe`, `dist/peerstream` (Ubuntu/Linux amd64), and `dist/peerstream-server-armv7` (Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.5.0 (fa84725-dirty)`.
- Real two-browser headless Chrome validation (`PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-webrtc.mjs`) passes all checks against the `0.5.0` Windows executable with synthetic media devices (with CRLF clipboard normalization and platform-aware `nativeControl` check in `validate-webrtc.mjs`).

Target-device validation remains required for physical Windows-to-Ubuntu LAN calls, hardware H.264/AV1 codec negotiation and perceptual latency, Windows tray and native `SendInput` interaction, physical webcam/microphone quality, and real cable/Wi-Fi disconnection and ICE-restart recovery.

## Live-demonstration wireless resilience & broadcast stage UI — 0.6.0 (2026-11-27)

Designed for live wireless demonstrations (moving targets, RF noise, and multi-minute dropouts):
- `RecoveryController` in `web/recovery.mjs` supports bounded-backoff automatic retries (`5 s` stepping up by `1.5x` to `15 s`) across a configurable multi-minute retry window (`Math.max(300000, graceMs)`, i.e., at least five minutes) after the initial grace interval, tracks outage duration (`elapsedSeconds`) and attempt counts, resets counters upon reconnection, and short-circuits immediately via `networkReturned()` when signaling probes or `online` events confirm the link is back.
- `internal/relay/relay.go` raises the paired appliance room inactivity timeout from two minutes to six minutes so 1–5 minute wireless dropouts do not clear an active appliance-signaled session.
- `adaptiveJitterTargetMs` in `web/performance.mjs` scales inbound receiver buffering from `0 ms` on clean links to `40 ms` under mild loss/jitter (`≥ 2%` loss or `≥ 20 ms` jitter) and `100 ms` under heavy wireless noise/freezes/drops, stepping smoothly back down (`100 → 40 → 0`) once the link stabilizes.
- `web/app.js` and `web/style.css` add a frosted-glass stage status HUD (`LIVE` with measured resolution/FPS/RTT, `RECONNECTING` with live elapsed/attempt counters, or `SIGNAL LOST`), **Hide/Show preview** (`pip-hidden`), **Fit/Fill** framing (`object-fit: contain` vs `cover`, locked to `Fit` during remote control), 3-second fullscreen idle chrome fade, Screen Wake Lock (`acquireWakeLock`/`releaseWakeLock`) with status in Connection Doctor, paused-video self-heal when live tracks are present, subtle card/panel surface polish, and a live indicator dot on discovered LAN hosts.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay` (with network/socket access).
- `node --test tests/frontend.test.mjs` passes all 42 tests (including new tests for 5-minute bounded-backoff recovery / `networkReturned()` / window expiry and `adaptiveJitterTargetMs` escalation and step-down).
- `.\build.ps1` builds `dist/PeerStream.exe`, `dist/peerstream` (Ubuntu/Linux amd64), and `dist/peerstream-server-armv7` (Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.6.0 (fa84725-dirty)`.
- Two-browser headless Chrome validation (`PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-webrtc.mjs`) passes all checks against the `0.6.0` binary (with focus emulation enabled prior to headless OS clipboard actions in `validate-webrtc.mjs`).

Target-device validation remains required for real moving-target wireless roaming, 1–5 minute physical Wi-Fi/hotspot dropouts, hardware H.264/AV1 negotiation, Screen Wake Lock behavior across OS power policies, and native Windows tray/`SendInput` interaction.

## Indefinite recovery, full-session recording, built-in speed test, and discovery-free corporate mode — 0.7.0 (2026-11-27)

- **Indefinite reconnection setting**: Added `Config.ReconnectIndefinitely` (`internal/peer/peer.go`) and **Settings → Keep reconnecting indefinitely during outages**. When enabled, `RecoveryController` receives `retryWindowMs = Infinity` and retries with bounded backoff (`5 s` to `15 s`) until connectivity returns or the user ends the call; changing the setting updates any active session's `retryWindowMs` immediately.
- **Full-session recording & export**: Expanded `LatencyLog` (`web/latency.mjs`, default capacity 14,400 samples) to record allowlisted transport/data-channel/signaling/RTCP RTTs, video/audio send & receive throughput (Mbps / kbps), target bitrate, codecs, FPS, resolutions, packet loss, lost packets, frame drops, freezes, limitation reason, jitter-buffer/decode/processing delays, adaptive jitter target, lifecycle events (`recordEvent`), and speed-test results (`recordSpeedTest`), with aggregate `sessionSummary()` and sanitized **Export session CSV** and **Export session JSON** (`peerstream-session-v1`).
- **Built-in peer speed & ping test**: Added `SpeedTest` (`web/speedtest.mjs`, embedded in `web/assets.go`) over a dedicated `"speed-test"` WebRTC DataChannel with a versioned capability handshake, 20-sample ping/jitter/loss burst, paced upload throughput test, and paced download throughput test (zero external binaries or extra firewall ports).
- **Start without network discovery**: Added `Config.StartWithoutDiscovery`, `App.SetNoDiscovery`, `-no-discovery` CLI flag, and `PEERSTREAM_NO_DISCOVERY=1` / `true` env var (`cmd/peerstream/main.go`, `internal/peer/discovery.go`) so restricted/corporate laptops never open UDP 5353 mDNS sockets on startup.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay`, including `TestIndefiniteReconnectAndStartWithoutDiscoverySettings`.
- `node --test tests/frontend.test.mjs` passes all 45 tests (including new tests for >1-hour indefinite recovery, full-session `LatencyLog` aggregation/CSV/JSON sanitization, and paired DataChannel `SpeedTest` ping/upload/download and disposal).
- `.\build.ps1` builds `dist/PeerStream.exe`, `dist/peerstream` (Ubuntu/Linux amd64), and `dist/peerstream-server-armv7` (Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.7.0 (fa84725-dirty)`.
- Two-browser headless Chrome validation (`PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-webrtc.mjs`) passes all checks against the `0.7.0` binary (confirming Doctor at 1460×665, responsive viewports, session CSV export, sharing, clipboard, remote control, and rehosting).

Target-device validation remains required for live multi-peer `SpeedTest` throughput accuracy on physical Wi-Fi/Ethernet, corporate-laptop firewall/multicast-restricted runs with `-no-discovery`, real multi-minute outage recovery under indefinite mode, and native Windows tray/`SendInput` interaction.

## Browser-direct HTTPS guest access (Option A) & Watch-only mode — 0.8.0 (2026-11-27)

- **Temporary HTTPS guest server on desktop hosts (`internal/peer/guest.go`, `peer.go`, `lifecycle.go`)**: Direct Windows and Ubuntu desktop hosts now open a temporary HTTPS guest listener (defaulting to port `47394` with fallback to an ephemeral port) secured by an in-memory ECDSA P-256 self-signed certificate cached per LAN IPv4 address (`guestTLSConfig`). The guest mux serves only the embedded web UI and `/lan/v1/{health,guest-info,join,signal,signals}`, returning `404` for `/api/*` so host configuration, session control, and Windows `SendInput` remain strictly loopback-only.
- **Browser guest mode (`web/app.js`, `web/style.css`)**: Opening `https://<host-ip>:<port>` from Edge or Chrome on a second device (such as a corporate laptop with no executable installed) automatically enters browser-guest mode, fetching non-secret metadata from `/lan/v1/guest-info`, storing only non-secret UI preferences in `localStorage`, holding session Bearer tokens in memory only, and sending `keepalive` hangup signals on End or `pagehide`. Two-way webcam, microphone, screen sharing, clipboard, speed test, and indefinite reconnect are all enabled by default.
- **Optional Watch-only mode**: Added an unchecked **Watch-only** toggle on both browser-guest join and desktop join views (`web/app.js`), skipping `getUserMedia` and negotiating `recvonly` audio/video transceivers for viewers without capture devices.
- **Backlog**: Documented Option B (Raspberry Pi HTTPS Web UI & Signaling Hub) in [the backlog](backlog.md).

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay`, including `TestGuestTLSConfigGeneratesAndCachesECDSACert` and `TestGuestHTTPSHandlerIsolatesLoopbackAPIAndServesSignaling` (`internal/peer/guest_test.go`).
- `node --test tests/frontend.test.mjs` passes all 46 tests (including `preferLowLatencyCodecs` on `recvonly` transceivers).
- `.\build.ps1` builds `dist/PeerStream.exe` (`9,761,280` bytes), `dist/peerstream` (`9,253,048` bytes, Ubuntu/Linux amd64), and `dist/peerstream-server-armv7` (`5,963,960` bytes, Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.8.0 (fa84725-dirty)`.
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-webrtc.mjs` passes all existing desktop-to-desktop WebRTC, responsive viewport, `1460×665` layout, sharing, clipboard, remote-control, recovery, and rehosting checks.
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-guest-https.mjs` passes with a single `-no-discovery` desktop host and a zero-install Chrome tab navigating directly to the host's `https://<lan-ip>:<port>` guest URL, confirming `/api/v1/state` returns `404`, two-way webcam and microphone streaming, WebRTC clipboard transfer, built-in speed test, and clean host rehosting after guest hangup.

Target-device validation remains required for accepting the self-signed certificate prompt in corporate Edge/Chrome on Windows 11, Ubuntu desktop-to-corporate-laptop LAN firewall traversal, and physical webcam/microphone quality over Wi-Fi.

## Persistent guest refresh reconnect, no-PIN host approval, and default PIN-free setting — 0.9.0 (2026-11-27)

- **Browser-guest reconnect across page reloads (`web/app.js`, `internal/peer/peer.go`)**: Browser-guest `reconnectToken` credentials are now persisted locally in `localStorage` (`peerstream.guest.reconnect.v1`, cleared on explicit `403` rejection or **Forget saved device**), while `listenLANPort` retries up to 12 × 100 ms when rehosting so the temporary LAN (`47393`) and HTTPS browser-guest (`47394`) URLs stay stable across guest refreshes. Guest idle screens also poll `/lan/v1/guest-info` every 2.5 s to transition ready automatically after host rehosting.
- **No-PIN knock & explicit host approval (`internal/peer/guest.go`, `internal/peer/peer.go`, `internal/peer/lifecycle.go`, `web/app.js`, `web/style.css`)**: Added `/lan/v1/request-join` (25 s bounded wait, immediate auto-pair when pairing is disabled, one pending request at a time, five-rejection lockout) and loopback-only `/api/v1/session/respond` (returning `404` on the HTTPS guest listener). Any guest/desktop peer without a code can send **Request host approval (no code)** and the desktop waiting view surfaces an alert card with **Approve & connect** and **Reject**.
- **Explicit default no-PIN host setting (`Config.DefaultNoPairing`)**: Added **Settings → Allow direct connection without pairing code by default** (`false` by default) to pre-configure new desktop hosting sessions as PIN-free while keeping pairing codes enabled by default out of the box.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay`, including `TestDefaultNoPairingSettingPersistence` (`internal/peer/lifecycle_test.go`) and `TestGuestApprovalRequestAndPersistentReconnect` (`internal/peer/guest_test.go`).
- `node --test tests/frontend.test.mjs` passes all 46 tests.
- `.\build.ps1` builds `dist/PeerStream.exe` (`9,786,368` bytes), `dist/peerstream` (`9,281,720` bytes, Ubuntu/Linux amd64), and `dist/peerstream-server-armv7` (`5,963,960` bytes, Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.9.0 (fa84725-dirty)`.
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-webrtc.mjs` passes (note: one concurrent run alongside `go test -race` hit a focus-timing race on Doctor scroll/focus, and a clean standalone rerun passed all checks cleanly) and `PEERSTREAM_NO_PAIRING=1` passes (`pairingRequired: false`).
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-guest-https.mjs` passes all 7 checks including stable guest URL reuse after host rehost, `Page.reload()` reconnect without a PIN via persisted `localStorage` credential, and Forget saved device + `Page.reload()` + **Request host approval (no code)** approved on the desktop host.

Target-device validation remains required for physical multi-device refresh/approval flows (e.g., iPhone Safari / corporate Edge/Chrome on LAN), physical webcam/microphone quality, and native Windows tray/`SendInput` interaction.

## Mid-call Watch-only sync, automatic force-refresh reconnect, and Side-by-side layout — 0.10.0 (2026-11-27)

- **Mid-call Watch-only media switching & host awareness (`web/tools.mjs`, `web/app.js`)**: Toggling **Settings → Watch-only mode** mid-call now immediately stops local camera/microphone capture via `replaceTrack(null)` (and frees local capture handles/controllers), or re-acquires media and renegotiates `sendrecv` when switching Watch-only back off. Added `hello.watchOnly` and `peer-state` DataChannel messages in `PeerTools` (plus `sendonly` transceiver direction fallback) so the receiving host replaces its frozen/connecting video placeholder with `"<peer> is in watch-only mode"` and shows `Watch-only peer` in the stage HUD.
- **Automatic browser-guest reconnect on force refresh (`web/app.js`)**: Added `Auto-reconnect after page refresh` (default `true`), tracked per browser tab via `sessionStorage` (`peerstream.guest.autoreconnect.v1`) alongside the persisted `localStorage` reconnect credential. Force-refreshing an active guest tab automatically polls `/lan/v1/guest-info` (with brief startup retry headroom) and rejoins without a PIN once the host returns to waiting; explicit End, Home, Forget saved device, or Cancel disables auto-reconnect for that tab. Autoplay restrictions after reload fall back cleanly to muted playback with a tap/click-to-unmute banner.
- **Side-by-side stage view (`web/app.js`, `web/style.css`)**: Added **Side by side / PiP view** in the call stage actions (`toggle-layout`), displaying peer and local streams side by side on desktop (and stacked on `≤ 650px` viewports) while preserving the underlying `<video>` elements and disabling automatically during Watch-only or remote screen control.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` (outside sandbox) passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay`.
- `node --test tests/frontend.test.mjs` passes all 47 tests (including `PeerTools` initial `watchOnly` handshake and mid-call `peer-state` toggling).
- `.\build.ps1` builds `dist/PeerStream.exe` (`9,801,216` bytes), `dist/peerstream` (`9,294,008` bytes, Ubuntu/Linux amd64), and `dist/peerstream-server-armv7` (`5,963,960` bytes, Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.10.0 (fa84725-dirty)`.
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-webrtc.mjs` passes for both default pairing (`pairingRequired: true`) and `PEERSTREAM_NO_PAIRING=1` (`pairingRequired: false`) on clean reruns after one initial headless Doctor focus/scroll timing failure in each mode.
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-guest-https.mjs` passes all 10 checks, including Side-by-side stage positioning + PiP toggle, mid-call Watch-only stop + host `"is in watch-only mode"` placeholder + live video restore, automatic `Page.reload({ ignoreCache: true })` reconnect during an active call, explicit End staying manual across reload, and no-PIN host approval.

Target-device validation remains required for browser autoplay unmuting after `F5` on iPhone Safari / corporate Edge/Chrome, physical webcam-to-Watch-only transitions on real cameras, physical side-by-side display rendering, and native Windows tray/`SendInput` interaction.

## Multi-client Group Calls (up to 6 participants, full-mesh LAN WebRTC) — 0.11.0 (2026-11-27)

- **Opt-in host Group Call coordination (`internal/protocol/signal.go`, `internal/peer/peer.go`, `guest.go`, `lifecycle.go`)**: Added `from`/`to` peer routing on protocol v1 signals and events, `session.groupMode` (`maxGroupClients = 5`, up to 6 participants total), distinct per-client bearer tokens and queues (`peers[id]`), peer-to-peer WebRTC signaling relay through the host (`offer`/`answer`/`candidate`/`restart`), reusable room codes while occupied, live `peer_joined` / `peer_left` broadcasts when participants join/leave or time out (`75 s` idle reaper), multi-client no-PIN `lanRequestJoin` / `respondJoinRequest`, and group guest counts in `/lan/v1/guest-info`. Rejected appliance relay + group mode cleanly with HTTP `400`.
- **Browser full-mesh `GroupMesh` & responsive grid (`web/group.mjs`, `web/assets.go`, `web/app.js`, `web/style.css`)**: Added **Settings / Session setup → Allow multiple participants (group call, up to 6)** (`false` by default). The desktop host and joining desktop/HTTPS browser clients form a direct LAN WebRTC mesh (`RTCPeerConnection` per remote peer) with Watch-only signaling (`PeerTools`), mic/camera mute, screen sharing across all peers, inline invite bar + no-PIN Approve/Reject card for hosts mid-call, and a responsive 1–6 tile `.group-grid` preserving existing `<video>` elements across peer joins/leaves. Remote screen control and PiP/side-by-side toggle apply to 1:1 calls only.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` (outside sandbox) passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay`, including `TestGroupCallMultiClientSignalingAndLeave` (routing `from`/`to` offers between guests, `peer_left` survival when one client leaves, and HTTP `409` on the 6th client).
- `node --test tests/frontend.test.mjs` passes all 48 tests (including `GroupMesh` offer/answer routing, peer removal, and disposal).
- `.\build.ps1` builds `dist/PeerStream.exe` (`9,852,416` bytes), `dist/peerstream` (`9,343,160` bytes, Ubuntu/Linux amd64), and `dist/peerstream-server-armv7` (`5,963,960` bytes, Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.11.0 (fa84725-dirty)`.
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-group-https.mjs` passes all 5 checks across 3 live Chrome WebRTC peers (1 desktop host + 2 HTTPS browser guests establishing full-mesh live video simultaneously, surviving Guest 1 hangup without interrupting Host ↔ Guest 2, and Guest 1 rejoining mid-call without a PIN using its saved reconnect token).
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-guest-https.mjs` passes all 10 1:1 guest checks.
- `PEERSTREAM_BINARY="dist\PeerStream.exe" node scripts/validate-webrtc.mjs` passes all desktop-to-desktop checks for both default pairing (`pairingRequired: true`) and `PEERSTREAM_NO_PAIRING=1` (`pairingRequired: false`).

Target-device validation remains required for real multi-device LAN full-mesh calls across 3–6 physical laptops/phones (measuring Wi-Fi upload bandwidth and CPU scaling), cross-client client-to-client reachability on partitioned/isolated APs, physical webcam/microphone audio mixing, and native Windows tray/`SendInput` interaction.

## Group call stability, Fit/Fill, lobby sync, and iPhone Safari layout fixes — 0.12.0 (2026-11-27)

- **Instant group placeholder clearing & media-ready binding (`web/app.js`)**: Added `syncGroupPlaceholder(peerId)` so group tile placeholders hide immediately upon `loadeddata`, `playing`, `resize`, or `requestVideoFrameCallback`, re-binding existing `<video>` elements cleanly on every DOM render without waiting for manual Fit or Fullscreen interactions. Put remote `.peer-tile` elements ahead of the local preview tile in `.group-grid`.
- **Consistent Fit (`contain`) / Fill (`cover`) across modes (`web/app.js`, `web/style.css`)**: Updated the `toggle-fit` handler to toggle `.fit-cover` on `#stage` / `#groupGrid` and local preview directly without rebuilding DOM nodes, and aligned CSS rules so remote videos, side-by-side layout, local preview, and `.group-video` default to `object-fit: contain` and switch uniformly to `object-fit: cover` when Fill is active.
- **Shared authoritative group lobby synchronization (`internal/peer/peer.go`, `internal/peer/guest.go`, `internal/peer/lifecycle.go`, `web/group.mjs`, `web/app.js`)**:
  - Raised `eventQueue` capacity (`128` → `512`), assigned monotonically increasing `seq` numbers (`0` for host, `1..N` for guests), and emitted authoritative sorted `"roster"` broadcasts (`broadcastGroupRosterLocked`) on join, hangup, reconnect deduplication, and `75 s` idle timeout (`housekeeping`).
  - Reordered `start()` and `join()` so `GroupMesh` is initialized (and the host's `/api/v1/state` roster is fetched) before starting `runSignals`, and added `GroupMesh.syncRoster(roster)` with deterministic glare-free `selfSeq > peerSeq` offer ordering.
  - Added per-tab `sessionStorage` isolation for `reconnectToken`, tab device name, and `clientId` (`peerstream.guest.instance.v1`) paired with server-side `clientID` deduplication in `completeGroupJoinLocked` and `willReplaceGroupPeerLocked`, preventing multi-tab `localStorage` cross-contamination and preserving every participant during reloads.
- **iPhone Safari grid height & mobile viewport fix (`web/style.css`)**: Added explicit `grid-template-rows: minmax(0, 1fr)` / `grid-template-columns: minmax(0, 1fr)` on `.video-stage`, explicit positioned/flex tracks for `.stage-remote` and `.group-grid`, and `@media (max-width: 650px)` bounds (`min-height: 0`, `overflow: hidden`) so remote video never collapses behind the local self-view on WebKit.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` (outside sandbox) passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay`, including `TestGroupCallMultiClientSignalingAndLeave` (`clientId`-scoped replacement, multi-tab same-`reconnectToken` coexistence, and `roster` verification).
- `node --test tests/frontend.test.mjs` passes all 48 tests (including `GroupMesh.syncRoster` reconciliation).
- `.\build.ps1` builds `dist/PeerStream.exe` (`9,866,240` bytes), `dist/peerstream` (`9,359,544` bytes, Linux amd64), and `dist/peerstream-server-armv7` (`5,963,960` bytes, Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.12.0 (fa84725-dirty)`.
- `PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/validate-group-https.mjs` passes all 8 checks against headless Chrome (3-way connection with auto-hidden placeholders, Fit/Fill `contain`/`cover` on remote and local tiles, `390×844` mobile layout visibility, Guest 1 `Page.reload({ ignoreCache: true })` auto-reconnect with synced `3 / 6 participants` lobbies and zero ghosts, and mid-call leave/rejoin without PIN).
- `PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/validate-guest-https.mjs` passes all 10 1:1 browser-guest checks (including mobile layout, side-by-side Fit/Fill, Watch-only sync, and refresh auto-reconnect).
- `PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/validate-webrtc.mjs` passes all 25 checks in both default (`pairingRequired: true`) and `PEERSTREAM_NO_PAIRING=1` (`pairingRequired: false`) modes.

Target-device validation remains required on physical iPhone Safari (verifying remote grid visibility and WebRTC audio/video), real multi-device Wi-Fi group calls, physical webcam/microphone quality, and native Windows tray/`SendInput` interaction.

## Mobile self-camera card fill & Group Focus mode — 0.13.0 (2026-11-27)

- **Mobile self-camera card fill & control positioning (`web/style.css`)**: Added `max-height: none; min-width: 0; min-height: 0;` to `.video-stage.side-by-side .local-video` and `.group-video, .group-tile-local .local-video` so mobile `@media (max-width: 650px) { .local-video { max-height: 30%; } }` no longer squashes local video inside side-by-side panes or group cards. Changed `.group-tile-local .local-video` to `object-fit: cover` by default (reverting to `contain` when `sharing-local` is active so local screen shares stay uncropped unless Fill is toggled), and moved `.group-stage .stage-actions` to top-right on `≤ 650px` viewports to avoid overlapping `.tile-label` or the floating PiP.
- **Group Call Focus person mode (`web/app.js`, `web/style.css`)**: Added `state.focusedPeerId` with a **Focus** button (`[data-action="focus-peer"]`) on each remote `.group-tile` to expand a single participant (e.g., someone sharing their screen) across the full `.group-stage` with a floating self-view PiP card (`.group-tile-local`) and top-right **Show all (`N`)** (`unfocus-peer`) and **Hide preview / Show preview** (`toggle-pip`) controls. Non-focused peer tiles stay mounted (`1×1`, `opacity: 0`, `pointer-events: none`) so group audio remains continuous without DOM teardown, and leaving or disconnecting from the focused peer automatically returns to the multi-tile grid.

Validation on Windows 11 amd64:
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=linux GOARCH=amd64 go vet ./...` pass.
- `go test -count=1 -race ./...` (outside sandbox) passes across `internal/control`, `internal/discovery`, `internal/peer`, and `internal/relay`.
- `node --test tests/frontend.test.mjs` passes all 48 tests.
- `.\build.ps1` builds `dist/PeerStream.exe` (`9,870,336` bytes), `dist/peerstream` (`9,363,640` bytes, Linux amd64), and `dist/peerstream-server-armv7` (`5,963,960` bytes, Raspberry Pi ARMv7); `.\dist\PeerStream.exe -version` reports `PeerStream 0.13.0 (fa84725-dirty)`.
- `PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/validate-group-https.mjs` passes all 9 checks against headless Chrome (including `.group-tile-local` `cover` fill, `390×844` mobile fill without control overlap, Focus mode expansion + floating local PiP + `toggle-pip` + `Show all`, and auto-exit back to grid when the focused peer leaves).
- `PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/validate-guest-https.mjs` passes all 10 checks.
- `PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/validate-webrtc.mjs` passes all 25 checks in both default (`pairingRequired: true`) and `PEERSTREAM_NO_PAIRING=1` (`pairingRequired: false`) modes.

Target-device validation remains required on physical iPhone portrait/landscape Safari (confirming self-camera card fill, non-overlapping Focus controls, and PiP corner sizing), real multi-device screen-share focus calls, physical webcam/microphone quality, and native Windows tray/`SendInput` interaction.

## Project review and fixes — 0.13.1 (2026-11-27)

- Desktop and appliance signal queues serve ordered pages from the caller’s last event ID. Desktop clients can also read larger batches sent by older hosts. A regression test forwards two 40,000-byte payloads and retrieves the remaining event on the next poll.
- A known device can reconnect when all 128 trust entries are occupied. Adding a new device at capacity replaces one entry. The saved format has no device recency data, so any one of the existing credentials may be evicted. Both direct hosting modes use this policy.
- Host approval requires the pending request’s exact ID. The loopback native-control endpoint enforces the one-to-one restriction for group sessions.
- Group calls discard capture results superseded by Watch-only, share one display picker across repeated clicks, and stop screen capture before attempting to restore the camera to each participant.
- A congested speed-test channel waits for its buffer to drain. Connection Doctor distinguishes unavailable loss, drop and freeze counters from measured zero. Its collapsed session recording skips aggregation, and the expanded view only sorts series that need percentiles.
- In the one-to-one call view, the stage toolbar and self-view have separate space in narrow and short windows. The desktop call browser check verifies their bounds.

Validation results

- The Windows amd64 Go race suite, Windows and Linux amd64 vet, all 53 frontend tests, and the Git whitespace check passed.
- Git Bash ran `./build.sh` for all three release targets. The Windows and Ubuntu (WSL) desktop executables both reported `PeerStream 0.13.1 (fa84725-dirty)`. The appliance build metadata identified Linux ARMv7.
- Headless Chrome passed desktop calling with and without a pairing code, the HTTPS browser-guest suite, and the three-peer group suite. Screenshots and toolbar bounds were checked at 1366×768, 390×844, 844×390 and 640×480. Browser call tests used synthetic capture devices.
- The default Windows startup smoke run timed out waiting for `NotFoundError`. A separate run with `PEERSTREAM_TEST_DENIED_CAPTURE=1` passed all 12 startup, settings, capture-denial and cleanup checks using Chromium’s real permission controls. The missing-device browser path still needs a machine without capture inputs. Set `PEERSTREAM_BROWSER_REPORT` to retain a run separately from historical measurements.
- The Ubuntu WSL release check confirmed single-instance reuse and automatic exit 64.98 seconds after abandoning a paired session. Across five starts, median readiness was 137.74 ms. The idle process used 6,400 KiB RSS in this run.
- Physical Raspberry Pi execution, native Windows tray and input behavior, Safari, real camera and microphone quality, and recovery across a physical network interruption still require target-device checks.

## First public release — 0.1.0 (2026-11-27)

Changes

- Group self-view follows **Fit/Fill**. Previously your own tile was always `object-fit: cover` (cropped), whatever the toggle said.
- **Host the lobby only (do not join the call):** the desktop host admits participants and relays signaling without capturing or receiving media. The roster and join responses leave out the host, signals addressed to the host are dropped, and six guests can join because the host takes no slot.
- Group mesh uplink budget: each video sender gets a share of a fixed total (6 Mbps for cameras, 12 Mbps for screen shares), capped at the 1:1 profile. From four participants up, camera tiles also drop to 1.5× downscale at 24 fps. Unchanged budgets do not call `setParameters` again.
- **What's new** footer dialog renders the embedded `CHANGELOG.md`, which is served at `/changelog.md` on the loopback UI and the HTTPS guest port. The renderer escapes all markup and links only `https:` URLs.
- Recent-peer card: the name and note were laid out inline and overlapped. They now stack.
- Release engineering: version reset to 0.1.0, `LICENSE.md` (PolyForm Noncommercial 1.0.0 with a required notice), a GitHub Actions CI workflow, and a tag-triggered release workflow that keeps the five newest releases. README screenshots come from the real app via `scripts/capture-screenshots.mjs`.

Validation results (Windows 11, Go 1.25.7, Node 22.23.2, Chrome stable, synthetic capture devices)

- `go test -race ./...`, `go vet ./...` (Windows and Linux), 55 frontend tests and `git diff --check` passed. The new Go tests cover lobby-only roster exclusion, dropped host-addressed signals and six-guest capacity, and the changelog route on both handlers. The new frontend tests cover the group budget and the changelog renderer.
- Git Bash `./build.sh` built all three targets. `dist/PeerStream.exe -version` reported `PeerStream 0.1.0`.
- `PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/validate-group-https.mjs` passed all 10 checks, including the self-view `contain`/`cover` toggle and lobby-only hosting (two guests meshed directly, and the host rendered no `<video>` elements).
- `validate-guest-https.mjs` passed 10 checks. `validate-webrtc.mjs` passed 25 checks both with and without `PEERSTREAM_NO_PAIRING=1`.

Still needs target devices: whether the group bitrate budget actually lowers physical uplink and CPU use, native Windows tray and `SendInput`, physical cameras and microphones, Safari, and the Raspberry Pi appliance. The GitHub Actions workflows were syntax-checked locally and are first exercised on GitHub.
