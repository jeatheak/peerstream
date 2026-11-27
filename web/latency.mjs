const measured = value => Number.isFinite(value) && value >= 0 ? value : null;
const toMbps = bps => Number.isFinite(bps) && bps >= 0 ? Number((bps / 1e6).toFixed(3)) : null;
const toKbps = bps => Number.isFinite(bps) && bps >= 0 ? Number((bps / 1000).toFixed(1)) : null;
const safeEnum = (value, allowed, fallback = null) => (allowed.includes(value) ? value : fallback);
const safeCodec = value => (typeof value === "string" && /^(video|audio)\/[A-Za-z0-9._+-]{1,32}$/.test(value) ? value : null);
const safeResolution = value => (typeof value === "string" && /^\d{2,5}×\d{2,5}$/.test(value) ? value : null);
const safeProfile = value => (typeof value === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(value) ? value : null);
const HEALTH_STATES = new Set(["healthy", "recovering", "bandwidth_limited", "cpu_limited", "lossy", "high_latency", "receiver_stalled", "receiver_delayed", "video_disrupted", "video_arrival_gap", "unavailable"]);
const safeHealth = list => (Array.isArray(list) ? list.filter(item => HEALTH_STATES.has(item)).join(";") || null : null);
const EVENT_TYPES = new Set(["connected", "waiting_reconnect", "reconnecting", "interrupted", "screen_share_start", "screen_share_stop", "jitter_target_change", "speed_test"]);

const fields = [
  "timestamp", "elapsedMs", "connectionState", "videoSource",
  "transportRttMs", "dataChannelRttMs", "signalingRttMs",
  "videoJitterMs", "audioJitterMs", "videoJitterBufferMs", "audioJitterBufferMs",
  "videoDecodeMs", "videoProcessingMs",
  "iceState", "protocol", "path", "videoProfile",
  "videoSendCodec", "videoRecvCodec", "remoteRttMs",
  "videoSendMbps", "videoRecvMbps", "videoTargetMbps",
  "audioSendKbps", "audioRecvKbps",
  "packetLossPct", "videoLossPct", "audioLossPct", "remoteLossPct",
  "videoPacketsLost", "videoSendFps", "videoRecvFps", "videoDecodedFps", "videoRenderedFps",
  "videoSendResolution", "videoRecvResolution",
  "videoFramesDropped", "videoDropPct", "videoDisplayDrops",
  "videoFreezeEvents", "videoFreezeDurationMs",
  "videoLimitation", "jitterTargetMs", "mediaHealth",
];

function summarizeSeries(samples, key, withPercentile = true) {
  let sum = 0, count = 0, max = null;
  const values = [];
  for (const sample of samples) {
    const value = sample[key];
    if (value == null) continue;
    count++;
    sum += value;
    if (max == null || value > max) max = value;
    if (withPercentile) values.push(value);
  }
  if (withPercentile) values.sort((a, b) => a - b);
  return {
    latest: samples.at(-1)?.[key] ?? null,
    average: count ? Number((sum / count).toFixed(2)) : null,
    p95: values.length ? values[Math.ceil(count * 0.95) - 1] : null,
    max,
  };
}

// A bounded, in-memory full-session recorder for the current or most recently ended call.
// Strict allowlist excludes addresses, capture labels, credentials, SDP and ICE candidates.
export class LatencyLog {
  constructor(limit = 14400) { this.limit = limit; this.reset(); }
  reset() {
    this.samples = [];
    this.events = [];
    this.speedTests = [];
    this.startedAt = null;
    this.dropped = 0;
    this.droppedEvents = 0;
  }
  record(stats, observed, connectionState, sharing, now = Date.now(), meta = {}) {
    this.startedAt ??= now;
    const vIn = stats?.video?.inbound, vOut = stats?.video?.outbound;
    const aIn = stats?.audio?.inbound, aOut = stats?.audio?.outbound;
    const sample = {
      timestamp: new Date(now).toISOString(),
      elapsedMs: now - this.startedAt,
      connectionState: safeEnum(connectionState, ["new", "connecting", "connected", "disconnected", "failed", "closed"], "unavailable"),
      videoSource: sharing ? "screen" : "camera",
      transportRttMs: measured(stats?.rttMs),
      dataChannelRttMs: measured(observed?.dataRtt),
      signalingRttMs: measured(observed?.signalingRtt),
      videoJitterMs: measured(vIn?.jitterMs),
      audioJitterMs: measured(aIn?.jitterMs),
      videoJitterBufferMs: measured(vIn?.jitterBufferMs),
      audioJitterBufferMs: measured(aIn?.jitterBufferMs),
      videoDecodeMs: measured(vIn?.decodeMs),
      videoProcessingMs: measured(vIn?.processingMs),
      iceState: safeEnum(meta?.iceState ?? observed?.ice, ["new", "checking", "connected", "completed", "disconnected", "failed", "closed"]),
      protocol: safeEnum(stats?.protocol, ["UDP", "TCP"]),
      path: stats?.path === "Direct LAN" ? "Direct LAN" : null,
      videoProfile: safeProfile(meta?.videoProfile),
      videoSendCodec: safeCodec(vOut?.codec),
      videoRecvCodec: safeCodec(vIn?.codec),
      remoteRttMs: measured(vOut?.remoteRttMs),
      videoSendMbps: toMbps(vOut?.bitrate),
      videoRecvMbps: toMbps(vIn?.bitrate),
      videoTargetMbps: toMbps(vOut?.targetBitrate),
      audioSendKbps: toKbps(aOut?.bitrate),
      audioRecvKbps: toKbps(aIn?.bitrate),
      packetLossPct: measured(stats?.loss),
      videoLossPct: measured(vIn?.loss),
      audioLossPct: measured(aIn?.loss),
      remoteLossPct: measured(vOut?.loss),
      videoPacketsLost: measured(vIn?.lostPackets),
      videoSendFps: measured(vOut?.sentFps ?? vOut?.encodedFps),
      videoRecvFps: measured(vIn?.receivedFps),
      videoDecodedFps: measured(vIn?.decodedFps),
      videoRenderedFps: measured(vIn?.renderedFps),
      videoSendResolution: safeResolution(vOut?.resolution),
      videoRecvResolution: safeResolution(vIn?.resolution),
      videoFramesDropped: measured(vIn?.framesDropped),
      videoDropPct: measured(vIn?.dropPercent),
      videoDisplayDrops: measured(vIn?.displayDrops),
      videoFreezeEvents: measured(vIn?.freezeEvents),
      videoFreezeDurationMs: measured(vIn?.freezeDurationMs),
      videoLimitation: safeEnum(vOut?.limitation, ["none", "cpu", "bandwidth", "other"]),
      jitterTargetMs: measured(meta?.jitterTargetMs),
      mediaHealth: safeHealth(stats?.health),
    };
    this.samples.push(sample);
    if (this.samples.length > this.limit) { this.samples.shift(); this.dropped++; }
  }
  recordEvent(type, details = {}, now = Date.now()) {
    if (!EVENT_TYPES.has(type)) return;
    this.startedAt ??= now;
    const entry = {
      timestamp: new Date(now).toISOString(),
      elapsedMs: Math.max(0, now - this.startedAt),
      type,
    };
    for (const key of ["attempts", "elapsedSeconds", "jitterTargetMs", "uploadMbps", "downloadMbps", "pingAvgMs", "pingJitterMs", "pingLossPct"]) {
      const value = measured(details?.[key]);
      if (value != null) entry[key] = value;
    }
    this.events.push(entry);
    if (this.events.length > 1000) { this.events.shift(); this.droppedEvents++; }
  }
  recordSpeedTest(result, now = Date.now()) {
    if (!result || typeof result !== "object") return;
    this.startedAt ??= now;
    const clean = { timestamp: new Date(now).toISOString(), elapsedMs: Math.max(0, now - this.startedAt) };
    for (const key of ["uploadMbps", "downloadMbps", "pingMinMs", "pingAvgMs", "pingP95Ms", "pingMaxMs", "pingJitterMs", "pingLossPct", "durationMs"]) {
      clean[key] = measured(result[key]);
    }
    this.speedTests.push(clean);
    if (this.speedTests.length > 50) this.speedTests.shift();
  }
  summary(rtt = summarizeSeries(this.samples, "transportRttMs")) {
    const measured = this.samples.reduce((count, s) => count + (s.transportRttMs != null ? 1 : 0), 0);
    return { count: this.samples.length, measured, dropped: this.dropped, ...rtt };
  }
  sessionSummary() {
    const rtt = summarizeSeries(this.samples, "transportRttMs");
    const ping = summarizeSeries(this.samples, "dataChannelRttMs");
    const send = summarizeSeries(this.samples, "videoSendMbps", false);
    const recv = summarizeSeries(this.samples, "videoRecvMbps", false);
    const loss = summarizeSeries(this.samples, "packetLossPct", false);
    const sum = key => this.samples.reduce((acc, s) => s[key] == null ? acc : (acc ?? 0) + s[key], null);
    return {
      durationMs: this.samples.length ? this.samples.at(-1).elapsedMs : 0,
      sampleCount: this.samples.length,
      droppedSamples: this.dropped,
      eventCount: this.events.length,
      reconnectCount: this.events.filter(e => e.type === "reconnecting").length,
      speedTestCount: this.speedTests.length,
      rtt,
      ping,
      throughput: { avgSendMbps: send.average, peakSendMbps: send.max, avgRecvMbps: recv.average, peakRecvMbps: recv.max },
      errors: {
        avgLossPct: loss.average,
        maxLossPct: loss.max,
        totalPacketsLost: sum("videoPacketsLost"),
        totalFramesDropped: sum("videoFramesDropped"),
        totalFreezes: sum("videoFreezeEvents"),
        totalFreezeDurationMs: sum("videoFreezeDurationMs"),
      },
    };
  }
  trend() {
    const recent = this.samples.slice(-120);
    const values = recent.map(s => s.transportRttMs).filter(v => v != null);
    const max = values.length ? Math.max(...values, 1) : null;
    const start = recent[0]?.elapsedMs, end = recent.at(-1)?.elapsedMs;
    return { max, durationMs: end - start || 0,
      points: recent.map(s => s.transportRttMs == null ? null : {
        x: end > start ? 100 * (s.elapsedMs - start) / (end - start) : 50,
        y: 100 - 100 * s.transportRttMs / max,
      }) };
  }
  csv() {
    return fields.join(",") + "\r\n" + this.samples.map(sample => fields.map(key => sample[key] ?? "").join(",")).join("\r\n") + "\r\n";
  }
  json(meta = {}) {
    return JSON.stringify({
      schema: "peerstream-session-v1",
      exportedAt: new Date().toISOString(),
      version: typeof meta.version === "string" ? meta.version.slice(0, 32) : null,
      role: safeEnum(meta.role, ["host", "client", "Idle"], "Idle"),
      summary: this.sessionSummary(),
      speedTests: this.speedTests,
      events: this.events,
      samples: this.samples,
    }, null, 2) + "\n";
  }
}
