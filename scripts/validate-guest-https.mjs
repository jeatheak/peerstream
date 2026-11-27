// Development-only validation for Option A: single desktop host + zero-install HTTPS browser guest.
// Run with Node 22+ and PEERSTREAM_CHROME after ./build.ps1 or ./build.sh.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

assert(process.env.PEERSTREAM_CHROME, "Set PEERSTREAM_CHROME to Chromium/Chrome");
const pause = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => r(port)); });
});

const dir = await mkdtemp(tmpdir() + "/peerstream-guest-https-");
const ports = await Promise.all([freePort(), freePort()]);
const processes = [], sockets = [], errors = [];
const binary = resolve(process.env.PEERSTREAM_BINARY || "dist/peerstream");
const cfg = join(dir, "config");

// Spawn ONLY ONE desktop PeerStream process (host); guest uses HTTPS directly in Chrome.
processes.push(spawn(binary, ["-no-browser", "-no-discovery", "-listen", "127.0.0.1:" + ports[0]], {
  env: { ...process.env, XDG_CONFIG_HOME: cfg, APPDATA: cfg }, stdio: "ignore",
}));
processes.push(spawn(process.env.PEERSTREAM_CHROME, [
  "--headless", "--no-sandbox", "--ignore-certificate-errors",
  "--autoplay-policy=no-user-gesture-required",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--disable-dev-shm-usage",
  "--remote-debugging-port=" + ports[1], "--user-data-dir=" + join(dir, "chrome"), "about:blank",
], { stdio: "ignore" }));

async function retry(fn) {
  const deadline = Date.now() + 30000;
  let lastError;
  while (Date.now() < deadline) { try { const result = await fn(); if (result) return result; } catch (error) { lastError = error; } await pause(100); }
  if (lastError) throw lastError;
  throw Error("Browser operation timed out");
}

async function client(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl); sockets.push(socket);
  await new Promise(r => socket.addEventListener("open", r, { once: true }));
  let id = 0; const pending = new Map();
  socket.addEventListener("message", e => {
    const m = JSON.parse(e.data);
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); if (p) m.error ? p.reject(m.error) : p.resolve(m.result); }
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timeout = setTimeout(() => { pending.delete(requestId); reject(Error("DevTools timeout: " + method)); }, 20000);
    pending.set(requestId, { resolve: result => { clearTimeout(timeout); resolve(result); }, reject: error => { clearTimeout(timeout); reject(error); } });
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
  const evaluate = async expression => {
    const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  await call("Runtime.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  return { call, evaluate, until: expression => retry(() => evaluate(expression)) };
}

try {
  await retry(async () => {
    if (!(await fetch(`http://127.0.0.1:${ports[0]}/api/v1/health`)).ok) return false;
    return (await fetch(`http://127.0.0.1:${ports[1]}/json`)).ok;
  });

  const firstTab = (await (await fetch(`http://127.0.0.1:${ports[1]}/json`)).json()).find(t => t.type === "page");
  const secondTab = await (await fetch(`http://127.0.0.1:${ports[1]}/json/new?about:blank`, { method: "PUT" })).json();
  const [host, guest] = await Promise.all([client(firstTab), client(secondTab)]);
  const hostOrigin = `http://127.0.0.1:${ports[0]}`;

  await host.call("Page.navigate", { url: hostOrigin });
  await host.until('Boolean(document.querySelector("[data-action=start]"))');
  await host.evaluate('document.querySelector("[data-action=start]").click()');
  assert(await host.evaluate('document.querySelector("[name=allowBrowserGuest]").checked'), "Browser guest HTTPS access enabled by default");
  await host.evaluate('document.querySelector("#hostForm").requestSubmit()');
  await host.until('document.body.textContent.includes("Waiting for peer")');

  const session = (await (await fetch(hostOrigin + "/api/v1/state")).json()).session;
  assert.ok(session?.guestUrl?.startsWith("https://"), "Host provides HTTPS guest URL: " + session?.guestUrl);
  assert.match(session.code, /^[0-9]{6}$/);

  // Zero-install browser guest connects directly to the host's temporary HTTPS URL.
  await guest.call("Page.navigate", { url: session.guestUrl });
  await guest.until('Boolean(document.querySelector("#guestJoinForm"))');
  assert.equal(await guest.evaluate('document.querySelector("#guestWatchOnly").checked'), false, "Two-way webcam & audio enabled by default for corporate browser guest");
  assert.equal(await guest.evaluate('(async () => (await fetch("/api/v1/state")).status)()'), 404, "Host loopback API is blocked on HTTPS guest listener");

  // Connect with two-way webcam and microphone enabled (default).
  await guest.evaluate(`document.querySelector("#guestNameInput").value = "Corporate Laptop"; document.querySelector("#codeInput").value = ${JSON.stringify(session.code)}; document.querySelector("#guestJoinForm").requestSubmit()`);

  for (const c of [host, guest]) {
    await c.until('Boolean(document.querySelector(".call-controls"))');
    await c.until('document.querySelector("#remoteVideo").readyState >= 2 && document.querySelector("#remoteVideo").videoWidth > 0');
  }
  assert(await host.evaluate('document.querySelector("#remoteVideo").srcObject.getAudioTracks().length >= 1'), "Host receives audio from corporate browser guest");
  assert(await guest.evaluate('document.querySelector("#remoteVideo").srcObject.getAudioTracks().length >= 1'), "Browser guest receives audio from host");

  // Peer clipboard and built-in WebRTC speed test work over direct HTTPS guest session.
  await guest.evaluate('document.querySelector("[data-action=clipboard]").click()');
  await guest.until('!document.querySelector("[data-action=send-clipboard]").disabled');
  await guest.evaluate('document.querySelector("#clipboardDraft").value = "hello from browser guest"; document.querySelector("[data-action=send-clipboard]").click()');
  await host.evaluate('document.querySelector("[data-action=clipboard]").click()');
  await host.until('document.querySelector("#clipboardReceived").value === "hello from browser guest"');
  await host.evaluate('document.querySelector("[data-action=close-clipboard]").click()');
  await guest.evaluate('document.querySelector("[data-action=close-clipboard]").click()');

  await guest.evaluate('document.querySelector("#doctorBtn").click()');
  await guest.until('!document.querySelector("[data-action=speed-test]").disabled');
  await guest.evaluate('document.querySelector("[data-action=speed-test]").click()');
  await guest.until('document.querySelector("#speedTestMetrics").textContent.includes("Upload throughput") && document.querySelector("#speedTestMetrics").textContent.includes("Mbps")');
  await guest.evaluate('document.querySelector("[data-action=back]").click()');

  // Side-by-side video layout shows remote and local video streams next to each other and honors Fit/Fill.
  await host.evaluate('document.querySelector("[data-action=toggle-layout]").click()');
  await host.until('document.querySelector("#videoStage")?.classList.contains("side-by-side")');
  assert(await host.evaluate('(() => { const r = document.querySelector("#remoteVideo").getBoundingClientRect(), l = document.querySelector("#localVideo").getBoundingClientRect(); return r.width > 100 && l.width > 100 && l.left >= r.right - 2; })()'), "Side-by-side stage places peer and local videos next to each other");
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector("#remoteVideo")).objectFit'), "contain");
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector("#localVideo")).objectFit'), "contain");
  await host.evaluate('document.querySelector("[data-action=toggle-fit]").click()');
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector("#remoteVideo")).objectFit'), "cover");
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector("#localVideo")).objectFit'), "cover");
  await host.evaluate('document.querySelector("[data-action=toggle-fit]").click()');
  await host.evaluate('document.querySelector("[data-action=toggle-layout]").click()');
  await host.until('!document.querySelector("#videoStage")?.classList.contains("side-by-side")');

  // Mobile iPhone viewport (390x844) keeps remote video full-sized (not collapsed to local PiP only).
  await guest.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await pause(150);
  assert(await guest.evaluate('document.querySelector("#remoteVideo").getBoundingClientRect().height > 200'), "1:1 remote video keeps visible height on iPhone viewport");
  await guest.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  // Mid-call Watch-only toggle stops local camera/mic immediately and notifies host, then restores cleanly.
  await guest.evaluate('document.querySelector("#settingsBtn").click()');
  await guest.until('Boolean(document.querySelector("#settingsForm [name=watchOnly]"))');
  await guest.evaluate('document.querySelector("#settingsForm [name=watchOnly]").checked = true; document.querySelector("#settingsForm").requestSubmit()');
  await guest.until('Boolean(document.querySelector(".call-controls")) && document.querySelector("#videoStage").classList.contains("pip-hidden") && !document.querySelector("#localVideo")?.srcObject');
  await host.until('!document.querySelector("#videoPlaceholder").hidden && document.querySelector("#videoPlaceholder").textContent.includes("is in watch-only mode")');

  await guest.evaluate('document.querySelector("#settingsBtn").click()');
  await guest.until('Boolean(document.querySelector("#settingsForm [name=watchOnly]"))');
  await guest.evaluate('document.querySelector("#settingsForm [name=watchOnly]").checked = false; document.querySelector("#settingsForm").requestSubmit()');
  await guest.until('Boolean(document.querySelector(".call-controls")) && !document.querySelector("#videoStage").classList.contains("pip-hidden") && Boolean(document.querySelector("#localVideo")?.srcObject)');
  await host.until('document.querySelector("#videoPlaceholder").hidden && document.querySelector("#remoteVideo").videoWidth > 0');

  // Force refresh (Page.reload with ignoreCache) during active call automatically reconnects without PIN or clicks.
  await guest.evaluate('window.__preReload = true');
  await guest.call("Page.reload", { ignoreCache: true });
  await guest.until('!window.__preReload && Boolean(document.querySelector(".call-controls"))');
  for (const c of [host, guest]) {
    await c.until('Boolean(document.querySelector(".call-controls"))');
    await c.until('document.querySelector("#remoteVideo").readyState >= 2 && document.querySelector("#remoteVideo").videoWidth > 0');
  }

  // Explicit End hangup returns desktop host to waiting and does NOT auto-reconnect across reloads.
  await guest.evaluate('document.querySelector("[data-action=end]").click()');
  await guest.until('Boolean(document.querySelector("#guestJoinForm"))');
  await host.until('document.body.textContent.includes("Waiting for peer")');
  const session2 = (await (await fetch(hostOrigin + "/api/v1/state")).json()).session;
  assert.equal(session2?.guestUrl, session.guestUrl, "Rehosted session keeps stable HTTPS guest URL");

  // Manual reconnect without PIN still works after explicit End + reload.
  await guest.evaluate('window.__preReload = true');
  await guest.call("Page.reload");
  await guest.until('!window.__preReload && Boolean(document.querySelector("[data-action=guest-reconnect]:not([disabled])"))');
  assert.ok(await guest.evaluate('localStorage.getItem("peerstream.guest.reconnect.v1")'), "Reconnect token persisted in localStorage");
  await guest.evaluate('document.querySelector("[data-action=guest-reconnect]").click()');
  for (const c of [host, guest]) {
    await c.until('Boolean(document.querySelector(".call-controls"))');
    await c.until('document.querySelector("#remoteVideo").readyState >= 2 && document.querySelector("#remoteVideo").videoWidth > 0');
  }

  // End call again, forget saved device, reload, and verify host Approve flow without PIN.
  await guest.evaluate('document.querySelector("[data-action=end]").click()');
  await guest.until('Boolean(document.querySelector("[data-action=guest-forget]"))');
  await guest.evaluate('document.querySelector("[data-action=guest-forget]").click()');
  await guest.until('!document.querySelector("[data-action=guest-reconnect]")');
  await host.until('document.body.textContent.includes("Waiting for peer")');

  await guest.evaluate('window.__preReload = true');
  await guest.call("Page.reload");
  await guest.until('!window.__preReload && Boolean(document.querySelector("[data-action=guest-request-approval]")) && document.body.textContent.includes("Ready to connect")');
  await guest.evaluate('document.querySelector("[data-action=guest-request-approval]").click()');
  await host.until('Boolean(document.querySelector("[data-action=approve-join]"))');
  await host.evaluate('document.querySelector("[data-action=approve-join]").click()');
  for (const c of [host, guest]) {
    await c.until('Boolean(document.querySelector(".call-controls"))');
    await c.until('document.querySelector("#remoteVideo").readyState >= 2 && document.querySelector("#remoteVideo").videoWidth > 0');
  }
  assert.deepEqual(errors, []);

  console.log(JSON.stringify({
    ok: true,
    guestUrl: session.guestUrl,
    checks: [
      "Single desktop host starts temporary HTTPS guest server with -no-discovery",
      "Zero-install browser guest loads UI directly over HTTPS and /api/v1/* returns 404",
      "Corporate browser guest streams two-way webcam and microphone by default",
      "Host and HTTPS browser guest exchange live WebRTC video, audio, clipboard, and speed test",
      "Side-by-side stage view positions peer and local streams adjacent and toggles cleanly back to PiP",
      "Mid-call Watch-only toggle stops local media, notifies host placeholder, and restores webcam/audio cleanly",
      "Force refresh during active call auto-reconnects browser guest to host without PIN or clicks",
      "Explicit End hangup rehosts desktop waiting session and stays manual across reload",
      "Browser guest reconnects without PIN after Page.reload() using persisted credential",
      "Browser guest with no saved credential requests no-PIN connection and host approves",
    ],
  }, null, 2));
} finally {
  sockets.forEach(s => s.close());
  processes.forEach(p => p.kill("SIGTERM"));
  await pause(1000);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
}
