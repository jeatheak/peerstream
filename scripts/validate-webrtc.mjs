// Development-only two-browser WebRTC smoke test using synthetic browser devices.
// No npm packages; run with Node 22+ and PEERSTREAM_CHROME after ./build.sh.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
assert(process.env.PEERSTREAM_CHROME, "Set PEERSTREAM_CHROME to Chromium");
const pause = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => r(port)); });
});
const dir = await mkdtemp(tmpdir() + "/peerstream-webrtc-");
const ports = await Promise.all([freePort(), freePort(), freePort()]);
const processes = [], sockets = [], errors = [], requests = [];
const binary = resolve(process.env.PEERSTREAM_BINARY || "dist/peerstream");
for (let i = 0; i < 2; i++) {
  const cfg = join(dir, "config" + i);
  processes.push(spawn(binary, ["-no-browser", "-listen", "127.0.0.1:" + ports[i]], {
    env: { ...process.env, XDG_CONFIG_HOME: cfg, APPDATA: cfg }, stdio: "ignore",
  }));
}
processes.push(spawn(process.env.PEERSTREAM_CHROME, [
  "--headless", "--no-sandbox", "--autoplay-policy=no-user-gesture-required",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--disable-dev-shm-usage",
  "--remote-debugging-port=" + ports[2], "--user-data-dir=" + dir + "/chrome", "about:blank",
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
    if (m.method === "Network.requestWillBeSent") requests.push(m.params.request.url);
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
  await call("Runtime.enable"); await call("Network.enable");
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
  return { call, evaluate, until: expression => retry(() => evaluate(expression)) };
}
try {
  await retry(async () => {
    for (const port of ports.slice(0, 2)) if (!(await fetch(`http://127.0.0.1:${port}/api/v1/health`)).ok) return false;
    return (await fetch(`http://127.0.0.1:${ports[2]}/json`)).ok;
  });
  const tabsURL = `http://127.0.0.1:${ports[2]}/json`;
  const firstTab = (await (await fetch(tabsURL)).json()).find(t => t.type === "page");
  const secondTab = await (await fetch(`http://127.0.0.1:${ports[2]}/json/new?about:blank`, { method: "PUT" })).json();
  const [host, joiner] = await Promise.all([client(firstTab), client(secondTab)]);
  const urls = ports.slice(0, 2).map(p => `http://127.0.0.1:${p}`);
  await Promise.all([host.call("Page.navigate", { url: urls[0] }), joiner.call("Page.navigate", { url: urls[1] })]);
  for (const c of [host, joiner]) await c.until('Boolean(document.querySelector("[data-action=start]"))');
  for (const name of ["mic", "mic-off", "video", "video-off", "phone-off"])
    assert.equal((await fetch(urls[0] + `/icons/${name}.svg`)).status, 200);
  assert.equal((await fetch(urls[0] + "/performance.mjs")).status, 200);
  await host.evaluate('document.querySelector("[data-action=start]").click()');
  assert(await host.evaluate('document.querySelector("[name=requirePairing]").checked'), "Pairing code is required by default");
  if (process.env.PEERSTREAM_NO_PAIRING) await host.evaluate('document.querySelector("[name=requirePairing]").checked = false');
  await host.evaluate('document.querySelector("#hostForm").requestSubmit()');
  await host.until('document.body.textContent.includes("Waiting for peer")');
  await host.call("Emulation.setDeviceMetricsOverride", { width: 1460, height: 665, deviceScaleFactor: 1, mobile: false });
  assert(await host.evaluate('(() => { const b = document.querySelector("[data-action=end]").getBoundingClientRect(); return b.bottom < document.querySelector(".footer").getBoundingClientRect().top && document.querySelector("#app").scrollHeight <= document.querySelector("#app").clientHeight + 1; })()'), "Waiting controls fit screenshot-sized window without scrolling");
  if (process.env.PEERSTREAM_SCREENSHOT) {
    await pause(200);
    const shot = await host.call("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.PEERSTREAM_SCREENSHOT + "-waiting.png", Buffer.from(shot.data, "base64"));
  }
  await joiner.call("Emulation.setDeviceMetricsOverride", { width: 1460, height: 665, deviceScaleFactor: 1, mobile: false });
  await joiner.evaluate('document.querySelector("#doctorBtn").click()');
  await joiner.until('Boolean(document.querySelector("#technicalDetails"))');
  if (process.env.PEERSTREAM_SCREENSHOT) {
    await pause(200);
    const shot = await joiner.call("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.PEERSTREAM_SCREENSHOT + "-doctor.png", Buffer.from(shot.data, "base64"));
  }
  assert(await joiner.evaluate('document.querySelector("[data-action=copy-report]").getBoundingClientRect().bottom < document.querySelector(".footer").getBoundingClientRect().top'), "Doctor actions fit screenshot-sized window");
  await joiner.evaluate('document.querySelector("[data-action=back]").click()');
  const session = (await (await fetch(urls[0] + "/api/v1/state")).json()).session;
  assert.equal(session.pairingRequired, !process.env.PEERSTREAM_NO_PAIRING);
  // Discovery is real multicast; selecting a discovered host still asks for its code.
  const discoveredTarget = `Array.from(document.querySelectorAll("[data-action=discovered]")).find(b => b.dataset.address === ${JSON.stringify(session.address)})`;
  await joiner.until(`Boolean(${discoveredTarget})`);
  await joiner.evaluate(`${discoveredTarget}.click()`);
  assert.equal(await joiner.evaluate('document.querySelector("#hostInput").value'), session.address);
  await joiner.call("Emulation.setDeviceMetricsOverride", { width: 1460, height: 665, deviceScaleFactor: 1, mobile: false });
  assert(await joiner.evaluate('document.querySelector("#joinForm button").getBoundingClientRect().bottom < document.querySelector(".footer").getBoundingClientRect().top'), "Join button fits screenshot-sized window");
  if (process.env.PEERSTREAM_SCREENSHOT) {
    await pause(200);
    const shot = await joiner.call("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.PEERSTREAM_SCREENSHOT + "-join.png", Buffer.from(shot.data, "base64"));
  }
  await joiner.evaluate(`document.querySelector("#hostInput").value = ${JSON.stringify(session.address)}; document.querySelector("#codeInput").value = ${JSON.stringify(session.code)}; document.querySelector("#joinForm").requestSubmit()`);
  for (const c of [host, joiner]) {
    await c.until('Boolean(document.querySelector(".call-controls"))');
    await c.until('document.querySelector("#remoteVideo").readyState >= 2 && document.querySelector("#remoteVideo").videoWidth > 0');
    await c.evaluate('window.savedRemote = document.querySelector("#remoteVideo"); window.savedLocal = document.querySelector("#localVideo")');
  }
  // Clipboard transfer uses the actual reliable WebRTC channel and explicit OS
  // clipboard actions. It must render text literally and clear it on teardown.
  const clipboardText = '<script>peer text</script>\nUnicode: 😀 café';
  for (const c of [host, joiner]) {
    await c.evaluate('document.querySelector("[data-action=clipboard]").click()');
    await c.until('!document.querySelector("[data-action=send-clipboard]").disabled');
  }
  await host.call("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite", "audioCapture", "videoCapture"], origin: urls[0] });
  await joiner.call("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite", "audioCapture", "videoCapture"], origin: urls[1] });
  await host.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await joiner.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await host.call("Page.bringToFront");
  await host.evaluate(`navigator.clipboard.writeText(${JSON.stringify(clipboardText)})`);
  await host.evaluate('document.querySelector("[data-action=read-clipboard]").click()');
  await host.until(`document.querySelector("#clipboardDraft").value === ${JSON.stringify(clipboardText)}`);
  await host.evaluate('document.querySelector("[data-action=send-clipboard]").click()');
  await joiner.until(`document.querySelector("#clipboardReceived").value === ${JSON.stringify(clipboardText)}`);
  assert(await joiner.evaluate('!document.querySelector(".clipboard-panel script")'), "Peer clipboard text cannot create markup");
  await joiner.call("Page.bringToFront");
  await joiner.evaluate('document.querySelector("[data-action=copy-clipboard]").click()');
  assert.equal((await joiner.evaluate('navigator.clipboard.readText()')).replace(/\r\n/g, "\n"), clipboardText);
  await host.call("Page.bringToFront");
  await host.evaluate('window.savedDraft = document.querySelector("#clipboardDraft"); savedDraft.focus(); savedDraft.setSelectionRange(2,6)');
  await joiner.evaluate('document.querySelector("#clipboardDraft").value = "reply"; document.querySelector("[data-action=send-clipboard]").click()');
  await host.until('document.querySelector("#clipboardReceived").value === "reply"');
  assert(await host.evaluate('document.querySelector("#clipboardDraft") === savedDraft && document.activeElement === savedDraft && savedDraft.selectionStart === 2 && savedDraft.selectionEnd === 6'), "Peer messages preserve clipboard editor focus and selection");
  await host.until('document.querySelector("#clipboardDelivery").textContent === "Text received by peer"');
  await host.evaluate('document.querySelector("[data-action=copy-clipboard]").focus()');
  await host.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  assert(await host.evaluate('document.querySelector("#clipboardDialog").contains(document.activeElement)'), "Clipboard keyboard focus stays inside the modal");
  await host.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await host.until('!document.querySelector("#clipboardDialog")');
  assert(await host.evaluate('document.activeElement.dataset.action === "clipboard"'), "Escape returns focus to the Clipboard button");
  await host.evaluate('document.querySelector("[data-action=clipboard]").click()');

  for (const c of [host, joiner]) await c.evaluate('document.querySelector("[data-action=close-clipboard]").click()');
  const realNative = (await (await fetch(urls[0] + "/api/v1/health")).json()).nativeControl === true;
  if (process.platform !== "win32") assert.equal(realNative, false);
  assert(await host.evaluate('document.querySelector("[data-action=allow-control]").disabled'));
  // Real browser display capture, replacement, restoration and mic continuity.
  await host.call("Page.bringToFront");
  await host.evaluate('window.cameraTrack = savedLocal.srcObject.getVideoTracks()[0]; window.microphoneTrack = savedLocal.srcObject.getAudioTracks()[0]; document.querySelector("[data-action=share]").click()');
  await host.until('document.querySelector("[data-action=share]")?.textContent.includes("Stop sharing")');
  assert(await host.evaluate('savedLocal.srcObject.getVideoTracks()[0] !== cameraTrack && !cameraTrack.enabled && microphoneTrack.enabled && microphoneTrack.readyState === "live"'), "Screen replaces camera while microphone remains live: " + JSON.stringify(await host.evaluate('({sameTrack:savedLocal.srcObject.getVideoTracks()[0]===cameraTrack,cameraEnabled:cameraTrack.enabled,micEnabled:microphoneTrack.enabled,micState:microphoneTrack.readyState,trackState:savedLocal.srcObject.getVideoTracks()[0].readyState})')));
  // Keep both test tabs visible, as they would be on two separate desktops.
  await host.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await joiner.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  // Simulate only the Windows driver/capability in this development check.
  // The permission UI, actual peer data channel and browser input handlers run
  // unchanged; these assertions do not establish native Windows behavior.
  await host.evaluate(`(() => {
    window.nativeActions = []; window.nativeGranted = false;
    window.originalFetch = window.fetch;
    const track = savedLocal.srcObject.getVideoTracks()[0], settings = track.getSettings.bind(track);
    track.getSettings = () => ({ ...settings(), displaySurface: "monitor" });
    window.fetch = async (url, options) => {
      if (url === "/api/v1/control") {
        const request = JSON.parse(options.body); nativeActions.push(request);
        if (request.action === "grant") nativeGranted = true;
        if (request.action === "revoke") nativeGranted = false;
        return new Response(JSON.stringify(request.action === "grant" ? { token: "c".repeat(64) } : { ok: true }), { headers: { "Content-Type": "application/json" } });
      }
      const response = await originalFetch(url, options);
      if (url === "/api/v1/health") { const health = await response.json(); window.mockNativeHealth = true; return new Response(JSON.stringify({ ...health, nativeControl: true }), { headers: { "Content-Type": "application/json" } }); }
      return response;
    };
  })()`);
  await host.evaluate('document.querySelector("#doctorBtn").click()');
  await host.until('window.mockNativeHealth === true');
  await host.evaluate('document.querySelector("[data-action=back]").click()');
  await host.until('!document.querySelector("[data-action=allow-control]").disabled');
  await host.evaluate('document.querySelector("[data-action=allow-control]").click()');
  await joiner.until('!document.querySelector("[data-action=control-screen]").disabled');
  await host.evaluate('document.querySelector("#doctorBtn").click()');
  assert(await host.evaluate('document.querySelector("#controlAccessBar [data-action=allow-control]").getBoundingClientRect().bottom < innerHeight'), "Revoke control remains visible in Doctor");
  if (process.env.PEERSTREAM_SCREENSHOT) {
    const shot = await host.call("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.PEERSTREAM_SCREENSHOT + "-control-doctor.png", Buffer.from(shot.data, "base64"));
  }
  await host.evaluate('document.querySelector("[data-action=back]").click()');
  await joiner.call("Page.bringToFront");
  await joiner.evaluate('document.querySelector("[data-action=control-screen]").click()');
  const point = await joiner.evaluate('(() => { const r = savedRemote.getBoundingClientRect(); return { x: r.left+r.width/2, y: r.top+r.height/2 }; })()');
  await joiner.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await joiner.call("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
  await joiner.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
  await joiner.call("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: 120 });
  await joiner.call("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
  await joiner.call("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, autoRepeat: true });
  await joiner.call("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
  await joiner.call("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: 2 });
  await host.until('nativeActions.some(a=>a.event?.kind === "button" && a.event.down) && nativeActions.some(a=>a.event?.kind === "button" && !a.event.down) && nativeActions.some(a=>a.event?.kind === "wheel") && nativeActions.some(a=>a.event?.code === "KeyA" && a.event.down) && nativeActions.some(a=>a.event?.code === "KeyA" && !a.event.down)');
  assert(await host.evaluate('nativeActions.filter(a=>a.event?.kind === "button").every(a=>Math.abs(a.event.x-.5)<.01 && Math.abs(a.event.y-.5)<.01)'), "Shared-video input coordinates map to screen center");
  await host.until('nativeActions.filter(a=>a.event?.code === "KeyA" && a.event.down).length >= 2 && nativeActions.some(a=>a.event?.kind === "wheel" && a.event.delta === -2)');
  if (process.env.PEERSTREAM_SCREENSHOT) {
    const shot = await joiner.call("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.PEERSTREAM_SCREENSHOT + "-control-active.png", Buffer.from(shot.data, "base64"));
  }
  await joiner.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await joiner.until('document.querySelector("[data-action=control-screen]").getAttribute("aria-pressed") === "false"');
  // Stopping sharing below must revoke the native grant and the peer capability.
  await host.evaluate('window.displayTrack = savedLocal.srcObject.getVideoTracks()[0]');
  await joiner.call("Page.bringToFront");
  await joiner.evaluate('window.screenPresented = false; savedRemote.requestVideoFrameCallback(() => { window.screenPresented = true; })');
  await joiner.until('window.screenPresented');
  await host.call("Page.bringToFront");
  await host.evaluate('document.querySelector("[data-action=share]").click()');
  await host.until('document.querySelector("[data-action=share]")?.textContent.includes("Share screen")');
  assert(await host.evaluate('displayTrack.readyState === "ended" && savedLocal.srcObject.getVideoTracks()[0] === cameraTrack && cameraTrack.enabled'), "Stop sharing releases display track and restores camera");
  await host.until('!nativeGranted');
  await joiner.until('document.querySelector("[data-action=control-screen]").disabled');
  await host.evaluate(`window.realNativeHealthRead = false; window.fetch = async (url, options) => { const response = await originalFetch(url, options); if (url === "/api/v1/health") { await response.clone().json(); realNativeHealthRead = true; } return response; }; document.querySelector("#doctorBtn").click()`);
  await host.until('window.realNativeHealthRead');
  await host.evaluate('document.querySelector("[data-action=back]").click(); window.fetch = originalFetch');
  assert.equal(await host.evaluate('document.querySelector("[data-action=allow-control]").hidden'), !realNative, "Allow control visibility matches native capability after refresh");
  await host.call("Emulation.setFocusEmulationEnabled", { enabled: false });
  await joiner.call("Emulation.setFocusEmulationEnabled", { enabled: false });
  await host.evaluate('document.querySelector("[data-action=camera]").click(); document.querySelector("[data-action=share]").click()');
  await host.until('document.querySelector("[data-action=share]")?.textContent.includes("Stop sharing")');
  // Dispatch the browser-ended event after stopping the actual display capture.
  await host.evaluate('window.displayTrack = savedLocal.srcObject.getVideoTracks()[0]; displayTrack.stop(); displayTrack.dispatchEvent(new Event("ended"))');
  await host.until('document.querySelector("[data-action=share]")?.textContent.includes("Share screen")');
  assert(await host.evaluate('!cameraTrack.enabled && savedLocal.srcObject.getVideoTracks()[0] === cameraTrack'), "Browser stop preserves camera-off preference");
  await host.evaluate('document.querySelector("[data-action=camera]").click()');
  // Typical desktop, phone, landscape and short-window call layouts keep the
  // controls inside the viewport without making the whole document scroll.
  await host.call("Page.bringToFront");
  await host.evaluate('window.fullscreenRemote = document.querySelector("#remoteVideo"); document.querySelector("[data-action=fullscreen]").click()');
  await host.until('document.fullscreenElement?.id === "videoStage"');
  await host.evaluate('document.querySelector("[data-action=mic]").click()');
  assert(await host.evaluate('document.fullscreenElement?.id === "videoStage" && fullscreenRemote === document.querySelector("#remoteVideo")'), "Mute preserves fullscreen and video element");
  await host.evaluate('document.querySelector("[data-action=mic]").click(); document.querySelector("[data-action=fullscreen]").click()');
  await host.until('!document.fullscreenElement');
  for (const [width, height] of [[1366, 768], [390, 844], [844, 390], [640, 480]]) {
    await host.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    assert(await host.evaluate('(() => { const controls = document.querySelector(".call-controls").getBoundingClientRect(); const stage = document.querySelector("#videoStage").getBoundingClientRect(); return controls.bottom <= innerHeight && controls.left >= 0 && controls.right <= innerWidth && stage.height > 40 && document.documentElement.scrollWidth <= innerWidth; })()'), `Call controls overflow ${width}×${height}`);
    assert(await host.evaluate(`(() => {
      const preview = document.querySelector("#localVideo").getBoundingClientRect();
      const toolbar = document.querySelector(".stage-actions").getBoundingClientRect();
      return preview.height > 0 && (preview.bottom <= toolbar.top || preview.top >= toolbar.bottom ||
        preview.right <= toolbar.left || preview.left >= toolbar.right);
    })()`), `Stage toolbar overlaps self-view at ${width}×${height}`);
    if (process.env.PEERSTREAM_SCREENSHOT) {
      const shot = await host.call("Page.captureScreenshot", { format: "png" });
      await writeFile(process.env.PEERSTREAM_SCREENSHOT + `-${width}x${height}.png`, Buffer.from(shot.data, "base64"));
      await host.evaluate('document.querySelector("[data-action=clipboard]").click()');
      assert(await host.evaluate('(() => { const c = document.querySelector(".call-controls").getBoundingClientRect(), panel = document.querySelector(".clipboard-panel").getBoundingClientRect(); return c.top >= 0 && c.bottom < innerHeight && panel.bottom < innerHeight && [...document.querySelectorAll(".clipboard-actions button")].every(b=>{const r=b.getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight && r.bottom<=panel.bottom;}) && document.querySelector("#videoStage").getBoundingClientRect().height > 40 && document.documentElement.scrollWidth <= innerWidth; })()'), `Clipboard controls overflow ${width}×${height}`);
      const clipboardShot = await host.call("Page.captureScreenshot", { format: "png" });
      await writeFile(process.env.PEERSTREAM_SCREENSHOT + `-${width}x${height}-clipboard.png`, Buffer.from(clipboardShot.data, "base64"));
      await host.evaluate('document.querySelector("[data-action=close-clipboard]").click()');
    }
  }
  await host.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await host.call("Page.bringToFront");
  await host.evaluate('window.hostPresented = false; savedRemote.requestVideoFrameCallback(() => { window.hostPresented = true; })');
  await host.until('window.hostPresented');
  await host.evaluate('document.querySelector("[data-action=mic]").click()');
  assert(await host.evaluate('savedRemote === document.querySelector("#remoteVideo") && savedLocal === document.querySelector("#localVideo")'));
  assert(await host.evaluate('document.querySelector("[data-action=mic] img").src.endsWith("/mic-off.svg")'));
  await host.evaluate('document.querySelector("[data-action=mic]").click()');
  await host.evaluate('document.querySelector("[data-action=camera]").click()');
  assert(await host.evaluate('document.querySelector("[data-action=camera] img").src.endsWith("/video-off.svg")'));
  await host.evaluate('document.querySelector("[data-action=camera]").click()');
  if (process.env.PEERSTREAM_SCREENSHOT) {
    const result = await host.call("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.PEERSTREAM_SCREENSHOT, Buffer.from(result.data, "base64"));
  }
  await host.evaluate('document.querySelector("#doctorBtn").click()');
  await host.until('Boolean(document.querySelector("#technicalDetails"))');
  assert(await host.evaluate('savedRemote === document.querySelector("#remoteVideo") && !savedRemote.paused && savedRemote.srcObject.getAudioTracks().length === 1'));
  await host.evaluate('document.querySelector("#technicalDetails").open = true');
  await host.until('Boolean(document.querySelector("#doctorMetrics").textContent.match(/Encoded[0-9.]+ fps/))');
  await pause(1500);
  assert(await host.evaluate('document.querySelector("#technicalDetails").open'));
  await host.evaluate('document.querySelector("#debugDetails").open = true; document.querySelector("#debugDetails summary").focus()');
  await pause(1500);
  assert(await host.evaluate('document.querySelector("#debugDetails").open && document.activeElement === document.querySelector("#debugDetails summary")'));
  // Keep a focused summary above the viewport while refresh replaces its nodes.
  await host.evaluate('document.querySelector("#debugDetails summary").focus({preventScroll:true}); document.querySelector("#app").scrollTop = document.querySelector("#app").scrollHeight; window.doctorScroll = document.querySelector("#app").scrollTop');
  assert(await host.evaluate('doctorScroll > 0'), "Doctor test must actually scroll");
  await pause(2500);
  assert(await host.evaluate('Math.abs(document.querySelector("#app").scrollTop - doctorScroll) <= 2 && document.activeElement === document.querySelector("#debugDetails summary")'), "Doctor refresh preserves scroll and keyboard focus");
  await host.evaluate('document.querySelector("#latencyMetrics").parentElement.open = true; window.exportedCSV = ""; window.originalCreateURL = URL.createObjectURL; URL.createObjectURL = blob => { blob.text().then(text => { window.exportedCSV = text; }); return originalCreateURL(blob); }; document.querySelector("[data-action=export-latency]").click()');
  await host.until('exportedCSV.includes("transportRttMs") && exportedCSV.split("\\r\\n").length > 2');
  assert(await host.evaluate('document.querySelector("#latencyMetrics").textContent.includes("samples retained") && !exportedCSV.includes("candidate:")'), "Latency summary and CSV contain measurements without raw candidates");
  assert(await host.evaluate('Boolean(document.querySelector(".latency-chart svg"))'), "Measured latency displays an RTT trend");
  if (process.env.PEERSTREAM_SCREENSHOT) {
    await host.evaluate('document.querySelector("#technicalDetails").open = false; document.querySelector("#latencyDetails").open = true; document.querySelector("#latencyMetrics").scrollIntoView({block:"start"})');
    await pause(200);
    const shot = await host.call("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.PEERSTREAM_SCREENSHOT + "-latency.png", Buffer.from(shot.data, "base64"));
  }
  const diagnostics = await host.evaluate('document.querySelector("#doctorMetrics").textContent');
  assert.match(diagnostics, /Sender parameters/);
  assert.match(diagnostics, /Capture[0-9.]+ fps/);
  assert.match(diagnostics, /Decoded[0-9.]+ fps/);
  assert.match(diagnostics, /ICE → first rendered video[0-9]+ ms/);
  await host.evaluate('document.querySelector("[data-action=back]").click()');
  assert(await host.evaluate('savedRemote === document.querySelector("#remoteVideo") && !savedRemote.hidden && !savedRemote.paused'));
  // An idle remote poll must return normally after 25 seconds. Observe all
  // DOM mutations to catch even brief false warnings during the timeout boundary.
  await joiner.evaluate('window.falseWarning = false; window.warningObserver = new MutationObserver(() => { if (document.querySelector(".recovery-banner, .call .error")) window.falseWarning = true; }); warningObserver.observe(document.querySelector("#app"), {subtree:true, childList:true});');
  await pause(27000);
  assert.equal(await joiner.evaluate('window.falseWarning'), false, "Idle signaling must not flash interruption banners");
  await joiner.evaluate('warningObserver.disconnect()');
  // Browser offline emulation covers HTTP signaling, while the existing WebRTC
  // media path can remain connected. Keep the session and media alive throughout.
  await joiner.call("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  // The deprecated network emulation command does not consistently emit the
  // browser availability event, so deliver that notification explicitly too.
  await joiner.evaluate('window.dispatchEvent(new Event("offline"))');
  await pause(1500);
  assert(await joiner.evaluate('!document.querySelector(".recovery-banner, .call .error") && savedRemote === document.querySelector("#remoteVideo") && savedLocal.srcObject.getTracks().every(t => t.readyState === "live")'), "Brief signaling loss must preserve healthy media without warnings");
  await joiner.until('document.body.textContent.includes("Call controls are temporarily unreachable.")');
  assert(await joiner.evaluate('!document.querySelector(".recovery-countdown, .call .error") && document.querySelector(".call-status").textContent.includes("Direct LAN")'), "Persistent control loss must not trigger media recovery or duplicate banners");
  await joiner.call("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await joiner.evaluate('window.dispatchEvent(new Event("online"))');
  await joiner.until('document.querySelector(".call-status")?.textContent.includes("Direct LAN") && !document.querySelector(".recovery-banner")');
  // Client hangup releases media and reopens the explicitly started host with
  // a fresh session/code. It remains discoverable and accepts another call.
  await host.evaluate('document.querySelector("[data-action=clipboard]").click(); document.querySelector("#clipboardDraft").value = "private pending draft"');
  await joiner.evaluate('document.querySelector("[data-action=end]").click()');
  await joiner.until('Boolean(document.querySelector("[data-action=start]"))');
  await host.until('document.body.textContent.includes("Waiting for peer")');
  const nextSession = (await (await fetch(urls[0] + "/api/v1/state")).json()).session;
  assert.notEqual(nextSession.sessionId, session.sessionId);
  assert.equal(nextSession.pairingRequired, !process.env.PEERSTREAM_NO_PAIRING);
  if (process.env.PEERSTREAM_NO_PAIRING) assert.equal(nextSession.code, "");
  else assert.match(nextSession.code, /^[0-9]{6}$/);
  assert(await host.evaluate('savedLocal.srcObject === null && savedRemote.srcObject === null && !document.querySelector("#clipboardDialog")'));
  await joiner.evaluate('document.querySelector("[data-action=join]").click()');
  await joiner.evaluate(`document.querySelector("#hostInput").value = ${JSON.stringify(nextSession.address)}; document.querySelector("#codeInput").value = ${JSON.stringify(nextSession.code)}; document.querySelector("#joinForm").requestSubmit()`);
  for (const c of [host, joiner]) await c.until('document.querySelector("#remoteVideo")?.readyState >= 2 && Boolean(document.querySelector(".call-controls"))');
  for (const c of [host, joiner]) {
    await c.evaluate('document.querySelector("[data-action=clipboard]").click()');
    assert(await c.evaluate('document.querySelector("#clipboardDraft").value === "" && document.querySelector("#clipboardReceived").value === "" && document.querySelector("[data-action=copy-clipboard]").disabled'), "New call contains no old clipboard text");
    await c.evaluate('document.querySelector("[data-action=clipboard]").click()');
  }

  await host.evaluate('document.querySelector("[data-action=share]").click()');
  await host.until('document.querySelector("[data-action=share]")?.textContent.includes("Stop sharing")');
  await host.evaluate('window.lastDisplayTrack = document.querySelector("#localVideo").srcObject.getVideoTracks()[0]; document.querySelector("[data-action=end]").click()');
  assert(await host.evaluate('lastDisplayTrack.readyState === "ended"'), "End call releases active display capture");
  await host.until('Boolean(document.querySelector("[data-action=start]"))');
  await joiner.until('Boolean(document.querySelector("[data-action=start]"))');
  assert(await host.evaluate('savedLocal.srcObject === null && savedRemote.srcObject === null'));
  assert.deepEqual(errors, []);
  assert(requests.every(url => urls.some(origin => url.startsWith(origin + "/")) || url === "about:blank"), "Application must only request local assets");
  console.log(JSON.stringify({ syntheticMedia: true, pairingRequired: !process.env.PEERSTREAM_NO_PAIRING, physicalMediaValidation: "Pending", checks: [
    "Two actual browser peers negotiate direct WebRTC with synthetic devices",
    "Hosting asks for a pairing choice with codes enabled by default",
    "Fullscreen enters and exits while mute preserves video elements",
    "Rehosting retains the pairing choice",
    "PeerStream mDNS discovery supplies the host address",
    "Call controls fit desktop, phone, landscape and short viewports",
    "Idle polls and brief control outages do not flash media interruption warnings",
    "Persistent signaling outages use one control-only warning while media remains connected",
    "Client hangup rehosts with the same pairing choice and accepts a second call",
    "Waiting, Join and Doctor controls fit 1460×665 windows",
    "Local embedded Lucide icons and performance module load",
    "Camera/mic toggles preserve video elements and update icons",
    "Doctor preserves the playing audio/video element",
    "Technical view shows browser capture/encoding/decoding and setup timing",
    "Sender parameter caps are supported in Chromium",
    "Details, scroll position and keyboard focus survive live refresh",
    "Real synthetic display capture restores camera and preserves microphone/mute state",
    "Latency history exports timestamped measurements as CSV",
    "Text clipboard transfers bidirectionally over real WebRTC with explicit browser clipboard read/write and clears on new calls",
    "Native control stays disabled before a supported screen share",
    "Simulated Windows driver validates grant, real data-channel pointer/key/wheel events, Escape and share-stop revocation",
    "Clipboard modal keeps actions visible, traps focus, closes with Escape, and preserves draft selection on peer updates",
    "Remote input preserves key repeat and small trackpad deltas",
    "Ending releases media elements on both peers",
    "No application requests to external services and no browser runtime exceptions",
  ] }, null, 2));
} finally {
  sockets.forEach(s => s.close()); processes.forEach(p => p.kill("SIGTERM"));
  await pause(1000);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(error => console.error("Could not remove browser test directory:", error.message));
}
