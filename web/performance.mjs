// Coarse camera policy. WebRTC remains responsible for congestion, retransmission
// and jitter buffering; no frame queue or application bitrate estimator exists.
export const POLICY = Object.freeze({
  normalSampleMs: 4000, technicalSampleMs: 1000,
  badSamples: 2, badDurationMs: 2000, healthyMs: 20000,
  cooldownMs: 8000, retryMs: 12000,
  highRttMs: 150, highJitterMs: 30, lossPercent: 3,
  dropPercent: 10, decodeBudgetMs: 40, stallSeconds: 4, videoBufferMs: 100, processingMs: 150,
});
export const CAMERA_TIERS = Object.freeze([
  { name: "540p24", width: 960, height: 540, fps: 24, bitrate: 900000 },
  { name: "720p24", width: 1280, height: 720, fps: 24, bitrate: 1500000 },
  { name: "720p30", width: 1280, height: 720, fps: 30, bitrate: 2200000 },
  { name: "1080p30", width: 1920, height: 1080, fps: 30, bitrate: 3500000 },
]);

export const SCREEN_SHARE_PROFILE = Object.freeze({
  name: "screen-60",
  fps: 60,
  bitrate: 8000000,
  degradationPreference: "maintain-resolution",
});

export const QUALITY_PRESETS = Object.freeze({ automatic: 2, low: 0, medium: 2, high: 3 });
export function cameraTierForQuality(quality = "automatic") {
  return CAMERA_TIERS[QUALITY_PRESETS[quality] ?? 2];
}

export function mediaHealth(stats, recovering = false) {
  const v = stats?.video?.inbound, out = stats?.video?.outbound;
  const states = [];
  if (recovering) states.push("recovering");
  if (out?.limitation === "bandwidth") states.push("bandwidth_limited");
  if (out?.limitation === "cpu") states.push("cpu_limited");
  if ([stats?.loss, v?.loss, out?.loss, stats?.audio?.inbound?.loss, stats?.audio?.outbound?.loss].some(x => x != null && x >= POLICY.lossPercent)) states.push("lossy");
  if (stats?.rttMs > POLICY.highRttMs || [v?.jitterMs, stats?.audio?.inbound?.jitterMs].some(x => x > POLICY.highJitterMs)) states.push("high_latency");
  if ((v?.receivedFps > 0 && v?.decodeGapSeconds >= POLICY.stallSeconds) || v?.decodeMs > POLICY.decodeBudgetMs) states.push("receiver_stalled");
  if (v?.jitterBufferMs > POLICY.videoBufferMs || v?.processingMs > POLICY.processingMs) states.push("receiver_delayed");
  if (v?.freezeEvents > 0 || v?.dropPercent >= POLICY.dropPercent) states.push("video_disrupted");
  if (v?.arrivalGapSeconds >= POLICY.stallSeconds) states.push("video_arrival_gap");
  const known = stats?.rttMs != null && stats?.loss != null && out?.limitation === "none" && out?.encodedFps > 0;
  return states.length ? states : [known ? "healthy" : "unavailable"];
}

export class QualityController {
  constructor({ apply, isCurrent, now = () => performance.now(), quality = "automatic" }) {
    Object.assign(this, { apply, isCurrent, now });
    this.quality = quality;
    this.tier = QUALITY_PRESETS[quality] ?? 2;
    this.lastChange = -Infinity;
    this.healthySince = null;
    this.badSince = null;
    this.badSamples = 0;
    this.busy = false;
    this.initialized = false;
    this.mode = "Pending";
  }
  resetEvidence() {
    this.healthySince = this.badSince = null;
    this.badSamples = 0;
  }
  async sample(stats, active = true) {
    if (!this.isCurrent() || this.busy) return;
    if (!active) { this.resetEvidence(); return; }
    const now = this.now(), health = mediaHealth(stats);
    const bad = health.some(s => ["bandwidth_limited", "cpu_limited", "lossy", "high_latency"].includes(s));
    if (bad) {
      this.badSince ??= now;
      this.badSamples++;
      this.healthySince = null;
    } else {
      this.badSamples = 0;
      this.badSince = null;
      if (health.includes("healthy")) this.healthySince ??= now;
      else this.healthySince = null;
    }
    let target = this.tier;
    if (this.quality !== "automatic") target = QUALITY_PRESETS[this.quality] ?? 2;
    else if (this.badSamples >= POLICY.badSamples && now - this.badSince >= POLICY.badDurationMs) target = Math.max(0, target - 1);
    else if (this.healthySince != null && now - this.healthySince >= POLICY.healthyMs) target = Math.min(3, target + 1);
    if (now - this.lastChange < POLICY.cooldownMs || (this.initialized && target === this.tier)) return;
    this.busy = true;
    try {
      const mode = await this.apply(CAMERA_TIERS[target], stats);
      if (!this.isCurrent()) return;
      this.initialized = true;
      this.tier = target;
      this.mode = mode;
      this.lastChange = now;
      this.resetEvidence();
    } catch {
      if (this.isCurrent()) {
        this.mode = this.initialized ? "Previous tier retained (change unavailable)" : "Browser defaults (constraints unavailable)";
        this.lastChange = now + POLICY.retryMs - POLICY.cooldownMs;
        this.resetEvidence();
      }
    } finally { this.busy = false; }
  }
}

export async function applyCameraTier(sender, track, tier, isCurrent, reduceCapture = false) {
  if (!isCurrent() || track.readyState !== "live") return "Cancelled";
  const settings = track.getSettings?.() || {};
  // Promotion changes the device only when the current capture is too small.
  // CPU pressure also lowers actual capture cost, rather than only encoding cost.
  if ((settings.height ?? 720) < tier.height || (reduceCapture && (settings.height > tier.height || settings.frameRate > tier.fps))) {
    await track.applyConstraints({ width: { ideal: tier.width, ...(reduceCapture ? { max: tier.width } : {}) }, height: { ideal: tier.height, ...(reduceCapture ? { max: tier.height } : {}) }, frameRate: { ideal: tier.fps, max: tier.fps } });
    if (!isCurrent()) return "Cancelled";
  }
  if (typeof sender?.getParameters === "function" && typeof sender?.setParameters === "function") {
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) throw Error("Encodings unavailable");
      const current = track.getSettings?.() || settings;
      for (const encoding of params.encodings) {
        encoding.maxBitrate = tier.bitrate;
        encoding.maxFramerate = tier.fps;
        encoding.scaleResolutionDownBy = Math.max(1, (current.height || tier.height) / tier.height, (current.width || tier.width) / tier.width);
        if ("networkPriority" in encoding) encoding.networkPriority = "high";
        if ("priority" in encoding) encoding.priority = "high";
      }
      params.degradationPreference = "maintain-framerate";
      await sender.setParameters(params);
      if (!isCurrent()) return "Cancelled";
      const applied = sender.getParameters().encodings?.[0];
      // Some browsers silently ignore optional sender fields.
      if (applied?.maxBitrate !== tier.bitrate || applied?.maxFramerate !== tier.fps || applied?.scaleResolutionDownBy !== params.encodings[0].scaleResolutionDownBy) throw Error("Sender constraints ignored");
      return "Sender parameters";
    } catch {
      if (!isCurrent()) return "Cancelled";
    }
  }
  await track.applyConstraints({ width: { ideal: tier.width, max: tier.width }, height: { ideal: tier.height, max: tier.height }, frameRate: { ideal: tier.fps, max: tier.fps } });
  return isCurrent() ? "Capture constraints" : "Cancelled";
}

// Optional browser allocation hint. Audio codec and quality remain untouched.
export async function prioritizeAudio(pc, isCurrent) {
  for (const sender of pc.getSenders()) {
    if (!isCurrent()) return;
    if (sender.track?.kind !== "audio" || typeof sender.getParameters !== "function" || typeof sender.setParameters !== "function") continue;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.some(e => "priority" in e)) continue;
      for (const encoding of params.encodings) if ("priority" in encoding) encoding.priority = "high";
      await sender.setParameters(params);
    } catch { /* Unsupported allocation hints keep browser defaults. */ }
  }
}

export async function applyScreenShareProfile(sender, isCurrent) {
  if (!isCurrent()) return "Cancelled";
  if (typeof sender?.getParameters !== "function" || typeof sender?.setParameters !== "function") return "Browser defaults";
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) return "Browser defaults";
    for (const encoding of params.encodings) {
      encoding.scaleResolutionDownBy = 1;
      encoding.maxFramerate = SCREEN_SHARE_PROFILE.fps;
      encoding.maxBitrate = SCREEN_SHARE_PROFILE.bitrate;
      if ("networkPriority" in encoding) encoding.networkPriority = "high";
      if ("priority" in encoding) encoding.priority = "high";
    }
    params.degradationPreference = SCREEN_SHARE_PROFILE.degradationPreference;
    await sender.setParameters(params);
    return isCurrent() ? "Screen profile (60 fps / 8 Mbps)" : "Cancelled";
  } catch {
    return isCurrent() ? "Browser defaults" : "Cancelled";
  }
}

// Full-mesh group calls encode one video stream per remote participant, so
// uplink and encoder cost scale with the room size. Split a fixed budget per
// peer instead of letting every sender use a full 1:1 profile.
export const GROUP_BUDGET = Object.freeze({
  cameraTotal: 6000000, cameraMax: 2200000, cameraMin: 450000,
  screenTotal: 12000000, screenMax: SCREEN_SHARE_PROFILE.bitrate, screenMin: 1500000,
});
export function groupVideoBudget(peerCount, screen = false) {
  const n = Math.max(1, Math.floor(Number(peerCount) || 1));
  if (screen) {
    return {
      maxBitrate: Math.round(Math.min(GROUP_BUDGET.screenMax, Math.max(GROUP_BUDGET.screenMin, GROUP_BUDGET.screenTotal / n))),
      maxFramerate: n > 2 ? 30 : SCREEN_SHARE_PROFILE.fps,
      scaleResolutionDownBy: 1,
      degradationPreference: "maintain-resolution",
    };
  }
  return {
    maxBitrate: Math.round(Math.min(GROUP_BUDGET.cameraMax, Math.max(GROUP_BUDGET.cameraMin, GROUP_BUDGET.cameraTotal / n))),
    maxFramerate: n >= 4 ? 24 : 30,
    scaleResolutionDownBy: n >= 4 ? 1.5 : 1,
    degradationPreference: "balanced",
  };
}
export async function applyGroupVideoBudget(sender, budget, isCurrent = () => true) {
  if (!isCurrent() || typeof sender?.getParameters !== "function" || typeof sender?.setParameters !== "function") return false;
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) return false;
    const first = params.encodings[0];
    if (first.maxBitrate === budget.maxBitrate && first.maxFramerate === budget.maxFramerate && (first.scaleResolutionDownBy ?? 1) === budget.scaleResolutionDownBy) return true;
    for (const encoding of params.encodings) {
      encoding.maxBitrate = budget.maxBitrate;
      encoding.maxFramerate = budget.maxFramerate;
      encoding.scaleResolutionDownBy = budget.scaleResolutionDownBy;
      if ("networkPriority" in encoding) encoding.networkPriority = "high";
    }
    params.degradationPreference = budget.degradationPreference;
    if (!isCurrent()) return false;
    await sender.setParameters(params);
    return true;
  } catch {
    return false;
  }
}

const CODEC_PRIORITY = {
  "video/h264": 0,
  "video/av1": 1,
  "video/vp9": 2,
  "video/vp8": 3,
};

export function preferLowLatencyCodecs(pc, getCapabilities = globalThis.RTCRtpSender?.getCapabilities) {
  if (typeof getCapabilities !== "function" || typeof pc?.getTransceivers !== "function") return "Browser default";
  let caps;
  try {
    caps = getCapabilities("video")?.codecs;
  } catch {
    return "Browser default";
  }
  if (!Array.isArray(caps) || !caps.length) return "Browser default";
  // Keep every codec (including RTX/RED/ULPFEC) so SDP fallback always succeeds.
  const ordered = [...caps].sort((a, b) => {
    const pa = CODEC_PRIORITY[a?.mimeType?.toLowerCase()] ?? 4;
    const pb = CODEC_PRIORITY[b?.mimeType?.toLowerCase()] ?? 4;
    return pa - pb;
  });
  let applied = false;
  for (const transceiver of pc.getTransceivers()) {
    const kind = transceiver?.sender?.track?.kind || transceiver?.receiver?.track?.kind;
    if (kind !== "video" || typeof transceiver.setCodecPreferences !== "function") continue;
    try {
      transceiver.setCodecPreferences(ordered);
      applied = true;
    } catch { /* Keep browser defaults if transceiver rejects codec preferences. */ }
  }
  if (!applied) return "Browser default";
  const top = ordered[0]?.mimeType?.toLowerCase();
  if (top === "video/h264") return "H.264 preferred";
  if (top?.startsWith("video/")) return `${top.slice(6).toUpperCase()} preferred`;
  return "Browser default";
}

export function configureLowLatencyReceiver(receiver, targetMs = 0) {
  if (!receiver || typeof receiver !== "object") return "Browser default";
  const applied = [];
  if ("jitterBufferTarget" in receiver) {
    try {
      receiver.jitterBufferTarget = targetMs;
      applied.push("jitterBufferTarget");
    } catch {}
  }
  if ("playoutDelayHint" in receiver) {
    try {
      receiver.playoutDelayHint = targetMs / 1000;
      applied.push("playoutDelayHint");
    } catch {}
  }
  return applied.length ? `Low-latency (${targetMs} ms via ${applied.join(", ")})` : "Browser default";
}

export function adaptiveJitterTargetMs(stats, currentMs = 0) {
  const v = stats?.video?.inbound;
  const loss = Math.max(stats?.loss ?? -1, v?.loss ?? -1);
  const jitter = v?.jitterMs;
  const freezes = v?.freezeEvents ?? 0;
  const dropPercent = v?.dropPercent;
  if (loss < 0 && jitter == null && !freezes && dropPercent == null) return currentMs;
  if (loss >= 5 || (jitter != null && jitter >= 40) || freezes > 0 || (dropPercent != null && dropPercent >= 10)) {
    return 100;
  }
  if (loss >= 2 || (jitter != null && jitter >= 20)) {
    return 40;
  }
  if ((loss < 0 || loss < 1) && (jitter == null || jitter < 12) && !freezes && (dropPercent == null || dropPercent < 2)) {
    return currentMs >= 100 ? 40 : 0;
  }
  return currentMs;
}
