// Development-only: captures README screenshots from the real application.
// Uses Chrome's synthetic camera/microphone, so video tiles show Chrome's test pattern.
// Run with Node 22+ after building:
//   PEERSTREAM_CHROME=/path/to/chrome PEERSTREAM_BINARY=dist/PeerStream.exe node scripts/capture-screenshots.mjs
// The host's real LAN address is replaced with 192.168.1.20 before each capture.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

assert(process.env.PEERSTREAM_CHROME, "Set PEERSTREAM_CHROME to Chromium/Chrome");
const out = resolve(process.env.PEERSTREAM_SCREENSHOTS || "docs/screenshots");
const pause = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => r(port)); });
});

const dir = await mkdtemp(join(tmpdir(), "peerstream-shots-"));
const ports = await Promise.all([freePort(), freePort()]);
const processes = [], sockets = [];
const binary = resolve(process.env.PEERSTREAM_BINARY || "dist/peerstream");
const cfg = join(dir, "config");
const W = 1280, H = 800;

processes.push(spawn(binary, ["-no-browser", "-no-discovery", "-listen", "127.0.0.1:" + ports[0]], {
  env: { ...process.env, XDG_CONFIG_HOME: cfg, APPDATA: cfg }, stdio: "ignore",
}));
processes.push(spawn(process.env.PEERSTREAM_CHROME, [
  "--headless", "--no-sandbox", "--ignore-certificate-errors", "--hide-scrollbars",
  "--autoplay-policy=no-user-gesture-required",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--disable-dev-shm-usage",
  "--remote-debugging-port=" + ports[1], "--user-data-dir=" + join(dir, "chrome"), "about:blank",
], { stdio: "ignore" }));

async function retry(fn, ms = 35000) {
  const deadline = Date.now() + ms;
  let lastError;
  while (Date.now() < deadline) { try { const result = await fn(); if (result) return result; } catch (error) { lastError = error; } await pause(100); }
  throw lastError || Error("Browser operation timed out");
}

async function client(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl); sockets.push(socket);
  await new Promise(r => socket.addEventListener("open", r, { once: true }));
  let id = 0; const pending = new Map();
  socket.addEventListener("message", e => {
    const m = JSON.parse(e.data);
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); if (p) m.error ? p.reject(m.error) : p.resolve(m.result); }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, { resolve, reject });
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
  const evaluate = async expression => {
    const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  await call("Runtime.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  return { call, evaluate, until: expression => retry(() => evaluate(expression)) };
}

let realIP = "";
async function shot(c, name) {
  if (realIP) {
    await c.evaluate(`(() => {
      const real = ${JSON.stringify(realIP)}, fake = "192.168.1.20";
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) if (walker.currentNode.nodeValue.includes(real)) walker.currentNode.nodeValue = walker.currentNode.nodeValue.replaceAll(real, fake);
      for (const input of document.querySelectorAll("input")) if (input.value.includes(real)) input.value = input.value.replaceAll(real, fake);
      return true;
    })()`);
  }
  // Let entry animations finish and hide transient toasts.
  await pause(1500);
  await c.evaluate('document.querySelector("#toast")?.classList.remove("show"); true');
  await pause(300);
  const { data } = await c.call("Page.captureScreenshot", { format: "png" });
  await writeFile(join(out, name), Buffer.from(data, "base64"));
  console.log("captured", name);
}

const liveTiles = n => `(() => { const vs = [...document.querySelectorAll("video[data-peer-id]")]; return vs.length === ${n} && vs.every(v => v.readyState >= 2 && v.videoWidth > 0); })()`;

try {
  await mkdir(out, { recursive: true });
  await retry(async () => (await fetch(`http://127.0.0.1:${ports[0]}/api/v1/health`)).ok && (await fetch(`http://127.0.0.1:${ports[1]}/json`)).ok);
  const firstTab = (await (await fetch(`http://127.0.0.1:${ports[1]}/json`)).json()).find(t => t.type === "page");
  const tab = async () => client(await (await fetch(`http://127.0.0.1:${ports[1]}/json/new?about:blank`, { method: "PUT" })).json());
  const host = await client(firstTab);
  const [guest1, guest2] = [await tab(), await tab()];
  const hostOrigin = `http://127.0.0.1:${ports[0]}`;

  await host.call("Page.navigate", { url: hostOrigin });
  await host.until('Boolean(document.querySelector("[data-action=start]"))');
  await host.evaluate(`fetch("/api/v1/settings", { method: "POST", headers: { "Content-Type": "application/json", "X-PeerStream": "1" }, body: JSON.stringify({ deviceName: "Living Room PC", quality: "automatic", rememberPeers: true }) }).then(r => r.ok)`);
  await host.call("Page.reload");
  await host.until('Boolean(document.querySelector("[data-action=start]"))');
  await shot(host, "home.png");

  await host.evaluate('document.querySelector("[data-action=start]").click()');
  await host.until('Boolean(document.querySelector("[name=lobbyOnly]"))');
  await shot(host, "host-setup.png");

  // 1:1 call: desktop host with a browser-only HTTPS guest.
  await host.evaluate('document.querySelector("#hostForm").requestSubmit()');
  await host.until('Boolean(document.querySelector("[data-action=copy-details]"))');
  let session = (await (await fetch(hostOrigin + "/api/v1/state")).json()).session;
  realIP = session.address.split(":")[0];
  await shot(host, "waiting.png");
  await guest1.call("Page.navigate", { url: session.guestUrl });
  await guest1.until('Boolean(document.querySelector("#guestJoinForm"))');
  await guest1.evaluate(`document.querySelector("#guestNameInput").value = "Kitchen laptop"`);
  await shot(guest1, "browser-guest.png");
  await guest1.evaluate(`document.querySelector("#codeInput").value = ${JSON.stringify(session.code)}; document.querySelector("#guestJoinForm").requestSubmit()`);
  await host.until('(() => { const v = document.querySelector("#remoteVideo"); return v && v.readyState >= 2 && v.videoWidth > 0; })()');
  await pause(1500);
  await shot(host, "call.png");
  await host.evaluate('document.querySelector("[data-action=end]").click()');
  await host.until('Boolean(document.querySelector("[data-action=start]"))');

  // Group call with three participants.
  await host.evaluate('document.querySelector("[data-action=start]").click()');
  await host.until('Boolean(document.querySelector("[name=groupMode]"))');
  await host.evaluate('document.querySelector("[name=groupMode]").checked = true; document.querySelector("#hostForm").requestSubmit()');
  await host.until('Boolean(document.querySelector("#groupGrid"))');
  session = (await (await fetch(hostOrigin + "/api/v1/state")).json()).session;
  for (const [g, name] of [[guest1, "Kitchen laptop"], [guest2, "Office"]]) {
    await g.call("Page.navigate", { url: session.guestUrl });
    await g.until('Boolean(document.querySelector("#guestJoinForm"))');
    await g.evaluate(`document.querySelector("#guestNameInput").value = ${JSON.stringify(name)}; document.querySelector("#codeInput").value = ${JSON.stringify(session.code)}; document.querySelector("#guestJoinForm").requestSubmit()`);
  }
  await host.until(liveTiles(2));
  await pause(1500);
  await shot(host, "group-call.png");
  await host.evaluate('document.querySelector("[data-action=end]").click()');
  await host.until('Boolean(document.querySelector("[data-action=start]"))');

  // Lobby-only host: admits participants without joining the call.
  await host.evaluate('document.querySelector("[data-action=start]").click()');
  await host.until('Boolean(document.querySelector("[name=lobbyOnly]"))');
  await host.evaluate('document.querySelector("[name=lobbyOnly]").checked = true; document.querySelector("#hostForm").requestSubmit()');
  await host.until('Boolean(document.querySelector(".call.lobby"))');
  session = (await (await fetch(hostOrigin + "/api/v1/state")).json()).session;
  for (const [g, name] of [[guest1, "Kitchen laptop"], [guest2, "Office"]]) {
    await g.call("Page.navigate", { url: session.guestUrl });
    await g.until('Boolean(document.querySelector("#guestJoinForm"))');
    await g.evaluate(`document.querySelector("#guestNameInput").value = ${JSON.stringify(name)}; document.querySelector("#codeInput").value = ${JSON.stringify(session.code)}; document.querySelector("#guestJoinForm").requestSubmit()`);
  }
  await host.until('document.querySelectorAll(".lobby-list li").length === 2');
  await guest1.until(liveTiles(1));
  await shot(host, "lobby-host.png");
  await host.evaluate('document.querySelector("[data-action=end]").click()');
  await host.until('Boolean(document.querySelector("[data-action=start]"))');

  await host.evaluate('document.querySelector("#changelogBtn").click()');
  await host.until('Boolean(document.querySelector("#changelogBody h3"))');
  await shot(host, "whats-new.png");
} finally {
  sockets.forEach(s => s.close());
  processes.forEach(p => p.kill("SIGTERM"));
  await pause(1000);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
}
