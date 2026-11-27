// Development-only Chromium smoke check. Uses actual HTTP signaling and no synthetic media.
// Set PEERSTREAM_CHROME to a Chromium/Chrome executable; build dist/peerstream first.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
assert(
  process.env.PEERSTREAM_CHROME,
  "Set PEERSTREAM_CHROME to a Chromium executable",
);
const freePort = () =>
  new Promise((r) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => r(port));
    });
  });
const uiPort = await freePort(),
  chromePort = await freePort();
const dir = await mkdtemp(tmpdir() + "/peerstream-browser-");
const address = "127.0.0.1:" + uiPort,
  url = "http://" + address;
const denyCapture = process.env.PEERSTREAM_TEST_DENIED_CAPTURE === "1";
const app = spawn(
  resolve(process.env.PEERSTREAM_BINARY || "dist/peerstream"),
  ["-no-browser", "-listen", address],
  { env: { ...process.env, XDG_CONFIG_HOME: dir, APPDATA: dir }, stdio: "ignore" },
);
const chrome = spawn(
  process.env.PEERSTREAM_CHROME,
  [
    "--headless",
    "--no-sandbox",
    "--remote-debugging-port=" + chromePort,
    "--user-data-dir=" + dir + "/chrome",
    "about:blank",
  ],
  { stdio: "ignore" },
);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
try {
  let tabs;
  for (let i = 0; i < 80; i++) {
    try {
      tabs = await (
        await fetch("http://127.0.0.1:" + chromePort + "/json")
      ).json();
      await fetch(url + "/api/v1/health");
      if (tabs.some(x => x.type === "page")) break;
      await pause(100);
    } catch {
      await pause(100);
    }
  }
  assert(tabs);
  ws = new WebSocket(tabs.find((x) => x.type === "page").webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let id = 0;
  const pending = new Map(),
    errors = [];
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(m.error) : p.resolve(m.result);
    }
    if (m.method === "Runtime.exceptionThrown")
      errors.push(m.params.exceptionDetails.text);
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const until = async (expression) => {
    for (let i = 0; i < 80; i++) {
      if (await evaluate(expression)) return;
      await pause(100);
    }
    throw Error("Timed out: " + expression);
  };
  await call("Runtime.enable");
  await call("Page.navigate", { url });
  await until('Boolean(document.querySelector("[data-action=start]"))');
  await until(
    'Boolean(document.querySelector(".brand-banner")?.complete && document.querySelector(".brand-banner")?.naturalWidth === 2172)',
  );
  assert.equal((await fetch(url + "/branding/peerstream.ico")).status, 200);
  if (process.env.PEERSTREAM_SCREENSHOT) {
    const screenshot = await call("Page.captureScreenshot", { format: "png" });
    await writeFile(
      process.env.PEERSTREAM_SCREENSHOT,
      Buffer.from(screenshot.data, "base64"),
    );
  }
  assert.equal(await evaluate('document.querySelector("#appVersion").textContent'), "v" + (await (await fetch(url + "/api/v1/state")).json()).version);
  await evaluate('document.querySelector("#settingsBtn").click()');
  assert.equal(await evaluate('document.querySelector("select[name=quality]").options.length'), 4);
  await evaluate('document.querySelector("select[name=quality]").value = "low"; document.querySelector("#settingsForm").requestSubmit()');
  await until('Boolean(document.querySelector("[data-action=start]"))');
  await evaluate('document.querySelector("#settingsBtn").click()');
  assert.equal(await evaluate('document.querySelector("select[name=quality]").value'), "low");
  await evaluate('document.querySelector("[data-action=back]").click()');
  const initialPermission = await evaluate(
    '(async()=> (await navigator.permissions.query({name:"camera"})).state)()',
  );
  assert.equal(initialPermission, "prompt");
  await evaluate('document.querySelector("#doctorBtn").click()');
  await until('Boolean(document.querySelector("#doctorMetrics"))');
  await pause(300);
  assert(
    await evaluate(
      'document.querySelector("#doctorMetrics").textContent.includes("Unavailable")',
    ),
  );
  const timing = await evaluate(
    'document.querySelector("#doctorMetrics").textContent.match(/Frontend rendered([0-9]+) ms/)?.[1]',
  );
  if (denyCapture) {
    for (const name of ["camera", "microphone"]) {
      await call("Browser.setPermission", { permission: { name }, setting: "denied", origin: url });
    }
  }
  await evaluate('document.querySelector("[data-action=test-media]").click()');
  const expectedError = denyCapture ? "NotAllowedError" : "NotFoundError";
  await until(
    `document.body.textContent.includes("Capture failed (${expectedError})") && !document.querySelector("[data-action=test-media]").disabled`,
  );
  assert(
    await evaluate(
      `document.querySelector("#doctorMetrics").textContent.includes("${denyCapture ? "site controls" : "RDP"}")`,
    ),
  );
  await evaluate('document.querySelector("[data-action=back]").click()');
  await evaluate('document.querySelector("[data-action=start]").click()');
  await evaluate('document.querySelector("#hostForm").requestSubmit()');
  await until('document.body.textContent.includes("Waiting for peer")');
  const s = await (await fetch(url + "/api/v1/state")).json();
  assert(s.session.code.length === 6);
  const paired = await fetch("http://" + s.session.address + "/lan/v1/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Browser validation", code: s.session.code }),
  });
  assert.equal(paired.status, 200);
  await until(
    'document.body.textContent.includes("Camera or microphone access failed")',
  );
  await evaluate('document.querySelector("#doctorBtn").click()');
  await until(
    'document.body.textContent.includes("First observed failure: Media access")',
  );
  await evaluate('document.querySelector("[data-action=back]").click()');
  await evaluate('document.querySelector("[data-action=end]").click()');
  await until('Boolean(document.querySelector("[data-action=start]"))');
  await call("Page.reload");
  await until('Boolean(document.querySelector("[data-action=start]"))');
  assert.equal((await (await fetch(url + "/api/v1/state")).json()).session, null);
  assert.equal(
    await evaluate(
      '(async()=> (await navigator.permissions.query({name:"camera"})).state)()',
    ),
    denyCapture ? "denied" : "prompt",
  );
  assert.deepEqual(errors, []);
  const result = {
    platform: `${process.platform} ${process.arch} headless Chromium`,
    syntheticMedia: false,
    captureError: expectedError,
    startupCameraPermission: initialPermission,
    frontendRenderedMs: timing ? Number(timing) : null,
    checks: [
      "Embedded native modules load",
      "Application version appears in the footer",
      "Four quality choices are available and saved selection is restored",
      "Original banner loads and executable icon is served",
      "Startup does not request media",
      "Idle diagnostics report unavailable metrics",
      denyCapture ? "Separate media tests display permission denial and site-permission advice" : "Separate media tests display actual missing-device errors and RDP advice",
      "Real HTTP pairing starts capture",
      denyCapture ? "Denied capture permissions produce media failure" : "Missing physical devices produce media failure",
      "Doctor identifies media access failure",
      "End session returns home",
      "Remembered host stays idle after reload",
    ],
    physicalMediaValidation: "Pending",
  };
  await writeFile(
    resolve(process.env.PEERSTREAM_BROWSER_REPORT || "docs/browser-measurements.json"),
    JSON.stringify(result, null, 2) + "\n",
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  ws?.close();
  chrome.kill("SIGTERM");
  app.kill("SIGTERM");
  await pause(300);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
