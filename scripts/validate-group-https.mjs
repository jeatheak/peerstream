// Development-only validation for opt-in Group Call (1 desktop host + 2 HTTPS browser guests).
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

const dir = await mkdtemp(tmpdir() + "/peerstream-group-https-");
const ports = await Promise.all([freePort(), freePort()]);
const processes = [], sockets = [], errors = [];
const binary = resolve(process.env.PEERSTREAM_BINARY || "dist/peerstream");
const cfg = join(dir, "config");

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
  const deadline = Date.now() + 35000;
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
  const thirdTab = await (await fetch(`http://127.0.0.1:${ports[1]}/json/new?about:blank`, { method: "PUT" })).json();
  const [host, guest1, guest2] = await Promise.all([client(firstTab), client(secondTab), client(thirdTab)]);
  const hostOrigin = `http://127.0.0.1:${ports[0]}`;

  await host.call("Page.navigate", { url: hostOrigin });
  await host.until('Boolean(document.querySelector("[data-action=start]"))');
  await host.evaluate('document.querySelector("[data-action=start]").click()');
  await host.until('Boolean(document.querySelector("[name=groupMode]"))');
  await host.evaluate('document.querySelector("[name=groupMode]").checked = true; document.querySelector("#hostForm").requestSubmit()');
  await host.until('Boolean(document.querySelector("#groupGrid"))');

  const session = (await (await fetch(hostOrigin + "/api/v1/state")).json()).session;
  assert.equal(session.groupMode, true, "Host started session in group mode");
  assert.ok(session.guestUrl?.startsWith("https://"), "Group host provides HTTPS guest URL");
  assert.match(session.code, /^[0-9]{6}$/);

  // Guest 1 and Guest 2 join the same group room using the room code.
  await guest1.call("Page.navigate", { url: session.guestUrl });
  await guest1.until('Boolean(document.querySelector("#guestJoinForm")) && document.body.textContent.includes("Group call")');
  await guest1.evaluate(`document.querySelector("#guestNameInput").value = "Guest One"; document.querySelector("#codeInput").value = ${JSON.stringify(session.code)}; document.querySelector("#guestJoinForm").requestSubmit()`);
  await host.until('document.querySelectorAll("video[data-peer-id]").length === 1');

  await guest2.call("Page.navigate", { url: session.guestUrl });
  await guest2.until('Boolean(document.querySelector("#guestJoinForm"))');
  await guest2.evaluate(`document.querySelector("#guestNameInput").value = "Guest Two"; document.querySelector("#codeInput").value = ${JSON.stringify(session.code)}; document.querySelector("#guestJoinForm").requestSubmit()`);

  // Every participant sees two live remote peer video streams AND zero stuck placeholders without clicking anything.
  for (const c of [host, guest1, guest2]) {
    await c.until('(() => { const vs = [...document.querySelectorAll("video[data-peer-id]")]; return vs.length === 2 && vs.every(v => v.readyState >= 2 && v.videoWidth > 0) && document.querySelectorAll("[data-peer-placeholder]:not([hidden])").length === 0; })()');
  }
  assert(await host.evaluate('document.querySelector(".call-name").textContent.includes("3 / 6 participants")'));

  // Fit/Fill applies to remote tiles and the self-view alike.
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector(".group-video")).objectFit'), "contain");
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector("#localVideo")).objectFit'), "contain");
  await host.evaluate('document.querySelector("[data-action=toggle-fit]").click()');
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector(".group-video")).objectFit'), "cover");
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector("#localVideo")).objectFit'), "cover");
  await host.evaluate('document.querySelector("[data-action=toggle-fit]").click()');
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector(".group-video")).objectFit'), "contain");
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector("#localVideo")).objectFit'), "contain");

  // Mobile iPhone viewport (390x844) renders BOTH remote videos and local tile filling its card without button overlap.
  await guest2.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await pause(150);
  assert(await guest2.evaluate('(() => { const rs = [...document.querySelectorAll("video[data-peer-id]")]; const l = document.querySelector("#localVideo").getBoundingClientRect(); const tile = document.querySelector(".group-tile-local").getBoundingClientRect(); const actions = document.querySelector(".stage-actions").getBoundingClientRect(); const youLabel = document.querySelector(".group-tile-local .tile-label").getBoundingClientRect(); const noOverlap = actions.bottom <= youLabel.top || actions.top >= youLabel.bottom || actions.right <= youLabel.left || actions.left >= youLabel.right; return rs.length === 2 && rs.every(v => { const r = v.getBoundingClientRect(); return r.height > 80 && r.bottom <= innerHeight; }) && l.height > 80 && l.bottom <= innerHeight && Math.abs(l.height - tile.height) <= 4 && Math.abs(l.width - tile.width) <= 4 && noOverlap; })()'), "Mobile group grid fills local camera card cleanly with no control overlap");
  await guest2.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  // Focus mode: host focuses Guest 1 (first remote tile) -> fills stage + floating self-view PiP; toggle-pip & Show all work.
  await host.evaluate('document.querySelector("[data-action=focus-peer]").click()');
  await host.until('Boolean(document.querySelector("#videoStage.group-focused"))');
  assert(await host.evaluate('(() => { const stage = document.querySelector("#videoStage").getBoundingClientRect(); const ft = document.querySelector(".group-tile.is-focused").getBoundingClientRect(); const localTile = document.querySelector(".group-tile-local").getBoundingClientRect(); const peers = document.querySelectorAll("video[data-peer-id]").length; return peers === 2 && ft.width >= stage.width - 4 && ft.height >= stage.height - 4 && localTile.width > 60 && localTile.width < stage.width * 0.4; })()'), "Focused tile fills stage with floating local PiP while non-focused peer remains mounted");
  await host.evaluate('document.querySelector("[data-action=toggle-pip]").click()');
  assert.equal(await host.evaluate('getComputedStyle(document.querySelector(".group-tile-local")).display'), "none");
  await host.evaluate('document.querySelector("[data-action=toggle-pip]").click()');
  assert.notEqual(await host.evaluate('getComputedStyle(document.querySelector(".group-tile-local")).display'), "none");
  await host.evaluate('document.querySelector("[data-action=unfocus-peer]").click()');
  assert.equal(await host.evaluate('Boolean(document.querySelector("#videoStage.group-focused"))'), false);

  // Force refresh (Page.reload) of Guest 1 during an active 3-way group call:
  // Guest 1 auto-reconnects and Host + Guest 1 + Guest 2 stay 100% synced in roster (zero ghosts / mismatches).
  await guest1.evaluate('window.__preReload = true');
  await guest1.call("Page.reload", { ignoreCache: true });
  await guest1.until('!window.__preReload && (() => { const vs = [...document.querySelectorAll("video[data-peer-id]")]; return vs.length === 2 && vs.every(v => v.readyState >= 2 && v.videoWidth > 0) && document.querySelectorAll("[data-peer-placeholder]:not([hidden])").length === 0; })()');
  for (const c of [host, guest2]) {
    await c.until('(() => { const vs = [...document.querySelectorAll("video[data-peer-id]")]; return vs.length === 2 && vs.every(v => v.readyState >= 2 && v.videoWidth > 0) && document.querySelectorAll("[data-peer-placeholder]:not([hidden])").length === 0; })()');
  }
  assert(await host.evaluate('document.querySelector(".call-name").textContent.includes("3 / 6 participants")'), "Host lobby shows exact 3/6 roster after Guest 1 refresh");

  // Leaving from a currently focused peer automatically exits Focus mode back to the grid.
  await host.evaluate('[...document.querySelectorAll("[data-peer-tile]")].find(t => t.textContent.includes("Guest One")).querySelector("[data-action=focus-peer]").click()');
  await host.until('Boolean(document.querySelector("#videoStage.group-focused"))');
  await guest1.evaluate('document.querySelector("[data-action=end]").click()');
  await guest1.until('Boolean(document.querySelector("#guestJoinForm"))');
  for (const c of [host, guest2]) {
    await c.until('(() => { const vs = [...document.querySelectorAll("video[data-peer-id]")]; return vs.length === 1 && vs[0].readyState >= 2 && vs[0].videoWidth > 0; })()');
  }
  assert.equal(await host.evaluate('Boolean(document.querySelector("#videoStage.group-focused"))'), false, "Host exits focus mode automatically when focused peer leaves");

  // Guest 1 rejoins mid-call without entering the room PIN (persisted reconnect credential).
  await guest1.evaluate('document.querySelector("[data-action=guest-reconnect]").click()');
  for (const c of [host, guest1, guest2]) {
    await c.until('(() => { const vs = [...document.querySelectorAll("video[data-peer-id]")]; return vs.length === 2 && vs.every(v => v.readyState >= 2 && v.videoWidth > 0) && document.querySelectorAll("[data-peer-placeholder]:not([hidden])").length === 0; })()');
  }
  // Lobby-only hosting: the desktop host admits guests without joining the media mesh.
  await host.evaluate('document.querySelector("[data-action=end]").click()');
  await host.until('Boolean(document.querySelector("[data-action=start]"))');
  await host.evaluate('document.querySelector("[data-action=start]").click()');
  await host.until('Boolean(document.querySelector("[name=lobbyOnly]"))');
  await host.evaluate('document.querySelector("[name=lobbyOnly]").checked = true; document.querySelector("#hostForm").requestSubmit()');
  await host.until('Boolean(document.querySelector(".call.lobby"))');
  const lobby = (await (await fetch(hostOrigin + "/api/v1/state")).json()).session;
  assert.equal(lobby.lobbyOnly, true, "Host started a lobby-only room");
  assert.equal(lobby.groupMode, true, "Lobby-only implies group mode");
  for (const [g, name] of [[guest1, "Lobby One"], [guest2, "Lobby Two"]]) {
    await g.call("Page.navigate", { url: lobby.guestUrl });
    await g.until('Boolean(document.querySelector("#guestJoinForm")) && document.body.textContent.includes("host not in call")');
    await g.evaluate(`document.querySelector("#guestNameInput").value = ${JSON.stringify(name)}; document.querySelector("#codeInput").value = ${JSON.stringify(lobby.code)}; document.querySelector("#guestJoinForm").requestSubmit()`);
  }
  for (const g of [guest1, guest2]) {
    await g.until('(() => { const vs = [...document.querySelectorAll("video[data-peer-id]")]; return vs.length === 1 && vs[0].readyState >= 2 && vs[0].videoWidth > 0 && document.querySelector(".call-name").textContent.includes("2 / 6"); })()');
  }
  await host.until('document.querySelectorAll(".lobby-list li").length === 2');
  assert.equal(await host.evaluate('document.querySelectorAll("video").length'), 0, "Lobby host renders no media elements");
  assert(await host.evaluate('document.querySelector(".call-name").textContent.includes("2 / 6")'));
  await host.evaluate('document.querySelector("[data-action=end]").click()');
  await host.until('Boolean(document.querySelector("[data-action=start]"))');

  assert.deepEqual(errors, []);

  console.log(JSON.stringify({
    ok: true,
    guestUrl: session.guestUrl,
    checks: [
      "Desktop host starts opt-in Group Call (up to 6 participants)",
      "Two HTTPS browser guests join the same group room with the shared PIN",
      "All 3 peers establish full-mesh live WebRTC video streams simultaneously with auto-hidden placeholders",
      "Fit/Fill toggles object-fit on remote tiles and the self-view alike",
      "Mobile iPhone viewport (390x844) renders all remote and local group tiles without clipping or control overlap",
      "Focus mode expands a selected participant with floating self-view PiP, Show preview/Hide preview, Show all, and auto-exit on leave",
      "Force-refresh of Guest 1 auto-reconnects and keeps Host/Guest1/Guest2 lobbies synchronized with zero ghosts",
      "Single participant leaving leaves remaining participants connected",
      "Departed guest rejoins the active group room without a PIN using saved reconnect token",
      "Lobby-only host admits two guests who mesh directly while the host renders no media",
    ],
  }, null, 2));
} finally {
  sockets.forEach(s => s.close());
  processes.forEach(p => p.kill("SIGTERM"));
  await pause(1000);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
}
