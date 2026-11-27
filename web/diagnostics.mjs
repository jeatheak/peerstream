const number = (value) => (Number.isFinite(value) ? value : null);
const milliseconds = (value) =>
  Number.isFinite(value) ? Math.round(value * 1000) : null;

export function connectionQuality(rtt, loss) {
  if (!Number.isFinite(rtt) || !Number.isFinite(loss)) return "Unavailable";
  if (rtt <= 20 && loss < 1) return "Excellent";
  if (rtt <= 80 && loss < 3) return "Good";
  if (rtt <= 200 && loss < 5) return "Fair";
  return "Poor";
}

// Rates use report timestamps and one small snapshot per active RTP stream.
// First samples, counter resets and missing fields never invent zero rates.
export function analyzeStats(reports, previous = new Map()) {
  const next = new Map();
  const result = { rttMs: null, protocol: null, path: null, candidatePath: null,
    video: {}, audio: {}, quality: "Unavailable", loss: null };
  let pair;
  for (const r of reports.values())
    if (r.type === "transport" && r.selectedCandidatePairId) pair = reports.get(r.selectedCandidatePairId);
  if (!pair) for (const r of reports.values())
    if (r.type === "candidate-pair" && r.state === "succeeded" && (r.nominated || r.selected)) pair = r;
  if (pair) {
    result.rttMs = milliseconds(pair.currentRoundTripTime);
    const local = reports.get(pair.localCandidateId), remote = reports.get(pair.remoteCandidateId);
    if (local && remote) {
      result.candidatePath = local.candidateType && remote.candidateType ? `${local.candidateType} ↔ ${remote.candidateType}` : null;
      result.path = local.candidateType === "host" && remote.candidateType === "host" ? "Direct LAN" : result.candidatePath;
      result.protocol = local.protocol?.toUpperCase() ?? null;
    }
  }
  let lost = 0, received = 0, lossKnown = false;
  for (const r of reports.values()) {
    if (!["inbound-rtp", "outbound-rtp"].includes(r.type) || r.isRemote) continue;
    const kind = r.kind || r.mediaType;
    if (!["audio", "video"].includes(kind)) continue;
    const inbound = r.type === "inbound-rtp", direction = inbound ? "inbound" : "outbound";
    const old = previous.get(r.id), seconds = old ? (r.timestamp - old.timestamp) / 1000 : null;
    const delta = field => old && seconds > 0 && Number.isFinite(r[field]) && Number.isFinite(old[field]) && r[field] >= old[field] ? r[field] - old[field] : null;
    const rate = field => { const d = delta(field); return d == null ? null : Number((d / seconds).toFixed(2)); };
    const codec = reports.get(r.codecId), source = reports.get(r.mediaSourceId), remote = reports.get(r.remoteId);
    const packetsField = inbound ? "packetsReceived" : "packetsSent", bytesField = inbound ? "bytesReceived" : "bytesSent";
    const decoded = delta("framesDecoded"), receivedFrames = delta("framesReceived"), dropped = delta("framesDropped");
    const decodeTime = delta("totalDecodeTime");
    const arrivalGap = receivedFrames === 0 ? (old?.arrivalGapSeconds || 0) + seconds : receivedFrames == null ? null : 0;
    const decodeGap = decoded === 0 ? (old?.decodeGapSeconds || 0) + seconds : decoded == null ? null : 0;
    const m = {
      codec: codec?.mimeType || null, sampleRate: number(codec?.clockRate),
      packets: number(r[packetsField]), bytes: number(r[bytesField]),
      packetsDelta: delta(packetsField), bitrate: rate(bytesField) == null ? null : Math.round(rate(bytesField) * 8),
      jitterMs: Number.isFinite(r.jitter) ? Number((r.jitter * 1000).toFixed(2)) : null,
      frames: number(inbound ? r.framesDecoded : r.framesEncoded), fps: number(r.framesPerSecond),
      captureFps: number(source?.framesPerSecond), captureResolution: source?.width && source?.height ? `${source.width}×${source.height}` : null,
      sentFps: rate("framesSent"), encodedFps: rate("framesEncoded") ?? (!inbound ? number(r.framesPerSecond) : null),
      receivedFps: rate("framesReceived"), decodedFps: rate("framesDecoded") ?? (inbound ? number(r.framesPerSecond) : null),
      resolution: r.frameWidth && r.frameHeight ? `${r.frameWidth}×${r.frameHeight}` : null,
      framesDropped: dropped, dropRate: rate("framesDropped"),
      dropPercent: dropped != null && receivedFrames > 0 ? Number((100 * dropped / receivedFrames).toFixed(2)) : null,
      freezeEvents: delta("freezeCount"), freezeDurationMs: milliseconds(delta("totalFreezesDuration")),
      totalFreezes: number(r.freezeCount), totalFreezeDurationMs: milliseconds(r.totalFreezesDuration),
      keyframes: delta(inbound ? "keyFramesDecoded" : "keyFramesEncoded"),
      jitterBufferMs: delta("jitterBufferDelay") != null && delta("jitterBufferEmittedCount") > 0
        ? Number((1000 * delta("jitterBufferDelay") / delta("jitterBufferEmittedCount")).toFixed(2)) : null,
      processingMs: delta("totalProcessingDelay") != null && decoded > 0
        ? Number((1000 * delta("totalProcessingDelay") / decoded).toFixed(2)) : null,
      decodeMs: decodeTime != null && decoded > 0 ? Number((1000 * decodeTime / decoded).toFixed(2)) : null,
      arrivalGapSeconds: arrivalGap, decodeGapSeconds: decodeGap,
      limitation: ["none", "cpu", "bandwidth", "other"].includes(r.qualityLimitationReason) ? r.qualityLimitationReason : null,
      targetBitrate: number(r.targetBitrate), loss: null, lostPackets: null,
    };
    if (inbound) {
      const dl = delta("packetsLost"), dr = delta("packetsReceived");
      if (dl != null && dr != null && dl + dr > 0) {
        m.loss = Number((100 * dl / (dl + dr)).toFixed(2)); m.lostPackets = dl;
        lost += dl; received += dr; lossKnown = true;
      }
    } else if (remote) {
      // RTCP fractionLost describes the remote reporting interval, not the local poll.
      m.loss = Number.isFinite(remote.fractionLost) ? Number((100 * remote.fractionLost).toFixed(2)) : null;
      m.jitterMs = Number.isFinite(remote.jitter) ? Number((remote.jitter * 1000).toFixed(2)) : null;
      m.remoteRttMs = milliseconds(remote.roundTripTime);
    }
    const fields = ["timestamp", "packetsLost", "packetsReceived", "packetsSent", "bytesReceived", "bytesSent", "framesSent", "framesEncoded", "framesReceived", "framesDecoded", "framesDropped", "freezeCount", "totalFreezesDuration", "keyFramesDecoded", "keyFramesEncoded", "totalDecodeTime", "jitterBufferDelay", "jitterBufferEmittedCount", "totalProcessingDelay"];
    next.set(r.id, Object.fromEntries(fields.map(key => [key, r[key]])));
    Object.assign(next.get(r.id), { arrivalGapSeconds: arrivalGap, decodeGapSeconds: decodeGap });
    const existing = result[kind][direction];
    if (!existing || (m.packets ?? -1) > (existing.packets ?? -1)) result[kind][direction] = m;
  }
  if (lossKnown) result.loss = Number((100 * lost / (lost + received)).toFixed(2));
  result.quality = connectionQuality(result.rttMs, result.loss);
  result.resolution = result.video.inbound?.resolution ?? null;
  result.fps = result.video.inbound?.decodedFps ?? null;
  return { stats: result, previous: next };
}

// Shared allowlist for Doctor and copied reports. No addresses, SDP or candidates.
export function performanceRows(stats) {
  const out = stats?.video?.outbound, v = stats?.video?.inbound;
  return [
    ["Network", [
      ["WebRTC RTT", stats?.rttMs, " ms"], ["Video jitter", v?.jitterMs, " ms"],
      ["Video packet loss", v?.loss, "%"], ["Video packets lost (interval)", v?.lostPackets, ""],
    ]],
    ["Video send", [
      ["Resolution", out?.resolution, ""], ["Capture resolution", out?.captureResolution, ""],
      ["Capture", out?.captureFps, " fps"], ["Encoded", out?.encodedFps, " fps"], ["Sent", out?.sentFps, " fps"],
      ["Limitation", out?.limitation, ""], ["Target bitrate (browser)", out?.targetBitrate == null ? null : (out.targetBitrate / 1e6).toFixed(2), " Mbps"],
      ["Actual bitrate", out?.bitrate == null ? null : (out.bitrate / 1e6).toFixed(2), " Mbps"],
      ["Remote packet loss (RTCP)", out?.loss, "%"], ["Remote RTT (RTCP)", out?.remoteRttMs, " ms"], ["Keyframes (interval)", out?.keyframes, ""],
    ]],
    ["Video receive", [
      ["Resolution", v?.resolution, ""], ["Received", v?.receivedFps, " fps"], ["Decoded", v?.decodedFps, " fps"],
      ["Rendered", v?.renderedFps, " fps"], ["Decode time/frame", v?.decodeMs, " ms"],
      ["Jitter-buffer delay", v?.jitterBufferMs, " ms"], ["Receiver processing delay", v?.processingMs, " ms"],
      ["Frames dropped (interval)", v?.framesDropped, ""], ["Frame-drop rate", v?.dropRate, " /s"],
      ["Display drops (interval)", v?.displayDrops, ""], ["Freeze events (interval)", v?.freezeEvents, ""],
      ["Freeze duration (interval)", v?.freezeDurationMs, " ms"], ["Total freeze events", v?.totalFreezes, ""],
      ["Total freeze duration", v?.totalFreezeDurationMs, " ms"], ["Frame arrival gap", v?.arrivalGapSeconds, " s"],
      ["Decode gap", v?.decodeGapSeconds, " s"], ["Keyframes (interval)", v?.keyframes, ""],
      ["Actual bitrate", v?.bitrate == null ? null : (v.bitrate / 1e6).toFixed(2), " Mbps"],
    ]],
    ["Audio", [
      ["Packet loss", stats?.audio?.inbound?.loss, "%"], ["Jitter", stats?.audio?.inbound?.jitterMs, " ms"],
      ["Jitter-buffer delay", stats?.audio?.inbound?.jitterBufferMs, " ms"],
      ["Remote packet loss (RTCP)", stats?.audio?.outbound?.loss, "%"],
      ["Receive bitrate", stats?.audio?.inbound?.bitrate == null ? null : (stats.audio.inbound.bitrate / 1000).toFixed(1), " kbps"],
      ["Send bitrate", stats?.audio?.outbound?.bitrate == null ? null : (stats.audio.outbound.bitrate / 1000).toFixed(1), " kbps"],
    ]],
  ];
}

export function stages(observed) {
  const o = observed;
  const rows = [
    {
      name: "Local application",
      status:
        o.localOK === true ? "pass" : o.localOK === false ? "fail" : "pending",
      text:
        o.localOK === true
          ? "Reachable"
          : o.localOK === false
            ? "Local server unreachable"
            : "Not checked",
    },
    {
      name: "Configuration",
      status:
        o.configValid === true
          ? "pass"
          : o.configValid === false
            ? "fail"
            : "pending",
      text:
        o.configValid === true
          ? "Valid"
          : o.configValid === false
            ? "Safe defaults in use; review Settings"
            : "Not checked",
    },
    {
      name: "Browser",
      status: o.browserSupported ? "pass" : "fail",
      text: o.browserSupported
        ? "WebRTC and capture supported"
        : "Required browser features unavailable",
    },
    {
      name: "Peer signaling",
      status:
        o.peerReachable === true
          ? "pass"
          : o.peerReachable === false
            ? "fail"
            : "pending",
      text:
        o.peerReachable === true
          ? "Reachable"
          : o.peerReachable === false
            ? "Peer signaling port unreachable"
            : "Not tested",
    },
    {
      name: "Pairing",
      status:
        o.pairing === "paired"
          ? "pass"
          : o.pairing === "failed"
            ? "fail"
            : "pending",
      text:
        o.pairing === "paired"
          ? "Peer paired"
          : o.pairing === "failed"
            ? "Pairing rejected"
            : "Not paired",
    },
    {
      name: "SDP exchange",
      status:
        o.sdp === "complete" ? "pass" : o.sdp === "failed" ? "fail" : "pending",
      text:
        o.sdp === "complete"
          ? "Offer and answer exchanged"
          : o.sdp === "failed"
            ? "Negotiation failed"
            : "Not complete",
    },
    {
      name: "ICE gathering",
      status: o.gathering === "complete" ? "pass" : "pending",
      text: o.gathering || "Not started",
    },
    {
      name: "Direct connection",
      status: ["connected", "completed"].includes(o.ice)
        ? "pass"
        : o.ice === "failed"
          ? "fail"
          : "pending",
      text: o.ice || "Not started",
    },
    {
      name: "Data channel",
      status: o.dataChannel === "open" ? "pass" : "pending",
      text: o.dataChannel || "Not tested",
    },
  ];
  rows.splice(3, 0, {
    name: "Media access",
    status:
      o.mediaCapture === "available"
        ? "pass"
        : o.mediaCapture === "failed"
          ? "fail"
          : "pending",
    text:
      o.mediaCapture === "available"
        ? "Camera and microphone access succeeded"
        : o.mediaCapture === "failed"
          ? "Camera or microphone access failed"
          : "Permission not requested",
  });
  for (const [name, value] of [
    ["Video reception", o.videoReceived],
    ["Audio reception", o.audioReceived],
  ]) {
    rows.push({
      name,
      status: value === true ? "pass" : value === false ? "fail" : "pending",
      text:
        value === true
          ? "Received"
          : value === false
            ? "No received media observed; check peer capture and mute controls"
            : "Not measured",
    });
  }
  const firstFailure = rows.find((row) => row.status === "fail");
  return {
    rows,
    firstFailure,
    health: firstFailure
      ? "Needs attention"
      : rows.every((row) => row.status === "pass")
        ? "Healthy"
        : "Checks pending",
  };
}

export function diagnosticReport({
  version,
  os,
  browser,
  role,
  peer,
  observed,
  stats,
  devices,
  timings = {},
}) {
  const optional = (v) =>
    v === null || v === undefined ? "Unavailable" : String(v);
  const lines = [
    `PeerStream ${version}`,
    `OS: ${os}`,
    `Browser: ${browser}`,
    `Role: ${role}`,
    "",
  ];
  for (const r of stages(observed).rows) lines.push(`${r.name}: ${r.text}`);
  lines.push(
    `Camera: ${devices.camera}`,
    `Microphone: ${devices.microphone}`,
    "",
    `Peer: ${peer || "Unavailable"}`,
    `Signaling RTT: ${optional(observed.signalingRtt)} ms`,
    `Connection path: ${optional(stats?.path)}`,
    `Candidate path: ${optional(stats?.candidatePath)}`,
    `Protocol: ${optional(stats?.protocol)}`,
    `WebRTC RTT: ${optional(stats?.rttMs)} ms`,
    `Data-channel RTT: ${optional(observed.dataRtt)} ms`,
    `Network RTT/loss assessment: ${stats?.quality || "Unavailable"}`,
  );
  lines.push(`Media health: ${optional(stats?.health?.join(", "))}`);
  for (const [section, rows] of performanceRows(stats)) {
    lines.push("", `${section}:`);
    for (const [label, value, unit] of rows) lines.push(`  ${label}: ${optional(value)}${value == null ? "" : unit}`);
  }
  for (const kind of ["video", "audio"]) for (const direction of ["inbound", "outbound"])
    lines.push(`${kind} ${direction} codec: ${optional(stats?.[kind]?.[direction]?.codec)}`);
  for (const key of ["startupToUiMs", "uiReadyMs", "connectToSignalingMs", "signalingToIceMs", "iceToAudioMs", "iceToVideoMs"])
    lines.push(`${key}: ${optional(timings[key])}${timings[key] == null ? "" : " ms"}`);
  // Only the deliberately selected fields above are exported. Credentials, SDP,
  // arbitrary browser errors, and full candidate objects are never serialized.
  return lines.join("\n");
}
