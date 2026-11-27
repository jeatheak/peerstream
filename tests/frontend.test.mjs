import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeStats,
  connectionQuality,
  diagnosticReport,
  stages,
} from "../web/diagnostics.mjs";
import { RecoveryController } from "../web/recovery.mjs";

function timers() {
  let id = 0;
  const pending = new Map();
  return {
    setTimer: (fn) => {
      pending.set(++id, fn);
      return id;
    },
    clearTimer: (id) => pending.delete(id),
    fire() {
      const [id, fn] = pending.entries().next().value;
      pending.delete(id);
      fn();
    },
    get size() {
      return pending.size;
    },
  };
}

test("one automatic restart per interruption; deadline produces a stable state", async () => {
  const clock = timers(),
    states = [];
  let restarts = 0;
  const recovery = new RecoveryController({
    ...clock,
    restart: async () => {
      restarts++;
    },
    onState: (s) => states.push(s),
  });
  recovery.disconnected();
  recovery.disconnected();
  assert.equal(clock.size, 1);
  clock.fire();
  await Promise.resolve();
  assert.equal(restarts, 1);
  assert.equal(states.at(-1), "reconnecting");
  recovery.failed();
  assert.equal(restarts, 1);
  clock.fire();
  assert.equal(states.at(-1), "interrupted");
  recovery.failed();
  assert.equal(restarts, 1);
  await recovery.attempt(true);
  assert.equal(restarts, 2);
  recovery.connected();
  assert.equal(clock.size, 0);
  recovery.disconnected();
  clock.fire();
  assert.equal(restarts, 3);
  recovery.dispose();
});

test("disposed and superseded recovery cannot change a newer session", async () => {
  const clock = timers(),
    states = [];
  let reject;
  const recovery = new RecoveryController({
    ...clock,
    restart: () =>
      new Promise((_, r) => {
        reject = r;
      }),
    onState: (s) => states.push(s),
  });
  const attempt = recovery.attempt();
  recovery.dispose();
  reject(Error("old failure"));
  await attempt;
  assert.deepEqual(states, ["reconnecting"]);
  assert.equal(clock.size, 0);
});

test("absent browser fields remain unavailable and cannot imply excellent quality", () => {
  const { stats } = analyzeStats(new Map());
  assert.equal(stats.rttMs, null);
  assert.equal(stats.loss, null);
  assert.equal(stats.quality, "Unavailable");
  assert.equal(connectionQuality(null, 0), "Unavailable");
  assert.equal(connectionQuality(4, 0), "Excellent");
});

test("selected transport, audio/video codecs and interval packet loss use observed values", () => {
  const reports = new Map([
    ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
    [
      "pair",
      {
        type: "candidate-pair",
        state: "succeeded",
        currentRoundTripTime: 0.004,
        localCandidateId: "local",
        remoteCandidateId: "remote",
      },
    ],
    ["local", { candidateType: "host", protocol: "udp" }],
    ["remote", { candidateType: "host" }],
    ["videoCodec", { mimeType: "video/VP8", clockRate: 90000 }],
    ["audioCodec", { mimeType: "audio/opus", clockRate: 48000 }],
    [
      "video",
      {
        id: "video",
        timestamp: 1000,
        type: "inbound-rtp",
        kind: "video",
        codecId: "videoCodec",
        packetsReceived: 100,
        packetsLost: 0,
        frameWidth: 1280,
        frameHeight: 720,
        framesDecoded: 50,
        framesPerSecond: 30,
        jitter: 0.001,
      },
    ],
    [
      "audio",
      {
        id: "audio",
        type: "inbound-rtp",
        kind: "audio",
        codecId: "audioCodec",
        packetsReceived: 80,
        packetsLost: 0,
        jitter: 0.002,
      },
    ],
    [
      "out",
      {
        id: "out",
        type: "outbound-rtp",
        kind: "audio",
        codecId: "audioCodec",
        packetsSent: 78,
      },
    ],
  ]);
  let result = analyzeStats(reports);
  assert.equal(result.stats.path, "Direct LAN");
  assert.equal(result.stats.rttMs, 4);
  assert.equal(result.stats.video.inbound.codec, "video/VP8");
  assert.equal(result.stats.audio.inbound.sampleRate, 48000);
  assert.equal(result.stats.audio.outbound.packets, 78);
  assert.equal(result.stats.quality, "Unavailable");
  reports.get("video").timestamp = 2000;
  reports.get("video").packetsLost = 2;
  reports.get("video").packetsReceived = 108;
  result = analyzeStats(reports, result.previous);
  assert.equal(result.stats.video.inbound.loss, 20);
  assert.equal(result.stats.quality, "Poor");
});

test("diagnostics identify the earliest observed failure and exclude secrets", () => {
  const observed = {
    localOK: true,
    configValid: true,
    browserSupported: true,
    peerReachable: false,
    pairing: "failed",
    sdp: "failed",
    ice: "failed",
    token: "DO-NOT-EXPORT",
    code: "123456",
    sdpDump: "SECRET-SDP",
  };
  assert.equal(stages(observed).firstFailure.name, "Peer signaling");
  const report = diagnosticReport({
    version: "0.1.0",
    os: "Linux",
    browser: "Chromium",
    role: "client",
    peer: "192.168.1.2",
    observed,
    devices: { camera: "Not tested", microphone: "Not tested" },
    stats: { secret: "DO-NOT-EXPORT" },
  });
  for (const secret of ["DO-NOT-EXPORT", "123456", "SECRET-SDP"])
    assert.equal(report.includes(secret), false);
  assert.ok(report.includes("Unavailable"));
});

test("media tests isolate missing hardware and always release acquired tracks", async () => {
  const { testCaptureDevices } = await import("../web/media.mjs");
  const requests = [];
  let stopped = false;
  const results = await testCaptureDevices(async (constraints) => {
    requests.push(constraints);
    if (constraints.video) throw { name: "NotFoundError" };
    const track = {
      readyState: "live",
      stop() {
        stopped = true;
      },
    };
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  });
  assert.equal(requests.length, 2);
  assert.equal(results.camera.available, false);
  assert.equal(results.camera.code, "NotFoundError");
  assert.match(results.camera.message, /RDP/);
  assert.equal(results.microphone.available, true);
  assert.equal(stopped, true);
});

test("cancelled media test releases its tracks and never requests the next device", async () => {
  const { testCaptureDevices, mediaPermissions, captureFailure } = await import(
    "../web/media.mjs"
  );
  let current = true,
    stopped = false,
    requests = 0;
  const result = await testCaptureDevices(
    async () => {
      requests++;
      current = false;
      const track = {
        readyState: "live",
        stop() {
          stopped = true;
        },
      };
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    },
    () => current,
  );
  assert.equal(result, null);
  assert.equal(requests, 1);
  assert.equal(stopped, true);
  assert.deepEqual(await mediaPermissions(undefined), {
    camera: "Unavailable",
    microphone: "Unavailable",
  });
  assert.match(
    captureFailure({ name: "NotAllowedError" }).message,
    /site controls/,
  );
  assert.match(
    captureFailure({ name: "OverconstrainedError" }).message,
    /Automatic/,
  );
});

import { QualityController, applyCameraTier, CAMERA_TIERS, mediaHealth } from "../web/performance.mjs";

test("pipeline rates use report time, preserve unavailable values and survive resets", () => {
  const report = {
    id: "in", type: "inbound-rtp", kind: "video", timestamp: 1000,
    packetsReceived: 100, packetsLost: 0, bytesReceived: 10000,
    framesReceived: 30, framesDecoded: 28, framesDropped: 2,
    freezeCount: 0, totalFreezesDuration: 0, keyFramesDecoded: 1, totalDecodeTime: 0.14,
  };
  const reports = new Map([["in", report]]);
  let r = analyzeStats(reports);
  assert.equal(r.stats.video.inbound.receivedFps, null);
  assert.equal(r.stats.video.inbound.bitrate, null);
  Object.assign(report, { timestamp: 3000, packetsReceived: 300, packetsLost: 2, bytesReceived: 30000,
    framesReceived: 90, framesDecoded: 86, framesDropped: 4, freezeCount: 1,
    totalFreezesDuration: 0.7, keyFramesDecoded: 2, totalDecodeTime: 0.43 });
  r = analyzeStats(reports, r.previous);
  const v = r.stats.video.inbound;
  assert.equal(v.receivedFps, 30);
  assert.equal(v.decodedFps, 29);
  assert.equal(v.framesDropped, 2);
  assert.equal(v.dropRate, 1);
  assert.equal(v.freezeEvents, 1);
  assert.equal(v.freezeDurationMs, 700);
  assert.equal(v.bitrate, 80000);
  assert.equal(v.decodeMs, 5);
  assert.equal(v.lostPackets, 2);
  assert.equal(v.keyframes, 1);
  assert.equal(v.renderedFps, undefined);
  Object.assign(report, { timestamp: 4000, framesReceived: 0, framesDecoded: 0, packetsLost: -1, bytesReceived: 0 });
  r = analyzeStats(reports, r.previous);
  assert.equal(r.stats.video.inbound.receivedFps, null);
  assert.equal(r.stats.video.inbound.loss, null);
  assert.equal(r.stats.video.inbound.bitrate, null);
  report.timestamp = 4000;
  assert.equal(analyzeStats(reports, r.previous).stats.video.inbound.decodedFps, null);
});

test("capture, encoded, sent and remote RTCP measurements remain distinct", () => {
  const reports = new Map([
    ["source", { type: "media-source", kind: "video", framesPerSecond: 30, width: 1280, height: 720 }],
    ["out", { id: "out", type: "outbound-rtp", kind: "video", mediaSourceId: "source", remoteId: "remote", timestamp: 1000,
      framesEncoded: 100, framesSent: 80, qualityLimitationReason: "cpu", targetBitrate: 1500000 }],
    ["remote", { type: "remote-inbound-rtp", kind: "video", fractionLost: 0.05, roundTripTime: 0.004 }],
  ]);
  const first = analyzeStats(reports);
  Object.assign(reports.get("out"), { timestamp: 3000, framesEncoded: 150, framesSent: 120 });
  const { stats } = analyzeStats(reports, first.previous);
  assert.equal(stats.video.outbound.captureFps, 30);
  assert.equal(stats.video.outbound.encodedFps, 25);
  assert.equal(stats.video.outbound.sentFps, 20);
  assert.equal(stats.video.outbound.loss, 5);
  assert.equal(stats.video.outbound.remoteRttMs, 4);
  assert.deepEqual(mediaHealth(stats), ["cpu_limited", "lossy"]);
});

const healthyStats = () => ({ rttMs: 4, loss: 0, video: { outbound: { limitation: "none", encodedFps: 30 }, inbound: {} }, audio: {} });

test("tier changes use sustained evidence, slow upgrades, fast downgrades and cooldowns", async () => {
  let now = 0;
  const applied = [];
  const q = new QualityController({ now: () => now, isCurrent: () => true, apply: async tier => { applied.push(tier.name); return "Sender parameters"; } });
  await q.sample(healthyStats());
  assert.equal(q.tier, 2);
  for (now = 4000; now <= 20000; now += 4000) await q.sample(healthyStats());
  assert.equal(q.tier, 2);
  now = 24000; await q.sample(healthyStats());
  assert.equal(q.tier, 3);
  const bad = healthyStats(); bad.video.outbound.limitation = "bandwidth";
  now = 25000; await q.sample(bad);
  now = 29000; await q.sample(bad);
  assert.equal(q.tier, 3); // Cooldown still holds.
  now = 32000; await q.sample(bad);
  assert.equal(q.tier, 2);
  now = 36000; await q.sample(bad);
  now = 40000; await q.sample(bad);
  assert.equal(q.tier, 1);
  now = 44000; await q.sample(bad);
  now = 48000; await q.sample(bad);
  assert.equal(q.tier, 0);
  now = 56000; await q.sample(bad);
  assert.equal(q.tier, 0);
  assert.deepEqual(applied, ["720p30", "1080p30", "720p30", "720p24", "540p24"]);
});

test("missing stats, pauses, receiver stalls and freezes cannot promote quality", async () => {
  let now = 0;
  const q = new QualityController({ now: () => now, isCurrent: () => true, apply: async () => "Sender parameters" });
  await q.sample(healthyStats());
  now = 4000; await q.sample(healthyStats());
  now = 30000; await q.sample({ video: {}, audio: {} });
  assert.equal(q.tier, 2);
  now = 34000; await q.sample(healthyStats());
  now = 60000; await q.sample(healthyStats(), false);
  now = 64000; await q.sample(healthyStats());
  assert.equal(q.tier, 2);
  const frozen = healthyStats(); frozen.video.inbound.freezeEvents = 1;
  now = 90000; await q.sample(frozen);
  assert.equal(q.tier, 2);
  const stalled = healthyStats(); Object.assign(stalled.video.inbound, { receivedFps: 30, decodeGapSeconds: 4 });
  assert.deepEqual(mediaHealth(stalled), ["receiver_stalled"]);
  now = 120000; await q.sample(stalled);
  assert.equal(q.tier, 2);
});

test("pending adaptation and capture cannot mutate a superseding session", async () => {
  let current = true, release;
  const q = new QualityController({ isCurrent: () => current, apply: () => new Promise(r => { release = r; }) });
  const work = q.sample(healthyStats());
  current = false; release("Sender parameters"); await work;
  assert.equal(q.initialized, false);
  let constraints = 0, parameters = 0;
  current = true;
  const track = { readyState: "live", getSettings: () => ({ height: 720 }), applyConstraints: async () => { constraints++; current = false; } };
  const sender = { getParameters: () => ({ encodings: [{}] }), setParameters: async () => { parameters++; } };
  await applyCameraTier(sender, track, CAMERA_TIERS[3], () => current);
  assert.equal(constraints, 1);
  assert.equal(parameters, 0);
});

test("sender tiers preserve tracks, apply stable caps and fall back when unsupported", async () => {
  let settings = { width: 1920, height: 1080, frameRate: 30 }, applied, captures = 0;
  const track = { readyState: "live", getSettings: () => settings,
    applyConstraints: async c => { captures++; settings = { width: c.width.ideal, height: c.height.ideal, frameRate: c.frameRate.ideal }; } };
  const sender = { getParameters: () => applied || { encodings: [{}] }, setParameters: async p => { applied = p; } };
  assert.equal(await applyCameraTier(sender, track, CAMERA_TIERS[0], () => true), "Sender parameters");
  assert.equal(captures, 0);
  assert.equal(applied.encodings[0].scaleResolutionDownBy, 2);
  assert.equal(applied.encodings[0].maxFramerate, 24);
  assert.equal(applied.encodings[0].maxBitrate, 900000);
  await applyCameraTier(sender, track, CAMERA_TIERS[0], () => true, true);
  assert.equal(captures, 1); // CPU limitation lowers capture cost too.
  sender.setParameters = async () => { throw Error("Unsupported"); };
  assert.equal(await applyCameraTier(sender, track, CAMERA_TIERS[1], () => true), "Capture constraints");
  assert.equal(settings.height, 720);
});

test("recovery deadline invalidates unfinished restart work", async () => {
  const clock = timers(); let valid, release;
  const recovery = new RecoveryController({ ...clock, onState: () => {}, restart: v => { valid = v; return new Promise(r => { release = r; }); } });
  const work = recovery.attempt();
  assert.equal(valid(), true);
  clock.fire();
  assert.equal(valid(), false);
  release(); await work;
  assert.equal(clock.size, 0);
});

test("new diagnostics report only allowlisted performance and timing measurements", () => {
  const stats = healthyStats();
  Object.assign(stats.video.inbound, { decodedFps: 28, freezeEvents: 2, freezeDurationMs: 300, sdp: "SECRET", candidates: ["SECRET"] });
  const report = diagnosticReport({ version: "test", os: "test", browser: "test", role: "host", observed: {}, stats, devices: {}, timings: { iceToAudioMs: 100, secret: "SECRET" } });
  assert.match(report, /Decoded: 28 fps/);
  assert.match(report, /Freeze events \(interval\): 2/);
  assert.match(report, /iceToAudioMs: 100 ms/);
  assert.equal(report.includes("SECRET"), false);
});

test("video buffering delay is a receiver symptom, and optional audio priority never changes audio quality", async () => {
  const { prioritizeAudio } = await import("../web/performance.mjs");
  const reports = new Map([["in", { id: "in", type: "inbound-rtp", kind: "video", timestamp: 1000,
    framesDecoded: 10, jitterBufferDelay: 1, jitterBufferEmittedCount: 10, totalProcessingDelay: 2 }]]);
  const first = analyzeStats(reports);
  Object.assign(reports.get("in"), { timestamp: 2000, framesDecoded: 20, jitterBufferDelay: 3, jitterBufferEmittedCount: 20, totalProcessingDelay: 4 });
  const { stats } = analyzeStats(reports, first.previous);
  assert.equal(stats.video.inbound.jitterBufferMs, 200);
  assert.equal(stats.video.inbound.processingMs, 200);
  assert.deepEqual(mediaHealth(stats), ["receiver_delayed"]);
  const audio = { encodings: [{ priority: "low", maxBitrate: 64000 }], codecs: [{ mimeType: "audio/opus" }] };
  let applied;
  await prioritizeAudio({ getSenders: () => [{ track: { kind: "audio" }, getParameters: () => audio, setParameters: async p => { applied = p; } }] }, () => true);
  assert.equal(applied.encodings[0].priority, "high");
  assert.equal(applied.encodings[0].maxBitrate, 64000);
  assert.deepEqual(applied.codecs, [{ mimeType: "audio/opus" }]);
});

test("disconnected and failed calls wait 30 seconds, recover early and allow manual retry", async () => {
  let now = 1000, timerId = 0, restarts = 0;
  const timers = new Map(), states = [];
  const recovery = new RecoveryController({ now: () => now,
    setTimer: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimer: id => timers.delete(id), onState: s => states.push(s), restart: async () => { restarts++; },
  });
  recovery.failed();
  assert.equal(states.at(-1), "waiting_reconnect");
  assert.equal(recovery.remainingSeconds(), 30);
  assert.equal([...timers.values()][0].delay, 30000);
  now += 5000; recovery.disconnected();
  assert.equal(timers.size, 1);
  assert.equal(recovery.remainingSeconds(), 25);
  assert.equal(restarts, 0);
  recovery.connected();
  assert.equal(timers.size, 0);
  assert.equal(states.at(-1), "connected");
  recovery.disconnected();
  await recovery.attempt(true);
  assert.equal(restarts, 1);
  assert.equal(recovery.waiting, false);
  assert.equal([...timers.values()][0].delay, 12000);
  recovery.dispose();
  assert.equal(timers.size, 0);
});

test("manual quality presets apply their caps without automatic promotion or downgrade", async () => {
  const { cameraTierForQuality, CAMERA_TIERS, QualityController } = await import("../web/performance.mjs");
  for (const [quality, expected] of [["low", 0], ["medium", 2], ["high", 3]]) {
    let now = 0;
    const applied = [];
    const controller = new QualityController({ quality, isCurrent: () => true, now: () => now, apply: async tier => { applied.push(tier); return "Sender parameters"; } });
    assert.equal(cameraTierForQuality(quality), CAMERA_TIERS[expected]);
    for (let i = 0; i < 20; i++) {
      await controller.sample({ rttMs: 500, loss: 10, video: { outbound: { limitation: "bandwidth", encodedFps: 20 } } });
      now += 4000;
    }
    for (let i = 0; i < 20; i++) {
      await controller.sample({ rttMs: 5, loss: 0, video: { outbound: { limitation: "none", encodedFps: 30 } } });
      now += 4000;
    }
    assert.equal(controller.tier, expected);
    assert.deepEqual(applied, [CAMERA_TIERS[expected]]);
  }
});

import { ScreenShare } from "../web/sharing.mjs";
import { LatencyLog } from "../web/latency.mjs";

function sharingFixture(capture, replace = async () => {}) {
  const camera = { kind: "video" }, tracks = [];
  const screen = { kind: "video", readyState: "live", stop() { this.readyState = "ended"; this.stopped = true; } };
  const stream = { getTracks: () => [screen], getVideoTracks: () => [screen] };
  let current = true;
  const errors = [];
  const share = new ScreenShare({ camera, capture: capture || (async () => stream),
    sender: { replaceTrack: async track => { tracks.push(track); await replace(track); } },
    isCurrent: () => current, onChange() {}, onError: error => errors.push(error) });
  return { share, camera, screen, stream, tracks, errors, cancel() { current = false; share.dispose(); } };
}

test("screen sharing reuses video sender and browser stop restores camera", async () => {
  const f = sharingFixture();
  await f.share.start();
  assert.equal(f.share.active, true);
  assert.equal(f.tracks[0], f.screen);
  f.screen.onended();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.tracks[1], f.camera);
  assert.equal(f.share.active, false);
  assert.equal(f.screen.stopped, true);
});

test("cancelled screen picker leaves the camera and reports no error", async () => {
  const f = sharingFixture(async () => { throw Object.assign(Error("cancelled"), { name: "NotAllowedError" }); });
  await f.share.start();
  assert.equal(f.share.busy, false);
  assert.equal(f.share.active, false);
  assert.deepEqual(f.tracks, []);
  assert.deepEqual(f.errors, []);
});

test("ending a call while screen picker is pending releases late capture", async () => {
  let resolve;
  const f = sharingFixture(() => new Promise(r => { resolve = r; }));
  const start = f.share.start();
  f.cancel(); resolve(f.stream); await start;
  assert.equal(f.screen.stopped, true);
  assert.deepEqual(f.tracks, []);
});

test("failed replacement releases screen; failed restore allows retry", async () => {
  let fail = true;
  const f = sharingFixture(undefined, async () => { if (fail) throw Error("replace failed"); });
  await f.share.start();
  assert.equal(f.screen.stopped, true);
  assert.equal(f.share.active, false);
  assert.equal(f.errors.length, 1);
  f.screen.readyState = "live"; fail = false;
  await f.share.start();
  fail = true; await f.share.stop();
  assert.equal(f.share.active, true);
  assert.equal(f.share.busy, false);
  fail = false; await f.share.stop();
  assert.equal(f.share.active, false);
});

test("late replace completion after call end releases display track", async () => {
  let resolve;
  const f = sharingFixture(undefined, () => new Promise(r => { resolve = r; }));
  const start = f.share.start();
  await Promise.resolve();
  f.cancel(); resolve(); await start;
  assert.equal(f.screen.stopped, true);
  assert.equal(f.share.active, false);
});

test("latency log is bounded, computes measured RTT summary and resets per call", () => {
  const log = new LatencyLog(3);
  for (const [i, rttMs] of [1, null, 4, 10].entries()) log.record({ rttMs }, {}, "connected", false, 1000 + i * 1000);
  assert.deepEqual(log.summary(), { count: 3, measured: 2, dropped: 1, latest: 10, average: 7, p95: 10, max: 10 });
  assert.equal(log.samples[0].elapsedMs, 1000);
  log.reset();
  assert.equal(log.summary().count, 0);
  assert.equal(log.summary().average, null);
});

test("latency CSV exports only allowlisted data and leaves missing/invalid values empty", () => {
  const log = new LatencyLog();
  log.record({ rttMs: NaN, sdp: "SECRET", video: { inbound: { jitterMs: 2, decodeMs: -1 } } },
    { dataRtt: 0, signalingRtt: Infinity, token: "SECRET" }, "SECRET", true, 1000);
  const csv = log.csv(), lines = csv.trim().split("\r\n");
  assert.equal(csv.includes("SECRET"), false);
  assert.equal(lines.length, 2);
  const values = Object.fromEntries(lines[0].split(",").map((key, i) => [key, lines[1].split(",")[i]]));
  assert.equal(values.transportRttMs, "");
  assert.equal(values.videoDecodeMs, "");
  assert.equal(values.signalingRttMs, "");
  assert.equal(values.dataChannelRttMs, "0");
  assert.equal(values.videoJitterMs, "2");
  assert.equal(values.videoSource, "screen");
});

test("RTT trend uses observed elapsed times and preserves unavailable gaps", () => {
  const log = new LatencyLog();
  assert.equal(log.trend().max, null);
  log.record({ rttMs: 5 }, {}, "connected", false, 1000);
  assert.equal(log.trend().points[0].x, 50);
  log.record({}, {}, "connected", false, 2000);
  log.record({ rttMs: 10 }, {}, "connected", false, 5000);
  const trend = log.trend();
  assert.equal(trend.durationMs, 4000);
  assert.equal(trend.max, 10);
  assert.equal(trend.points[1], null);
  assert.deepEqual(trend.points[0], { x: 0, y: 50 });
  assert.deepEqual(trend.points[2], { x: 100, y: 0 });
});

// Reliable session-scoped peer tools: fake drivers/channels only in tests.
const { PeerTools, videoPoint, validInput, CLIPBOARD_LIMIT } = await import("../web/tools.mjs");
function toolsFixture(options = {}) {
  const messages = [], actions = [], errors = [];
  const channel = { readyState: "open", bufferedAmount: 0, send(data) { messages.push(JSON.parse(data)); }, close() { this.readyState = "closed"; } };
  const tools = new PeerTools({ channel, current: () => true, eligible: () => true,
    local: async (action, token, event) => { actions.push({ action, token, event }); return { token: "a".repeat(64) }; },
    changed() {}, error(message) { errors.push(message); }, ...options });
  tools.receive(JSON.stringify({ v: 1, kind: "hello" }));
  messages.length = 0;
  return { tools, channel, messages, actions, errors };
}
test("clipboard is bounded text-only data; malformed and flooded messages are ignored", () => {
  const { tools, messages } = toolsFixture();
  tools.sendClipboard("<script>private text</script>\n😀");
  assert.equal(messages[0].text, "<script>private text</script>\n😀");
  assert.throws(() => tools.sendClipboard("x".repeat(CLIPBOARD_LIMIT + 1)));
  for (const data of ["{", "null", JSON.stringify({ v: 2, kind: "clipboard", text: "bad" }), JSON.stringify({ v: 1, kind: "clipboard", text: "x".repeat(CLIPBOARD_LIMIT + 1) })]) tools.receive(data);
  assert.equal(tools.hasReceived, false);
  tools.receive(JSON.stringify({ v: 1, kind: "clipboard", text: "" }));
  assert.equal(tools.hasReceived, true);
  tools.receive(JSON.stringify({ v: 1, kind: "clipboard", text: "flood" }));
  assert.equal(tools.received, "");
  tools.dispose(); assert.equal(tools.hasReceived, false);
  assert.throws(() => tools.sendClipboard("after end"));
});
test("pointer mapping excludes letterboxing and handles scaled wide or tall screens", () => {
  const rect = { left: 20, top: 30, width: 400, height: 400 };
  assert.deepEqual(videoPoint(220,230,rect,1920,1080), { x:.5,y:.5 });
  assert.equal(videoPoint(220,40,rect,1920,1080), null);
  assert.equal(videoPoint(30,230,rect,1080,1920), null);
  assert.equal(videoPoint(20,30,rect,0,0), null);
  assert.equal(validInput({kind:"key",code:"MetaLeft",down:true}),false);
  assert.equal(validInput({kind:"key",code:"ControlLeft",down:true}),true);
  assert.equal(validInput({kind:"move",x:NaN,y:.5}),false);
});
test("native control needs current consent; revocation drops queued events and stale tokens", async () => {
  const { tools, actions } = toolsFixture();
  const input = (token, event) => tools.receive(JSON.stringify({ v:1,kind:"input",token,event }));
  input("a".repeat(64),{kind:"move",x:.5,y:.5});
  assert.equal(actions.length,0);
  await tools.grant();
  input("b".repeat(64),{kind:"key",code:"KeyA",down:true});
  input(tools.token,{kind:"key",code:"KeyA",down:true});
  await new Promise(r => setImmediate(r));
  assert.equal(actions.filter(a=>a.action==="input").length,1);
  tools.revoke();
  input("a".repeat(64),{kind:"key",code:"KeyA",down:true});
  assert.equal(actions.filter(a=>a.action==="input").length,1);
  assert.equal(actions.at(-1).action,"revoke");
  tools.dispose();
});
test("late permission response after sharing ends is revoked without notifying peer", async () => {
  let finish; const actions=[];
  const { tools, messages } = toolsFixture({ local: (action, token) => { actions.push({action,token}); return action === "grant" ? new Promise(r=>{finish=r;}) : Promise.resolve({}); } });
  const pending = tools.grant(); tools.revoke(); finish({token:"a".repeat(64)}); await pending;
  assert.equal(tools.token, ""); assert.equal(messages.length,0);
  assert.equal(actions.at(-1).action,"revoke"); tools.dispose();
});
test("control release, channel loss and backpressure cannot leave active input permission", async () => {
  const { tools, channel, messages, actions } = toolsFixture();
  tools.receive(JSON.stringify({v:1,kind:"grant",token:"b".repeat(64)}));
  tools.toggleControl(); assert.equal(tools.controlling,true);
  tools.release(); assert.equal(messages.at(-1).event.kind,"release");
  channel.bufferedAmount=100001;
  assert.equal(tools.input({kind:"key",code:"KeyA",down:true}),false);
  assert.equal(tools.controlling,false);
  channel.bufferedAmount=0;
  await tools.grant(); channel.onclose();
  assert.equal(tools.token, ""); assert.equal(tools.remoteToken, "");
  assert.equal(actions.at(-1).action,"revoke"); tools.dispose();
});
test("older peers without a tools handshake cannot receive a false successful send", () => {
 const { tools } = toolsFixture(); tools.peerSupported = false;
 assert.equal(tools.ready,false);
 assert.throws(()=>tools.sendClipboard("unsupported"));
 tools.receive(JSON.stringify({v:1,kind:"clipboard",text:"no handshake"}));
 assert.equal(tools.hasReceived,false);
 tools.dispose();
});
test("loss of capture eligibility during queued input revokes without retrying stale input", async () => {
 let eligible=true, finish;
 const { tools, actions }=toolsFixture({eligible:()=>eligible,local:(action)=>action==="input" ? new Promise(r=>{finish=r;}) : Promise.resolve({token:"a".repeat(64)})});
 await tools.grant();
 for(const code of ["KeyA","KeyB"]) tools.receive(JSON.stringify({v:1,kind:"input",token:tools.token,event:{kind:"key",code,down:true}}));
 eligible=false; finish({}); await new Promise(r=>setImmediate(r));
 assert.equal(tools.token,""); assert.equal(tools.queue.length,0); assert.equal(tools.pumping,false);
 tools.dispose();
});
test("remote scrolling preserves small trackpad deltas and bounds large wheel events", async () => {
 const { wheelDelta } = await import("../web/tools.mjs");
 assert.equal(wheelDelta(2),-2);
 assert.equal(wheelDelta(-3,1),120);
 assert.equal(wheelDelta(10,2),-1200);
 assert.equal(wheelDelta(100000),-1200);
 assert.equal(wheelDelta(NaN),0);
});
test("clipboard success requires a matching receipt and rate-limited transfers get an explicit rejection", () => {
 const { tools, messages }=toolsFixture();
 tools.sendClipboard("first"); const id=messages.at(-1).id;
 assert.equal(tools.clipboardDelivery,"Sending text…");
 assert.throws(()=>tools.sendClipboard("second"));
 tools.receive(JSON.stringify({v:1,kind:"clipboard-result",id:id+1,accepted:true}));
 assert.equal(tools.clipboardPending,id);
 tools.receive(JSON.stringify({v:1,kind:"clipboard-result",id,accepted:true}));
 assert.equal(tools.clipboardDelivery,"Text received by peer");
 tools.receive(JSON.stringify({v:1,kind:"clipboard",id:1,text:"accepted"}));
 tools.receive(JSON.stringify({v:1,kind:"clipboard",id:2,text:"busy"}));
 assert.equal(messages.at(-1).accepted,false);
 assert.equal(tools.received,"accepted");
 tools.dispose();
});
test("a missing clipboard receipt is reported honestly and call disposal cancels delivery timers", t => {
 t.mock.timers.enable({apis:["setTimeout"]});
 const { tools }=toolsFixture(); tools.sendClipboard("old peer without receipts");
 t.mock.timers.tick(5000);
 assert.equal(tools.clipboardPending,0);
 assert.equal(tools.clipboardDelivery,"Delivery not confirmed. Try again.");
 tools.sendClipboard("late receipt"); tools.dispose(); t.mock.timers.tick(5000);
 assert.equal(tools.clipboardDelivery,"");
});

test("low-latency codec preference prioritizes H.264 while preserving all fallback codecs", async () => {
 const { preferLowLatencyCodecs } = await import("../web/performance.mjs");
 const caps = {
   codecs: [
     { mimeType: "video/VP8" },
     { mimeType: "video/rtx" },
     { mimeType: "video/VP9" },
     { mimeType: "video/AV1" },
     { mimeType: "video/H264", sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f" },
   ],
 };
 let videoPrefs = null, audioTouched = false;
 const pc = {
   getTransceivers: () => [
     { sender: { track: { kind: "audio" } }, setCodecPreferences() { audioTouched = true; } },
     { sender: { track: { kind: "video" } }, setCodecPreferences(c) { videoPrefs = c; } },
   ],
 };
 assert.equal(preferLowLatencyCodecs(pc, kind => (kind === "video" ? caps : null)), "H.264 preferred");
 assert.equal(audioTouched, false);
 assert.deepEqual(videoPrefs.map(c => c.mimeType), ["video/H264", "video/AV1", "video/VP9", "video/VP8", "video/rtx"]);
 assert.equal(preferLowLatencyCodecs({}, () => null), "Browser default");
 assert.equal(preferLowLatencyCodecs({ getTransceivers: () => [{ sender: { track: { kind: "video" } }, setCodecPreferences() { throw Error("unsupported"); } }] }, () => caps), "Browser default");
});

test("low-latency receiver buffer hints configure jitterBufferTarget and playoutDelayHint safely", async () => {
 const { configureLowLatencyReceiver } = await import("../web/performance.mjs");
 const full = { jitterBufferTarget: 50, playoutDelayHint: 0.2 };
 assert.equal(configureLowLatencyReceiver(full, 0), "Low-latency (0 ms via jitterBufferTarget, playoutDelayHint)");
 assert.equal(full.jitterBufferTarget, 0);
 assert.equal(full.playoutDelayHint, 0);
 const partial = { playoutDelayHint: 0.2 };
 assert.equal(configureLowLatencyReceiver(partial, 10), "Low-latency (10 ms via playoutDelayHint)");
 assert.equal(partial.playoutDelayHint, 0.01);
 const broken = { set jitterBufferTarget(_) { throw Error("readonly"); } };
 assert.equal(configureLowLatencyReceiver(broken, 0), "Browser default");
 assert.equal(configureLowLatencyReceiver(null), "Browser default");
});

test("screen-share profile configures 60 fps 8 Mbps maintain-resolution and respects cancellation", async () => {
 const { applyScreenShareProfile, SCREEN_SHARE_PROFILE } = await import("../web/performance.mjs");
 let applied;
 const sender = {
   getParameters: () => ({ encodings: [{ networkPriority: "low", priority: "low" }] }),
   setParameters: async p => { applied = p; },
 };
 assert.equal(await applyScreenShareProfile(sender, () => true), "Screen profile (60 fps / 8 Mbps)");
 assert.equal(applied.degradationPreference, "maintain-resolution");
 assert.equal(applied.encodings[0].maxFramerate, SCREEN_SHARE_PROFILE.fps);
 assert.equal(applied.encodings[0].maxBitrate, SCREEN_SHARE_PROFILE.bitrate);
 assert.equal(applied.encodings[0].scaleResolutionDownBy, 1);
 assert.equal(applied.encodings[0].networkPriority, "high");
 assert.equal(applied.encodings[0].priority, "high");
 assert.equal(await applyScreenShareProfile(sender, () => false), "Cancelled");
 assert.equal(await applyScreenShareProfile({}, () => true), "Browser defaults");
});

test("screen sharing requests 60 fps display capture constraints", async () => {
 let capturedConstraints;
 const screen = { kind: "video", readyState: "live", stop() { this.readyState = "ended"; } };
 const share = new ScreenShare({
   camera: { kind: "video" },
   capture: async c => { capturedConstraints = c; return { getTracks: () => [screen], getVideoTracks: () => [screen] }; },
   sender: { replaceTrack: async () => {} },
   isCurrent: () => true,
   onChange() {},
   onError() {},
 });
 await share.start();
 assert.deepEqual(capturedConstraints, { video: { frameRate: { ideal: 60, max: 60 } }, audio: false });
 share.dispose();
});

test("multi-minute recovery retries with bounded backoff, short-circuits on networkReturned, and stops after window", async () => {
 let now = 1000, timerId = 0, restarts = 0;
 const timers = new Map(), states = [];
 const recovery = new RecoveryController({
   now: () => now,
   graceMs: 30000,
   deadlineMs: 12000,
   retryWindowMs: 300000,
   retryBaseMs: 5000,
   retryMaxMs: 15000,
   setTimer: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
   clearTimer: id => timers.delete(id),
   onState: s => states.push(s),
   restart: async () => { restarts++; },
 });
 recovery.disconnected();
 assert.equal([...timers.values()][0].delay, 30000);
 now += 30000;
 const first = [...timers.entries()][0]; timers.delete(first[0]); first[1].fn();
 await Promise.resolve();
 assert.equal(restarts, 1);
 assert.equal(recovery.attempts, 1);
 // Deadline expires -> schedules 5000 ms retry within 5-min window.
 now += 12000;
 const deadline1 = [...timers.entries()][0]; timers.delete(deadline1[0]); deadline1[1].fn();
 assert.equal(states.at(-1), "waiting_reconnect");
 assert.equal([...timers.values()][0].delay, 5000);
 // networkReturned short-circuits the backoff timer immediately.
 assert.equal(recovery.networkReturned(), true);
 await Promise.resolve();
 assert.equal(restarts, 2);
 assert.equal(recovery.attempts, 2);
 // Deadline expires again -> schedules 7500 ms retry (1.5x backoff).
 now += 12000;
 const deadline2 = [...timers.entries()][0]; timers.delete(deadline2[0]); deadline2[1].fn();
 assert.equal([...timers.values()][0].delay, 7500);
 // Connected resets attempt counter and elapsed timer.
 recovery.connected();
 assert.equal(recovery.attempts, 0);
 assert.equal(recovery.elapsedSeconds(), 0);
 // Past the 5-minute window, timeout enters interrupted instead of auto-retrying.
 recovery.disconnected();
 now += 300001;
 const afterWindow = [...timers.entries()][0]; timers.delete(afterWindow[0]); afterWindow[1].fn();
 await Promise.resolve();
 const finalDeadline = [...timers.entries()][0]; timers.delete(finalDeadline[0]); finalDeadline[1].fn();
 assert.equal(states.at(-1), "interrupted");
 recovery.dispose();
});

test("adaptiveJitterTargetMs escalates for wireless noise and steps down smoothly when clean", async () => {
 const { adaptiveJitterTargetMs } = await import("../web/performance.mjs");
 assert.equal(adaptiveJitterTargetMs({}, 40), 40);
 assert.equal(adaptiveJitterTargetMs({ loss: 0.2, video: { inbound: { jitterMs: 5, freezeEvents: 0, dropPercent: 0 } } }, 0), 0);
 assert.equal(adaptiveJitterTargetMs({ loss: 2.5, video: { inbound: { jitterMs: 10 } } }, 0), 40);
 assert.equal(adaptiveJitterTargetMs({ loss: 0.5, video: { inbound: { jitterMs: 25 } } }, 0), 40);
 assert.equal(adaptiveJitterTargetMs({ loss: 6, video: { inbound: { jitterMs: 15 } } }, 40), 100);
 assert.equal(adaptiveJitterTargetMs({ loss: 0, video: { inbound: { jitterMs: 5, freezeEvents: 1 } } }, 0), 100);
 assert.equal(adaptiveJitterTargetMs({ loss: 0.2, video: { inbound: { jitterMs: 5, freezeEvents: 0, dropPercent: 0 } } }, 100), 40);
 assert.equal(adaptiveJitterTargetMs({ loss: 0.2, video: { inbound: { jitterMs: 5, freezeEvents: 0, dropPercent: 0 } } }, 40), 0);
});

test("indefinite recovery keeps retrying past 1 hour and resets cleanly on connect", async () => {
 let now = 1000, timerId = 0, restarts = 0;
 const timers = new Map(), states = [];
 const recovery = new RecoveryController({
   now: () => now,
   graceMs: 30000,
   deadlineMs: 12000,
   retryWindowMs: Infinity,
   retryBaseMs: 5000,
   retryMaxMs: 15000,
   setTimer: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
   clearTimer: id => timers.delete(id),
   onState: s => states.push(s),
   restart: async () => { restarts++; },
 });
 assert.equal(recovery.isIndefinite(), true);
 recovery.disconnected();
 assert.equal(recovery.windowRemainingSeconds(), Infinity);
 now += 3600000;
 for (let i = 0; i < 6; i++) {
   const wait = [...timers.entries()][0]; timers.delete(wait[0]); wait[1].fn();
   await Promise.resolve();
   const dl = [...timers.entries()][0]; timers.delete(dl[0]); dl[1].fn();
   assert.equal(states.at(-1), "waiting_reconnect");
 }
 assert.equal(restarts, 6);
 assert.equal(states.includes("interrupted"), false);
 recovery.connected();
 assert.equal(recovery.attempts, 0);
 assert.equal(recovery.elapsedSeconds(), 0);
 recovery.dispose();
});

test("full-session LatencyLog aggregates throughput, ping, loss, events and speed tests without leaking secrets", () => {
 const log = new LatencyLog();
 log.record({
   rttMs: 8, loss: 1.5, protocol: "UDP", path: "Direct LAN", health: ["healthy"], sdp: "SECRET",
   video: {
     outbound: { codec: "video/H264", bitrate: 4000000, targetBitrate: 5000000, sentFps: 30, resolution: "1280×720", limitation: "none", remoteRttMs: 9, loss: 0.5 },
     inbound: { codec: "video/H264", bitrate: 3500000, jitterMs: 4, jitterBufferMs: 12, decodeMs: 3, processingMs: 8, loss: 1.5, lostPackets: 3, receivedFps: 30, decodedFps: 30, renderedFps: 30, resolution: "1280×720", framesDropped: 1, dropPercent: 1, displayDrops: 0, freezeEvents: 1, freezeDurationMs: 200 },
   },
   audio: { outbound: { bitrate: 48000 }, inbound: { bitrate: 48000, jitterMs: 2, jitterBufferMs: 10, loss: 0 } },
 }, { dataRtt: 5, signalingRtt: 11, token: "SECRET" }, "connected", false, 1000, { iceState: "connected", videoProfile: "720p30", jitterTargetMs: 40 });
 log.recordEvent("reconnecting", { attempts: 1, elapsedSeconds: 30 }, 31000);
 log.recordSpeedTest({ uploadMbps: 420.5, downloadMbps: 390.2, pingMinMs: 1.1, pingAvgMs: 1.8, pingP95Ms: 2.4, pingMaxMs: 3.1, pingJitterMs: 0.4, pingLossPct: 0, durationMs: 6100 }, 35000);
 const sum = log.sessionSummary();
 assert.equal(sum.sampleCount, 1);
 assert.equal(sum.reconnectCount, 1);
 assert.equal(sum.speedTestCount, 1);
 assert.equal(sum.ping.average, 5);
 assert.equal(sum.throughput.avgSendMbps, 4);
 assert.equal(sum.throughput.avgRecvMbps, 3.5);
 assert.equal(sum.errors.totalPacketsLost, 3);
 assert.equal(sum.errors.totalFramesDropped, 1);
 assert.equal(sum.errors.totalFreezes, 1);
 const csv = log.csv();
 assert.match(csv, /videoSendMbps/);
 assert.match(csv, /video\/H264/);
 assert.equal(csv.includes("SECRET"), false);
 const parsed = JSON.parse(log.json({ version: "0.7.0", role: "host" }));
 assert.equal(parsed.schema, "peerstream-session-v1");
 assert.equal(parsed.summary.throughput.peakSendMbps, 4);
 assert.equal(parsed.speedTests[0].uploadMbps, 420.5);
});

test("SpeedTest measures ping, jitter, upload and download over paired data channels and cleans up on disposal", async () => {
 const { SpeedTest } = await import("../web/speedtest.mjs");
 function makePair() {
   const a = { readyState: "open", bufferedAmount: 0, close() { this.readyState = "closed"; }, send(d) { queueMicrotask(() => b.onmessage?.({ data: d })); } };
   const b = { readyState: "open", bufferedAmount: 0, close() { this.readyState = "closed"; }, send(d) { queueMicrotask(() => a.onmessage?.({ data: d })); } };
   return [a, b];
 }
 const [chA, chB] = makePair();
 let now = 0;
 const stA = new SpeedTest({ channel: chA, current: () => true, now: () => (now += 10), transferMs: 50, pingCount: 4, chunkSize: 8192 });
 const stB = new SpeedTest({ channel: chB, current: () => true, now: () => (now += 10), transferMs: 50, pingCount: 4, chunkSize: 8192 });
 await new Promise(r => setTimeout(r, 10));
 assert.equal(stA.ready, true);
 assert.equal(stB.ready, true);
 const result = await stA.run();
 assert.equal(result.pingLossPct, 0);
 assert.ok(result.pingAvgMs >= 0);
 assert.ok(result.uploadMbps > 0);
 assert.ok(result.downloadMbps > 0);
 assert.equal(stA.running, false);
 stA.dispose();
 stB.dispose();
 assert.equal(stA.ready, false);
 await assert.rejects(() => stA.run(), /unavailable/);
});

test("A congested speed test sends no extra chunks while waiting for buffer space", async () => {
  const { SpeedTest } = await import("../web/speedtest.mjs");
  let chunks = 0, now = 0;
  const channel = { readyState: "open", bufferedAmount: 1048576,
    send(data) { if (data instanceof Uint8Array) chunks++; }, close() {} };
  const speed = new SpeedTest({ channel, current: () => true, now: () => now += 5 });
  try {
    await speed.pumpBytes(25);
    assert.equal(chunks, 0);
  } finally { speed.dispose(); }
});

test("Missing interval counters remain unavailable until each counter is observed", () => {
  const log = new LatencyLog();
  log.record({}, {}, "connected", false);
  assert.equal(log.sessionSummary().errors.totalFreezes, null);
  log.record({ video: { inbound: { freezeEvents: 0, framesDropped: 2 } } }, {}, "connected", false);
  assert.equal(log.sessionSummary().errors.totalFreezes, 0);
  assert.equal(log.sessionSummary().errors.totalFramesDropped, 2);
  assert.equal(log.sessionSummary().errors.totalPacketsLost, null);
});

test("Group sharing releases a pending display selection after switching to Watch-only", async () => {
  const { GroupMesh } = await import("../web/group.mjs");
  const mesh = new GroupMesh({});
  let finishPicker, stopped = false, pickers = 0;
  const track = { stop() { stopped = true; } };
  const share = mesh.startScreenShare(() => new Promise(resolve => { pickers++; finishPicker = resolve; }));
  await mesh.startScreenShare(() => { pickers++; throw Error("duplicate picker"); });
  assert.equal(pickers, 1);
  await mesh.setWatchOnly(true);
  finishPicker({ getTracks: () => [track], getVideoTracks: () => [track] });
  await share;
  assert.equal(stopped, true);
  assert.equal(mesh.screenStream, null);
  mesh.dispose();
});

test("Group sharing stops display capture even if a participant cannot restore the camera", async () => {
  const { GroupMesh } = await import("../web/group.mjs");
  let stopped = false, warning = "";
  const track = { stop() { stopped = true; } };
  const mesh = new GroupMesh({ onStatus: message => { warning = message; } });
  await mesh.startScreenShare(async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }));
  mesh.replaceKindTrack = async () => { throw Error("peer left"); };
  await mesh.stopScreenShare();
  assert.equal(stopped, true);
  assert.equal(mesh.screenStream, null);
  assert.match(warning, /restore the camera/);
  mesh.dispose();
});

test("Group Watch-only cancels a pending camera request", async () => {
  const { GroupMesh } = await import("../web/group.mjs");
  let finishCapture, stopped = false;
  const mesh = new GroupMesh({ watchOnly: true });
  const restore = mesh.setWatchOnly(false, () => new Promise(resolve => { finishCapture = resolve; }));
  await mesh.setWatchOnly(true);
  finishCapture({ getTracks: () => [{ stop() { stopped = true; } }] });
  await restore;
  assert.equal(stopped, true);
  assert.equal(mesh.localStream, null);
  assert.equal(mesh.watchOnly, true);
  mesh.dispose();
});

test("preferLowLatencyCodecs applies H.264 preference on recvonly watch-only transceivers", async () => {
 const { preferLowLatencyCodecs } = await import("../web/performance.mjs");
 const caps = { codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/H264" }, { mimeType: "video/rtx" }] };
 let applied = null;
 const pc = {
   getTransceivers: () => [
     { sender: { track: null }, receiver: { track: { kind: "audio" } }, setCodecPreferences() { throw Error("audio untouched"); } },
     { sender: { track: null }, receiver: { track: { kind: "video" } }, setCodecPreferences(c) { applied = c; } },
   ],
 };
 assert.equal(preferLowLatencyCodecs(pc, () => caps), "H.264 preferred");
 assert.deepEqual(applied.map(c => c.mimeType), ["video/H264", "video/VP8", "video/rtx"]);
});

test("PeerTools exchanges initial watchOnly state and mid-call peer-state updates", async () => {
  const { PeerTools } = await import("../web/tools.mjs");
  function makePair() {
    const a = { readyState: "open", bufferedAmount: 0, close() { this.readyState = "closed"; }, send(d) { queueMicrotask(() => b.onmessage?.({ data: d })); } };
    const b = { readyState: "open", bufferedAmount: 0, close() { this.readyState = "closed"; }, send(d) { queueMicrotask(() => a.onmessage?.({ data: d })); } };
    return [a, b];
  }
  const [chHost, chGuest] = makePair();
  let guestWatchOnly = true;
  let hostChanges = 0;
  const hostTools = new PeerTools({
    channel: chHost,
    current: () => true,
    eligible: () => false,
    getMediaState: () => ({ watchOnly: false }),
    local: async () => ({}),
    changed: () => { hostChanges++; },
    error: () => {},
  });
  const guestTools = new PeerTools({
    channel: chGuest,
    current: () => true,
    eligible: () => false,
    getMediaState: () => ({ watchOnly: guestWatchOnly }),
    local: async () => ({}),
    changed: () => {},
    error: () => {},
  });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(hostTools.remoteWatchOnly, true);
  assert.equal(guestTools.remoteWatchOnly, false);
  assert.ok(hostChanges >= 1);

  guestWatchOnly = false;
  assert.equal(guestTools.sendMediaState(false), true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(hostTools.remoteWatchOnly, false);

  assert.equal(guestTools.sendMediaState(true), true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(hostTools.remoteWatchOnly, true);

  hostTools.dispose();
  guestTools.dispose();
  assert.equal(hostTools.remoteWatchOnly, false);
});

test("GroupMesh routes per-peer offers/answers/candidates, removes peers, and disposes cleanly", async () => {
  const { GroupMesh } = await import("../web/group.mjs");
  const prevPC = globalThis.RTCPeerConnection;
  const prevMS = globalThis.MediaStream;
  const sent = [];
  class FakePeerConnection {
    constructor() {
      this.signalingState = "stable";
      this.connectionState = "new";
      this.iceConnectionState = "new";
      this._transceivers = [];
      this._channels = [];
      this.closed = false;
    }
    addTrack(track) {
      const sender = { track, async replaceTrack(t) { this.track = t; } };
      this._transceivers.push({ sender, receiver: { track: { kind: track.kind } }, direction: "sendrecv", currentDirection: "sendrecv" });
      return sender;
    }
    addTransceiver(kind, opts = {}) {
      const t = { sender: { track: null, async replaceTrack(tr) { this.track = tr; } }, receiver: { track: { kind } }, direction: opts.direction || "recvonly", currentDirection: opts.direction || "recvonly" };
      this._transceivers.push(t);
      return t;
    }
    getTransceivers() { return this._transceivers; }
    getSenders() { return this._transceivers.map(t => t.sender); }
    createDataChannel(label) {
      const ch = { label, readyState: "open", bufferedAmount: 0, sent: [], send(d) { this.sent.push(d); }, close() { this.readyState = "closed"; } };
      this._channels.push(ch);
      return ch;
    }
    async createOffer() { return { type: "offer", sdp: "v=0-offer" }; }
    async createAnswer() { return { type: "answer", sdp: "v=0-answer" }; }
    async setLocalDescription(d) { this.localDescription = d; this.signalingState = d.type === "offer" ? "have-local-offer" : "stable"; }
    async setRemoteDescription(d) { this.remoteDescription = d; this.signalingState = d.type === "offer" ? "have-remote-offer" : "stable"; }
    async addIceCandidate() {}
    close() { this.closed = true; this.connectionState = "closed"; }
  }
  globalThis.RTCPeerConnection = FakePeerConnection;
  globalThis.MediaStream = class FakeMediaStream {
    constructor() { this._tracks = []; }
    getTracks() { return this._tracks; }
    getVideoTracks() { return this._tracks.filter(t => t.kind === "video"); }
    getAudioTracks() { return this._tracks.filter(t => t.kind === "audio"); }
    addTrack(t) { this._tracks.push(t); }
  };
  try {
    let changes = 0;
    const mesh = new GroupMesh({
      selfId: "p-1",
      selfSeq: 1,
      localStream: null,
      watchOnly: true,
      sendSignal: async (type, payload, to) => { sent.push({ type, to, payload }); },
      onChange: () => { changes++; },
    });
    mesh.syncRoster([
      { id: "host", name: "Host", seq: 0 },
      { id: "p-1", name: "Me", seq: 1 },
      { id: "p-2", name: "Bob", seq: 2 },
    ]);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(mesh.listPeers().length, 2);
    // selfSeq=1 > seq=0 (host) -> offers to host; selfSeq=1 < seq=2 (Bob) -> waits for Bob's offer.
    assert.equal(sent.some(m => m.type === "offer" && m.to === "host"), true);
    assert.equal(sent.some(m => m.type === "offer" && m.to === "p-2"), false);

    await mesh.handleSignal({ type: "offer", from: "p-2", payload: { type: "offer", sdp: "v=0" } });
    assert.equal(sent.some(m => m.type === "answer" && m.to === "p-2"), true);

    mesh.syncRoster([{ id: "host", name: "Host", seq: 0 }, { id: "p-1", name: "Me", seq: 1 }]);
    assert.equal(mesh.listPeers().length, 1);
    assert.ok(changes >= 2);
    mesh.dispose();
    assert.equal(mesh.listPeers().length, 0);
  } finally {
    globalThis.RTCPeerConnection = prevPC;
    globalThis.MediaStream = prevMS;
  }
});

test("Group video budget splits mesh uplink by participant count", async () => {
  const { groupVideoBudget, applyGroupVideoBudget, GROUP_BUDGET, SCREEN_SHARE_PROFILE } = await import("../web/performance.mjs");
  assert.equal(groupVideoBudget(1).maxBitrate, GROUP_BUDGET.cameraMax);
  assert.equal(groupVideoBudget(1).scaleResolutionDownBy, 1);
  const five = groupVideoBudget(5);
  assert.equal(five.maxBitrate, 1200000);
  assert.equal(five.scaleResolutionDownBy, 1.5);
  assert.equal(five.maxFramerate, 24);
  assert.ok(groupVideoBudget(50).maxBitrate >= GROUP_BUDGET.cameraMin);
  assert.equal(groupVideoBudget(1, true).maxBitrate, SCREEN_SHARE_PROFILE.bitrate);
  assert.equal(groupVideoBudget(5, true).maxFramerate, 30);
  assert.equal(groupVideoBudget(5, true).scaleResolutionDownBy, 1);

  let applied = null, calls = 0;
  const sender = {
    getParameters: () => applied ? structuredClone(applied) : { encodings: [{ maxBitrate: undefined }] },
    setParameters: async (p) => { calls++; applied = p; },
  };
  assert.equal(await applyGroupVideoBudget(sender, five), true);
  assert.equal(applied.encodings[0].maxBitrate, 1200000);
  assert.equal(applied.degradationPreference, "balanced");
  assert.equal(await applyGroupVideoBudget(sender, five), true);
  assert.equal(calls, 1, "unchanged budget must not renegotiate sender parameters");
  assert.equal(await applyGroupVideoBudget({ getParameters: () => ({ encodings: [] }), setParameters: async () => {} }, five), false);
  assert.equal(await applyGroupVideoBudget(sender, five, () => false), false);
});

test("Changelog renderer escapes markup and renders the supported subset", async () => {
  const { renderChangelog } = await import("../web/changelog.mjs");
  const html = renderChangelog("# Changelog\n\n## [0.1.0] - 2026-11-27\n\n### Added\n- **Lobby** mode with `code`\n- <img src=x onerror=alert(1)>\n\nSee [semver](https://semver.org/) or [bad](javascript:alert(1)).");
  assert.match(html, /<h3>0\.1\.0 - 2026-11-27<\/h3>/);
  assert.match(html, /<h4>Added<\/h4>/);
  assert.match(html, /<li><strong>Lobby<\/strong> mode with <code>code<\/code><\/li>/);
  assert.equal(html.includes("<img"), false);
  assert.match(html, /<a href="https:\/\/semver\.org\/" target="_blank" rel="noopener noreferrer">semver<\/a>/);
  assert.equal(/href="javascript/.test(html), false);
});
