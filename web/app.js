import { analyzeStats, stages, diagnosticReport, performanceRows } from "./diagnostics.mjs";
import {
  captureFailure,
  testCaptureDevices,
  mediaPermissions,
} from "./media.mjs";
import {
  POLICY,
  CAMERA_TIERS,
  SCREEN_SHARE_PROFILE,
  cameraTierForQuality,
  QualityController,
  applyCameraTier,
  applyScreenShareProfile,
  preferLowLatencyCodecs,
  configureLowLatencyReceiver,
  adaptiveJitterTargetMs,
  mediaHealth,
  prioritizeAudio,
} from "./performance.mjs";
import { RecoveryController } from "./recovery.mjs";
import { ScreenShare } from "./sharing.mjs";
import { LatencyLog } from "./latency.mjs";
import { SpeedTest } from "./speedtest.mjs";
import { PeerTools, videoPoint, validInput, wheelDelta } from "./tools.mjs";
import { GroupMesh } from "./group.mjs";
import { renderChangelog } from "./changelog.mjs";
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const app = $("#app");
  const SIGNAL_WARNING_DELAY_MS = 5000;
  const HOST_DRAIN_MS = 600;
  const APPLIANCE_DRAIN_MS = 1500;
  const state = {
    phase: "idle",
    ownsSession: false,
    rehosting: false,
    disablePairing: false,
    requestId: "",
    commandAbort: null,
    recovery: null,
    setupTimer: null,
    discovered: [],
    discoveryStatus: "Searching for PeerStream hosts…",
    discoveryBusy: false,
    signalingOffline: false,
    signalingWarning: false,
    signalingWarningTimer: null,
    statsPrevious: new Map(),
    lastSignalingAt: 0,
    observed: {
      localOK: null,
      configValid: null,
      browserSupported: Boolean(
        window.isSecureContext &&
          window.RTCPeerConnection &&
          navigator.mediaDevices?.getUserMedia &&
          window.AbortController,
      ),
      peerReachable: null,
      pairing: "idle",
      sdp: "pending",
      gathering: null,
      ice: null,
      dataChannel: null,
      dataRtt: null,
      signalingRtt: null,
    },
    view: "home",
    settings: null,
    session: null,
    warning: "",
    error: "",
    generation: 0,
    since: 0,
    pc: null,
    localStream: null,
    sharing: null,
    tools: null,
    nativeControl: false,
    clipboardOpen: false,
    clipboardDraft: "",
    latency: new LatencyLog(),
    remoteStream: null,
    remoteName: "Peer",
    micOn: true,
    camOn: true,
    iceRestarted: false,
    recoveryTimer: null,
    stats: null,
    doctorFrom: "home",
    settingsFrom: "home",
    connectedAt: 0,
    qualityController: null,
    statsTimer: null,
    statsBusy: null,
    technicalOpen: false,
    latencyOpen: false,
    debugOpen: false,
    timings: {},
    frameSample: null,
    renderedFrames: null,
    offerOperation: 0,
    pollAbort: null,
    signalsGeneration: 0,
    pendingCandidates: [],
    signalingRtt: null,
    mediaError: "",
    mediaErrorCode: "",
    mediaTesting: false,
    mediaTests: {},
    permissions: {},
    deviceInfo: { camera: "Unknown", microphone: "Unknown" },
    lastPeer: null,
    pipHidden: false,
    videoFit: "contain",
    stageIdle: false,
    stageIdleTimer: null,
    wakeLock: null,
    wakeLockActive: false,
    discoveryLockedOff: false,
    speedTest: null,
    speedTestProgress: "",
    speedTestResult: null,
    speedTestOpen: false,
    guestMode: false,
    guestInfo: null,
    guestToken: "",
    guestReconnectToken: "",
    allowBrowserGuest: true,
    watchOnly: false,
    pendingJoinRequest: null,
    requestingApproval: false,
    videoLayout: "pip",
    guestAutoReconnecting: false,
    guestAutoReconnectTimer: null,
    autoplayMuted: false,
    groupMode: false,
    lobbyOnly: false,
    lobbyPeers: [],
    groupMesh: null,
    focusedPeerId: "",
    lowLatency: { codecPreference: null, receiverBuffer: null, videoProfile: null, jitterTargetMs: 0 },
  };
  const escapeHTML = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const status = (message) => {
    const t = $("#toast");
    t.textContent = message;
    t.classList.add("show");
    clearTimeout(status.timer);
    status.timer = setTimeout(() => t.classList.remove("show"), 3300);
  };
  async function api(path, body, method = "POST", signal) {
    const options = { method, signal, headers: { "X-PeerStream": "1" } };
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    const response = await fetch("/api/v1/" + path, options);
    let data;
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    if (!response.ok) throw Error(data.error || "Request failed.");
    return data;
  }
  const GUEST_SETTINGS_KEY = "peerstream.guest.v1";
  const GUEST_RECONNECT_KEY = "peerstream.guest.reconnect.v1";
  const GUEST_AUTORECONNECT_KEY = "peerstream.guest.autoreconnect.v1";
  const GUEST_INSTANCE_KEY = "peerstream.guest.instance.v1";
  const GUEST_TAB_NAME_KEY = "peerstream.guest.tabname.v1";
  function getGuestInstanceId() {
    try {
      let id = (sessionStorage.getItem(GUEST_INSTANCE_KEY) || "").trim();
      if (!id) {
        id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random().toString(16).slice(2);
        sessionStorage.setItem(GUEST_INSTANCE_KEY, id.slice(0, 64));
      }
      return id.slice(0, 64);
    } catch { return ""; }
  }
  function setGuestAutoReconnectSession(active) {
    try {
      if (active) sessionStorage.setItem(GUEST_AUTORECONNECT_KEY, "1");
      else sessionStorage.removeItem(GUEST_AUTORECONNECT_KEY);
    } catch {}
  }
  function stopGuestAutoReconnect(clearSession = false) {
    state.guestAutoReconnecting = false;
    clearTimeout(state.guestAutoReconnectTimer);
    state.guestAutoReconnectTimer = null;
    if (clearSession) setGuestAutoReconnectSession(false);
  }
  function scheduleGuestAutoReconnect(deadline = Date.now() + 25000) {
    clearTimeout(state.guestAutoReconnectTimer);
    state.guestAutoReconnectTimer = null;
    if (!state.guestMode || !state.guestAutoReconnecting || !state.guestReconnectToken || state.phase !== "idle") return;
    state.guestAutoReconnectTimer = setTimeout(async () => {
      state.guestAutoReconnectTimer = null;
      if (!state.guestMode || !state.guestAutoReconnecting || !state.guestReconnectToken || state.phase !== "idle") return;
      try {
        const info = await lanApi("guest-info", undefined, "GET");
        state.guestInfo = info;
        if (info.waiting) {
          state.guestAutoReconnecting = false;
          await join(location.host, "", state.guestReconnectToken);
          return;
        }
      } catch {}
      if (Date.now() < deadline && state.guestAutoReconnecting && state.phase === "idle") {
        scheduleGuestAutoReconnect(deadline);
      } else {
        stopGuestAutoReconnect(false);
        render();
      }
    }, 700);
  }
  function loadGuestReconnectToken() {
    try {
      const tabToken = (sessionStorage.getItem(GUEST_RECONNECT_KEY) || "").trim();
      if (/^[0-9a-f]{32,128}$/i.test(tabToken)) return tabToken;
      const token = (localStorage.getItem(GUEST_RECONNECT_KEY) || "").trim();
      return /^[0-9a-f]{32,128}$/i.test(token) ? token : "";
    } catch { return ""; }
  }
  function saveGuestReconnectToken(token) {
    try {
      const cleaned = String(token || "").trim();
      if (cleaned) {
        sessionStorage.setItem(GUEST_RECONNECT_KEY, cleaned);
        localStorage.setItem(GUEST_RECONNECT_KEY, cleaned);
      } else {
        sessionStorage.removeItem(GUEST_RECONNECT_KEY);
        localStorage.removeItem(GUEST_RECONNECT_KEY);
      }
    } catch {}
  }
  function clearGuestReconnectToken() {
    state.guestReconnectToken = "";
    try { sessionStorage.removeItem(GUEST_RECONNECT_KEY); } catch {}
    try { localStorage.removeItem(GUEST_RECONNECT_KEY); } catch {}
  }
  function defaultGuestSettings() {
    return {
      deviceName: "Browser guest",
      quality: "automatic",
      reconnectGraceSeconds: 30,
      reconnectIndefinitely: false,
      autoReconnect: true,
      watchOnly: false,
      cameraId: "",
      microphoneId: "",
      speakerId: "",
    };
  }
  function loadGuestSettings() {
    const base = defaultGuestSettings();
    try {
      const raw = localStorage.getItem(GUEST_SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.deviceName === "string" && parsed.deviceName.trim()) base.deviceName = parsed.deviceName.trim().slice(0, 60);
          if (["automatic", "low", "medium", "high"].includes(parsed.quality)) base.quality = parsed.quality;
          if (Number.isInteger(parsed.reconnectGraceSeconds) && parsed.reconnectGraceSeconds >= 5 && parsed.reconnectGraceSeconds <= 300) base.reconnectGraceSeconds = parsed.reconnectGraceSeconds;
          base.reconnectIndefinitely = Boolean(parsed.reconnectIndefinitely);
          if (typeof parsed.autoReconnect === "boolean") base.autoReconnect = parsed.autoReconnect;
          base.watchOnly = Boolean(parsed.watchOnly);
          for (const k of ["cameraId", "microphoneId", "speakerId"]) if (typeof parsed[k] === "string") base[k] = parsed[k].slice(0, 512);
        }
      }
      const tabName = (sessionStorage.getItem(GUEST_TAB_NAME_KEY) || "").trim();
      if (tabName) base.deviceName = tabName.slice(0, 60);
    } catch {}
    return base;
  }
  function saveGuestSettings(s) {
    try {
      const tabName = String(s.deviceName || "").trim().slice(0, 60);
      if (tabName) sessionStorage.setItem(GUEST_TAB_NAME_KEY, tabName);
      localStorage.setItem(GUEST_SETTINGS_KEY, JSON.stringify({
        deviceName: s.deviceName,
        quality: s.quality,
        reconnectGraceSeconds: s.reconnectGraceSeconds,
        reconnectIndefinitely: Boolean(s.reconnectIndefinitely),
        autoReconnect: s.autoReconnect !== false,
        watchOnly: Boolean(s.watchOnly),
        cameraId: s.cameraId || "",
        microphoneId: s.microphoneId || "",
        speakerId: s.speakerId || "",
      }));
    } catch {}
  }
  async function lanApi(path, body, method = "POST", signal, bearer = "") {
    const options = { method, signal, headers: {} };
    if (bearer) options.headers.Authorization = "Bearer " + bearer;
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    const response = await fetch("/lan/v1/" + path, options);
    let data;
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) {
      const err = Error(data.error || "Request failed.");
      err.status = response.status;
      throw err;
    }
    return data;
  }
  function setView(v) {
    state.view = v;
    render();
  }
  const transitions = {
    idle: ["hosting", "joining"],
    hosting: ["pairing", "interrupted"],
    joining: ["pairing", "interrupted"],
    pairing: ["negotiating", "interrupted"],
    negotiating: ["connected", "waiting_reconnect", "reconnecting", "interrupted"],
    connected: ["waiting_reconnect", "reconnecting", "interrupted"],
    waiting_reconnect: ["connected", "reconnecting", "interrupted"],
    reconnecting: ["connected", "interrupted"],
    interrupted: [
      "negotiating",
      "reconnecting",
      "waiting_reconnect",
      "connected",
      "hosting",
      "joining",
    ],
  };
  function underlyingView() {
    return state.phase === "idle"
      ? (state.rehosting ? "rehosting" : "home")
      : state.phase === "hosting" && state.session && !state.session.connected
        ? "waiting"
        : state.phase === "connected" || (state.pc && state.connectedAt && ["waiting_reconnect", "reconnecting", "interrupted"].includes(state.phase))
          ? "call"
          : state.phase === "interrupted"
            ? "interrupted"
            : "connecting";
  }
  function setPhase(phase) {
    if (
      phase !== state.phase &&
      phase !== "idle" &&
      !transitions[state.phase]?.includes(phase)
    )
      return false;
    state.phase = phase;
    if (!["doctor", "settings"].includes(state.view))
      state.view = underlyingView();
    render();
    return true;
  }
  function rememberedPeerFor(address) {
    return address ? state.settings?.peers?.find(p => p.role === "client" && p.token && p.address === address) || null : null;
  }
  function errorBox() {
    if (!state.error) return "";
    const saved = state.view === "home" && state.lastPeer ? rememberedPeerFor(state.lastPeer.address) : null;
    const rejoin = saved ? `<button class="text-button" data-action="rejoin-host">Reconnect to ${escapeHTML(saved.name || saved.address)}</button> ` : "";
    return `<div class="error" role="alert">${escapeHTML(state.error)} ${rejoin}<button class="text-button" data-action="doctor">Connection Doctor</button></div>`;
  }
  function back() {
    return '<button class="back" data-action="back">← Back</button>';
  }
  function discoveryActive() {
    return !state.guestMode && Boolean(state.settings?.discoveryEnabled && !state.settings?.startWithoutDiscovery && !state.discoveryLockedOff);
  }
  function discoveredHosts() {
    if (!discoveryActive()) return "";
    return `<section class="discovery-panel"><div class="section-label">AVAILABLE PEERSTREAM HOSTS</div>${state.discovered.length ? state.discovered.map(h => `<button class="secondary discovered-host" data-action="discovered" data-address="${escapeHTML(h.address)}"><span class="live-dot" aria-hidden="true"></span><strong>${escapeHTML(h.name)}</strong><span>${escapeHTML(h.address)}</span><span>Choose host →</span></button>`).join("") : `<p class="help">${escapeHTML(state.discoveryStatus)}. You can also enter an address manually.</p>`}</section>`;
  }
  async function refreshDiscovery() {
    if (!discoveryActive() || state.discoveryBusy || !["home", "join", "waiting"].includes(state.view)) return;
    const gen = state.generation;
    state.discoveryBusy = true;
    try {
      const data = await api("discovery", undefined, "GET");
      if (gen !== state.generation || !discoveryActive()) return;
      state.discovered = data.hosts || [];
      state.discoveryStatus = data.status || "Discovery unavailable";
      const list = $("#discoveryHosts");
      if (list) list.innerHTML = discoveredHosts();
      if ($("#discoveryStatus")) $("#discoveryStatus").textContent = state.discoveryStatus;
    } catch {
      if (gen === state.generation) {
        state.discoveryStatus = "Discovery unavailable";
        const list = $("#discoveryHosts");
        if (list) list.innerHTML = discoveredHosts();
      }
    } finally { state.discoveryBusy = false; }
  }
  function renderGuestJoin() {
    const info = state.guestInfo || {};
    const s = state.settings || defaultGuestSettings();
    const waiting = info.waiting !== false;
    const savedToken = state.guestReconnectToken;
    const autoBox = state.guestAutoReconnecting
      ? '<div class="guest-reconnect-box" role="status"><div class="status-line"><span class="spinner"></span><span>Reconnecting automatically once host is ready…</span></div><div class="inline-actions"><button class="secondary" type="button" data-action="cancel-auto-reconnect">Cancel</button></div></div>'
      : "";
    const reconnectBox = savedToken && !state.guestAutoReconnecting
      ? `<div class="guest-reconnect-box"><p class="approval-title">Saved device credential found for <strong>${escapeHTML(info.hostName || "this host")}</strong>.</p><div class="inline-actions"><button class="primary" type="button" data-action="guest-reconnect"${waiting ? "" : " disabled"}>Reconnect without code →</button><button class="secondary" type="button" data-action="guest-forget">Forget saved device</button></div></div>`
      : "";
    const codeSection = info.pairingRequired === false
      ? '<p class="warning">No pairing code required by this host.</p>'
      : `<label class="field">Pairing code<input id="codeInput" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required placeholder="483291" value="${escapeHTML(state.joinCode || "")}"><span class="help">Enter the six-digit code, or request approval from the host below.</span></label>`;
    const groupNote = info.groupMode
      ? ` · Group call (${info.lobbyOnly ? info.peerCount || 0 : info.peerCount || 1} / ${info.maxParticipants || 6} participants${info.lobbyOnly ? ", host not in call" : ""})`
      : "";
    return `<div class="narrow workspace"><div class="page-intro"><p class="eyebrow">BROWSER GUEST ACCESS</p><h1>${escapeHTML(info.hostName || "PeerStream Host")}</h1><p class="lead">${waiting ? "This host is waiting for you over direct HTTPS. Stream webcam &amp; audio or use Watch-only mode." : "Host is currently busy or finishing setup. This page checks automatically every few seconds."}</p><p class="help">Origin: <code>${escapeHTML(location.host)}</code>${info.certFingerprint ? ` · TLS SHA-256: <code>${escapeHTML(info.certFingerprint.slice(0, 23))}…</code>` : ""}</p></div><div class="page-content">${errorBox()}<form id="guestJoinForm" class="panel"><div class="status-line" role="status"><span class="${waiting ? "pulse" : "stage-dot bad"}"></span><span>${waiting ? `Ready to connect${escapeHTML(groupNote)} (webcam &amp; microphone enabled by default)` : "Host not waiting"}</span></div>${autoBox}${reconnectBox}<label class="field relay-field">Your name<input id="guestNameInput" maxlength="60" required value="${escapeHTML(s.deviceName || "Browser guest")}"></label>${codeSection}<label class="toggle-row compact-toggle"><input type="checkbox" id="guestWatchOnly" ${state.watchOnly ? "checked" : ""}>Watch-only mode (optional — skip webcam &amp; microphone)</label><label class="toggle-row compact-toggle"><input type="checkbox" id="guestAutoReconnect" ${s.autoReconnect !== false ? "checked" : ""}>Auto-reconnect after page refresh</label><label class="toggle-row compact-toggle"><input type="checkbox" id="guestReconnectIndefinitely" ${s.reconnectIndefinitely ? "checked" : ""}>Keep reconnecting indefinitely during outages</label><div class="inline-actions"><button class="${savedToken ? "secondary" : "primary"}" type="submit">${info.pairingRequired === false ? "Connect (no code required) →" : "Connect with code →"}</button>${info.pairingRequired !== false ? '<button class="secondary" type="button" data-action="guest-request-approval">Request host approval (no code)</button>' : ""}<button class="secondary" type="button" data-action="refresh-guest">Refresh status</button></div></form></div></div>`;
  }
  function renderHome() {
    if (state.guestMode) return renderGuestJoin();
    const peers = state.settings?.peers || [];
    const recent = peers.length
      ? `<div class="recent-wrap"><div class="section-label">RECENT</div><button class="card recent-card" data-action="recent" data-index="0"><span class="icon-circle">${monitorIcon()}</span><span class="recent-main"><span class="recent-name">${escapeHTML(peers[0].name || "Recent peer")}</span><span class="recent-note">${peers[0].role === "host" ? "Last connected as host" : peers[0].token ? escapeHTML(peers[0].address) + " · Saved peer · One-click reconnect" : escapeHTML(peers[0].address) + " · Previously connected"}</span></span><span class="primary">${peers[0].role !== "host" && peers[0].token ? "Reconnect →" : "Connect →"}</span></button></div>`
      : "";
    return `<div class="hero"><p class="eyebrow">YOUR PEOPLE. ON YOUR NETWORK.</p><h1>Connect directly.<br>Feel closer.</h1><p class="lead">High-quality video and audio over your LAN. No accounts. No cloud. Just your people.</p></div>${state.warning ? `<div class="warning">${escapeHTML(state.warning)}</div>` : ""}${errorBox()}${recent}<div class="${recent ? "section-label" : ""}">${recent ? "OTHER WAYS TO CONNECT" : ""}</div><div class="grid"><button class="card action-card" data-action="start"><span class="icon-circle">＋</span><span class="card-title">Start new session</span><span class="card-copy">Choose how peers can join your session.</span></button><button class="card action-card" data-action="join"><span class="icon-circle">↗</span><span class="card-title">Join session</span><span class="card-copy">Enter a host address and pairing code.</span></button></div><div id="discoveryHosts">${discoveredHosts()}</div>`;
  }
  function renderHostSetup() {
    const modeNote = !discoveryActive() ? '<p class="help">Network discovery is off (manual address / corporate mode). Share your host address and code directly.</p>' : "";
    const requireChecked = state.disablePairing ? "" : "checked";
    return `<div class="narrow workspace">${back()}<div class="page-intro"><p class="eyebrow">START A SESSION</p><h1>How should peers join?</h1><p class="lead">Choose whether this session requires a pairing code.</p></div><div class="page-content">${errorBox()}<form id="hostForm" class="panel"><label class="toggle-row compact-toggle"><input type="checkbox" name="requirePairing" ${requireChecked}>Require a pairing code</label><p class="help">With the code disabled, anyone who can reach the host address can join. This choice also applies when returning to waiting after a call.</p><label class="toggle-row compact-toggle"><input type="checkbox" name="allowBrowserGuest" ${state.allowBrowserGuest ? "checked" : ""}>Allow browser-only guests (HTTPS)</label><p class="help">Opens a temporary HTTPS link on your LAN so another computer (such as a corporate laptop) can join using only Edge or Chrome.</p><label class="toggle-row compact-toggle"><input type="checkbox" name="groupMode" ${state.groupMode ? "checked" : ""}>Allow multiple participants (group call, up to 6)</label><p class="help">Uses direct LAN mesh WebRTC (best for 2–6 people, or more watch-only viewers). Remote screen control and appliance relay are disabled in group calls.</p><label class="toggle-row compact-toggle"><input type="checkbox" name="lobbyOnly" ${state.lobbyOnly ? "checked" : ""}>Host the lobby only (do not join the call)</label><p class="help">This computer only admits participants and relays signaling. It sends no camera or microphone and receives no media; up to six participants call each other directly. Implies a group call.</p>${modeNote}<button class="primary" type="submit">Start hosting</button></form></div></div>`;
  }
  function renderJoin() {
    const savedPeer = rememberedPeerFor(state.joinAddress || "");
    return `<div class="narrow workspace">${back()}<div class="page-intro"><p class="eyebrow">CONNECT TO A PEER</p><h1>Join session</h1><p class="lead">Enter the host address and pairing code, or request approval from the host.</p></div><div class="page-content">${errorBox()}<div id="discoveryHosts">${discoveredHosts()}</div><form id="joinForm" class="panel"><label class="field">Host address<input id="hostInput" autocomplete="off" inputmode="url" placeholder="192.168.1.25:47393" required value="${escapeHTML(state.joinAddress || "")}"><span class="help">Use the exact address shown by the host.</span></label><label class="field">Pairing code<input id="codeInput" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="483291" value="${escapeHTML(state.joinCode || "")}"><span class="help">Leave blank if the host disabled the pairing code or when requesting approval.</span></label><label class="toggle-row compact-toggle"><input type="checkbox" name="watchOnly" ${state.watchOnly ? "checked" : ""}>Watch-only (receive video &amp; audio without camera/mic)</label><div class="inline-actions"><button class="primary" type="submit">Connect →</button><button class="secondary" type="button" data-action="request-approval">Request host approval</button>${savedPeer ? '<button class="secondary" type="button" data-action="reconnect-saved">Reconnect without code →</button>' : ""}</div></form></div></div>`;
  }
  function renderWaiting() {
    const s = state.session || {};
    const code = (s.code || "").replace(/^(\d{3})(\d{3})$/, "$1 $2");
    const addresses = s.guestUrl
      ? `<div class="address-grid"><div><div class="section-label">HOST ADDRESS</div><div class="host-address">${escapeHTML(s.address)}</div></div><div><div class="section-label">BROWSER GUEST LINK (HTTPS)</div><div class="host-address">${escapeHTML(s.guestUrl)}</div></div></div>`
      : `<div class="section-label">HOST ADDRESS</div><div class="host-address">${escapeHTML(s.address)}</div>`;
    const copyBtns = `<div class="inline-actions"><button class="secondary" data-action="copy-details">Copy connection details</button>${s.guestUrl ? '<button class="secondary" data-action="copy-guest-url">Copy browser link</button>' : ""}</div>`;
    const req = state.pendingJoinRequest;
    const approvalCard = req
      ? `<div class="approval-card" role="alert"><div class="section-label">CONNECTION REQUEST (NO PIN)</div><p class="approval-title"><strong>${escapeHTML(req.name || "Peer")}</strong>${req.address ? ` (${escapeHTML(req.address)})` : ""} wants to join your session.</p><div class="inline-actions"><button class="primary" type="button" data-action="approve-join" data-request-id="${escapeHTML(req.requestId || "")}">Approve &amp; connect</button><button class="secondary" type="button" data-action="reject-join" data-request-id="${escapeHTML(req.requestId || "")}">Reject</button></div></div>`
      : "";
    return `<div class="narrow workspace">${back()}<div class="page-intro"><p class="eyebrow">SESSION READY</p><h1>Waiting for peer</h1><p class="lead">${s.pairingRequired === false ? "Pairing code is disabled. Anyone who can reach this address can join." : "Share these details with the person joining, or approve incoming requests here."} The waiting session expires in five minutes.</p></div><div class="page-content"><p class="help" id="discoveryStatus">${discoveryActive() ? "Discovery is enabled for this waiting host." : "Discovery is disabled. Share the address and code."}</p>${errorBox()}${approvalCard}<div class="panel">${s.pairingRequired === false ? '<p class="warning">No pairing code required</p>' : `<div class="section-label">PAIRING CODE</div><div class="code" aria-label="Pairing code ${escapeHTML(s.code)}">${escapeHTML(code)}</div>`}${addresses}${copyBtns}<div class="waiting-actions status-line" role="status" aria-live="polite"><span class="pulse"></span><span>Waiting for connection…</span></div></div><div class="waiting-actions"><button class="secondary" data-action="end">Cancel session</button></div></div></div>`;
  }
  function renderConnecting() {
    if (state.view === "rehosting") return `<div class="workspace">${back()}<div class="page-intro"><p class="eyebrow">SESSION COMPLETE</p><h1>Peer left the call</h1><p class="lead">Preparing another waiting session with the same pairing choice.</p></div><div class="page-content panel"><div class="status-line" role="status"><span class="spinner"></span><span>Getting ready to host again…</span></div><div class="waiting-actions"><button class="secondary" data-action="end">Stop hosting</button></div></div></div>`;
    if (state.phase === "joining" && state.requestingApproval) {
      return `<div class="narrow">${back()}<p class="eyebrow">HOST APPROVAL</p><h1>Waiting for host approval…</h1><p class="lead">The host sees a request from ${escapeHTML(state.settings?.deviceName || "Peer")} and can approve or decline your connection.</p>${errorBox()}<div class="panel"><div class="status-line" role="status" aria-live="polite"><span class="spinner"></span><span>Waiting for response (up to 25 s)…</span></div><div class="inline-actions waiting-actions"><button class="secondary" data-action="end">Cancel request</button></div></div></div>`;
    }
    return `<div class="narrow">${back()}<p class="eyebrow">SECURE DIRECT MEDIA</p><h1>${state.view === "interrupted" ? "Connection interrupted" : "Connecting…"}</h1><p class="lead">${state.view === "interrupted" ? "The direct connection stopped responding. You can try once more or end the session." : "Setting up audio and video with " + escapeHTML(state.remoteName) + "."}</p>${recoveryFeedback()}${errorBox()}<div class="panel"><div class="status-line" role="status" aria-live="polite"><span class="spinner"></span><span>${state.view === "interrupted" ? "Waiting for your action" : "Negotiating a direct LAN call"}</span></div><div class="inline-actions waiting-actions">${state.view === "interrupted" && state.pc ? '<button class="primary" data-action="reconnect">Reconnect now</button>' : ""}<button class="secondary" data-action="end">End session</button></div></div></div>`;
  }
  const monitorIcon = () => `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="13" rx="2"/><path d="M8 21h8M12 16v5"/></svg>`;
  const callIcon = (name) => `<img class="symbol" src="/icons/${name}.svg" alt="" aria-hidden="true" width="24" height="24">`;
  function formatDuration(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, "0")}`;
  }
  function stageHudContent() {
    if (state.phase === "waiting_reconnect" || state.phase === "reconnecting") {
      const elapsed = formatDuration(state.recovery?.elapsedSeconds());
      const attempts = state.recovery?.attempts || 0;
      const detail = state.phase === "reconnecting"
        ? `Attempt ${Math.max(1, attempts)} · ${elapsed}`
        : `Retry in ${state.recovery?.remainingSeconds() || 0}s · ${elapsed}`;
      return `<span class="stage-dot warn" aria-hidden="true"></span><strong>RECONNECTING</strong><span>${escapeHTML(detail)}</span>`;
    }
    if (state.phase === "interrupted") {
      return `<span class="stage-dot bad" aria-hidden="true"></span><strong>SIGNAL LOST</strong><span>${escapeHTML(formatDuration(state.recovery?.elapsedSeconds()))}</span>`;
    }
    if (state.pc?.connectionState === "connected") {
      if (isPeerWatchOnly()) {
        const parts = ["Watch-only peer", state.stats?.rttMs != null ? `${state.stats.rttMs} ms` : null].filter(Boolean);
        return `<span class="stage-dot info" aria-hidden="true"></span><strong>LIVE</strong><span>${escapeHTML(parts.join(" · "))}</span>`;
      }
      const q = state.stats?.quality;
      const dotClass = q === "Poor" || q === "Fair" ? "warn" : "live";
      const parts = [state.stats?.resolution, state.stats?.fps != null ? `${Math.round(state.stats.fps)} fps` : null, state.stats?.rttMs != null ? `${state.stats.rttMs} ms` : null].filter(Boolean);
      return `<span class="stage-dot ${dotClass}" aria-hidden="true"></span><strong>LIVE</strong>${parts.length ? `<span>${escapeHTML(parts.join(" · "))}</span>` : ""}`;
    }
    return `<span class="stage-dot info" aria-hidden="true"></span><strong>CONNECTING</strong>`;
  }
  function updateStageHud() {
    const hud = $("#stageHud");
    if (hud) hud.innerHTML = stageHudContent();
    const el = $(".call-status");
    if (el) el.textContent = callStatus();
  }
  function bumpStageActivity() {
    clearTimeout(state.stageIdleTimer);
    state.stageIdleTimer = null;
    if (state.stageIdle) {
      state.stageIdle = false;
      $("#videoStage")?.classList.remove("stage-idle");
    }
    if (document.fullscreenElement?.id === "videoStage" && state.phase === "connected") {
      state.stageIdleTimer = setTimeout(() => {
        state.stageIdleTimer = null;
        if (document.fullscreenElement?.id === "videoStage" && state.phase === "connected") {
          state.stageIdle = true;
          $("#videoStage")?.classList.add("stage-idle");
        }
      }, 3000);
    }
  }
  async function acquireWakeLock() {
    if (state.wakeLock || document.hidden || !navigator.wakeLock?.request) return;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (!state.pc) { void sentinel.release().catch(() => {}); return; }
      state.wakeLock = sentinel;
      state.wakeLockActive = true;
      sentinel.addEventListener("release", () => {
        if (state.wakeLock === sentinel) { state.wakeLock = null; state.wakeLockActive = false; }
      });
    } catch { state.wakeLockActive = false; }
  }
  async function releaseWakeLock() {
    const sentinel = state.wakeLock;
    state.wakeLock = null;
    state.wakeLockActive = false;
    if (sentinel) { try { await sentinel.release(); } catch {} }
  }
  function callStatus() {
    if (state.phase === "waiting_reconnect") return `● Signal interrupted (${formatDuration(state.recovery?.elapsedSeconds())}) · next retry in ${state.recovery?.remainingSeconds() || 0} s`;
    if (state.phase === "reconnecting") return `● Reconnecting (attempt ${Math.max(1, state.recovery?.attempts || 1)})…`;
    if (state.phase === "interrupted") return `● Connection interrupted (${formatDuration(state.recovery?.elapsedSeconds())}) · call kept open`;
    return `● ${state.pc?.connectionState === "connected" ? state.stats?.path || "Direct connection" : "Connecting"}${state.stats?.rttMs != null ? " · " + state.stats.rttMs + " ms" : ""}`;
  }
  function recoveryFeedback() {
    const phase = state.phase;
    const elapsed = formatDuration(state.recovery?.elapsedSeconds());
    if (phase === "waiting_reconnect") {
      const autoNote = state.recovery?.isIndefinite()
        ? "Retrying indefinitely until the wireless link returns."
        : state.recovery?.canAutoRetry()
          ? "Retrying automatically for up to 5 min."
          : "Waiting before automatic reconnect.";
      return `<div class="recovery-banner"><div role="status"><strong>Signal interrupted (${elapsed}). Live call kept open.</strong><span>${autoNote}</span></div><span class="recovery-countdown" aria-live="off">${state.recovery?.remainingSeconds() || 0} s</span><button class="secondary" data-action="reconnect">Reconnect now</button></div>`;
    }
    if (phase === "reconnecting") return `<div class="recovery-banner" role="status"><strong>Reconnecting (attempt ${Math.max(1, state.recovery?.attempts || 1)} · ${elapsed})…</strong><span>Restoring direct wireless stream. Your camera and microphone stay ready.</span></div>`;
    if (phase === "interrupted") {
      const savedPeer = state.session?.role === "client" ? rememberedPeerFor(state.session.address) : null;
      return `<div class="recovery-banner"><div role="status"><strong>Automatic reconnection paused after ${elapsed}.</strong><span>Your call is still open. Retry when the wireless link is back, or end the call.</span></div><div class="inline-actions"><button class="secondary" data-action="reconnect">Reconnect now</button>${savedPeer ? '<button class="secondary" data-action="rejoin-host">Rejoin host</button>' : ""}</div></div>`;
    }
    if (state.signalingWarning) return '<div class="recovery-banner" role="status">Call controls are temporarily unreachable. Audio and video can continue.</div>';
    return "";
  }
  function controlEligible() {
    return state.requestId && state.nativeControl && state.pc?.connectionState === "connected" && state.sharing?.active && !state.sharing.busy && state.sharing.stream.getVideoTracks()[0]?.readyState === "live" && state.sharing.stream.getVideoTracks()[0]?.getSettings().displaySurface === "monitor";
  }
  function clipboardPanel() {
    return `<dialog id="clipboardDialog" class="clipboard-panel" aria-labelledby="clipboardTitle" aria-describedby="clipboardHelp"><div class="clipboard-header"><div><h2 id="clipboardTitle">Peer clipboard</h2><p id="clipboardHelp" class="help">Send text to your peer. Copy received text when you need it.</p></div><button class="secondary" data-action="close-clipboard" aria-label="Close clipboard">Close</button></div><div class="clipboard-grid"><label class="field">Text to send<textarea id="clipboardDraft" maxlength="16000" rows="4" placeholder="Paste or type text here"></textarea><span class="help">Text only · up to 16,000 characters</span></label><label class="field">Received from peer<textarea id="clipboardReceived" rows="4" readonly placeholder="Your peer’s text appears here"></textarea><span class="help" id="clipboardReceipt" role="status">No text received yet</span></label></div><p class="help clipboard-delivery" id="clipboardDelivery" role="status" aria-live="polite"></p><div class="clipboard-actions"><button class="secondary" data-action="read-clipboard">Use my clipboard</button><button class="primary" data-action="send-clipboard">Send text</button><button class="secondary" data-action="copy-clipboard">Copy received text</button></div></dialog>`;
  }
  function syncClipboardDialog() {
    let dialog = $("#clipboardDialog");
    if (!state.clipboardOpen || state.view !== "call" || !state.tools) {
      if (dialog) { dialog.close(); dialog.remove(); }
      return;
    }
    if (!dialog) {
      const template = document.createElement("template");
      template.innerHTML = clipboardPanel();
      dialog = template.content.firstElementChild;
      // Keep the modal outside the app renderer so peer updates preserve focus,
      // selection and text instead of recreating the editor on every message.
      (document.fullscreenElement || document.body).append(dialog);
      dialog.querySelector("#clipboardDraft").value = state.clipboardDraft;
      dialog.addEventListener("cancel", e => { e.preventDefault(); closeClipboard(); });
      dialog.addEventListener("keydown", e => {
        if (e.key !== "Tab") return;
        const controls = [...dialog.querySelectorAll("button:not(:disabled), textarea")].filter(el => el.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (!controls.includes(document.activeElement)) { e.preventDefault(); first?.focus(); return; }
        if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      });
      dialog.showModal();
      dialog.querySelector("#clipboardDraft").focus({ preventScroll: true });
    }
    state.tools.clipboardUnread = false;
    $("[data-action=clipboard] span").textContent = "Clipboard";
    const received = dialog.querySelector("#clipboardReceived");
    if (received.value !== state.tools.received) received.value = state.tools.received;
    dialog.querySelector("#clipboardDelivery").textContent = state.tools.clipboardDelivery;
    dialog.querySelector("[data-action=send-clipboard]").disabled = !state.tools.ready || Boolean(state.tools.clipboardPending);
    dialog.querySelector("[data-action=copy-clipboard]").disabled = !state.tools.hasReceived;
    dialog.querySelector("#clipboardReceipt").textContent = state.tools.hasReceived ? "Received text stays here until the call ends" : "No text received yet";
  }
  function closeClipboard() {
    const draft = $("#clipboardDraft");
    if (draft) state.clipboardDraft = draft.value;
    state.clipboardOpen = false;
    syncClipboardDialog();
    $("[data-action=clipboard]")?.setAttribute("aria-expanded", "false");
    $("[data-action=clipboard]")?.focus({ preventScroll: true });
  }
  function syncControlAccess() {
    let notice = $("#controlAccessBar");
    if (!state.tools?.token || state.view === "call") { notice?.remove(); return; }
    if (!notice) {
      notice = document.createElement("aside"); notice.id = "controlAccessBar";
      notice.className = "control-access-bar"; notice.setAttribute("role", "status");
      notice.innerHTML = '<span>Your peer can control your screen.</span><button class="secondary" data-action="allow-control">Revoke control</button>';
      document.body.append(notice);
    }
  }
  function syncStageClasses(stage) {
    if (!stage) return;
    const split = state.videoLayout === "split" && !state.watchOnly && !state.tools?.controlling;
    stage.classList.toggle("controlling", Boolean(state.tools?.controlling));
    stage.classList.toggle("side-by-side", split);
    stage.classList.toggle("pip-hidden", !split && (state.pipHidden || state.watchOnly));
    stage.classList.toggle("sharing-local", Boolean(state.sharing?.active));
    stage.classList.toggle("fit-cover", state.videoFit === "cover" && !state.tools?.controlling);
    const fitBtn = $("[data-action=toggle-fit]");
    if (fitBtn) fitBtn.disabled = Boolean(state.tools?.controlling);
    const layoutBtn = $("[data-action=toggle-layout]");
    if (layoutBtn) {
      layoutBtn.hidden = state.watchOnly;
      layoutBtn.disabled = Boolean(state.tools?.controlling);
      layoutBtn.setAttribute("aria-pressed", String(split));
      layoutBtn.textContent = split ? "PiP view" : "Side by side";
    }
    const pipBtn = $("[data-action=toggle-pip]");
    if (pipBtn) {
      pipBtn.hidden = state.watchOnly || split;
      pipBtn.setAttribute("aria-pressed", String(state.pipHidden));
      pipBtn.textContent = state.pipHidden ? "Show preview" : "Hide preview";
    }
  }
  function refreshPeerTools() {
    syncControlAccess();
    if (state.view !== "call") return;
    const focusAction = document.activeElement?.dataset?.action;
    const template = document.createElement("template");
    template.innerHTML = renderCall();
    for (const selector of [".call-controls", ".control-notice"]) {
      $(selector)?.replaceWith(template.content.querySelector(selector));
    }
    syncStageClasses($("#videoStage"));
    syncVideoPlaceholder();
    updateStageHud();
    if (focusAction && !$("#clipboardDialog")?.contains(document.activeElement))
      $(`[data-action="${focusAction}"]`)?.focus({ preventScroll: true });
    syncClipboardDialog();
  }
  function isPeerWatchOnly() {
    if (state.tools?.remoteWatchOnly) return true;
    if (state.pc?.connectionState === "connected") {
      const vt = state.pc.getTransceivers().find((t) => t.receiver?.track?.kind === "video");
      if (vt && vt.currentDirection === "sendonly") return true;
    }
    return false;
  }
  function videoPlaceholderMarkup() {
    if (isPeerWatchOnly()) {
      return `<div><strong>${escapeHTML(state.remoteName)} is in watch-only mode</strong><span>Receiving your video and audio without sending camera or microphone.</span></div>`;
    }
    return `<div><strong>Connecting video…</strong><span>Your peer’s video will appear here.</span></div>`;
  }
  function syncVideoPlaceholder() {
    const placeholder = $("#videoPlaceholder");
    if (!placeholder) return;
    placeholder.innerHTML = videoPlaceholderMarkup();
    if (isPeerWatchOnly()) {
      placeholder.removeAttribute("hidden");
      return;
    }
    const remote = $("#remoteVideo");
    const hasVideo = remote && remote.readyState >= 2 && state.remoteStream?.getVideoTracks().some((t) => t.readyState === "live");
    if (hasVideo) placeholder.setAttribute("hidden", "");
    else placeholder.removeAttribute("hidden");
  }
  function controlNotice() {
    if (state.tools?.token) return `<div class="control-notice active" role="status"><span>Your peer can control your screen.</span><button class="secondary" data-action="allow-control">Revoke control</button></div>`;
    if (state.tools?.controlling) return `<div class="control-notice active" role="status"><span>Mouse and keyboard control on. Escape releases control.</span><button class="secondary" data-action="control-screen">Release control</button></div>`;
    if (state.sharing?.active) return `<div class="control-notice" role="status">${!state.nativeControl ? "Screen control requires a single-monitor Windows desktop." : state.sharing.stream.getVideoTracks()[0]?.getSettings().displaySurface !== "monitor" ? "Share a whole screen to allow mouse and keyboard control." : "You decide when your peer can control your screen."}</div>`;
    return `<div class="control-notice" hidden></div>`;
  }
  function renderGroupCall() {
    const mesh = state.groupMesh;
    const peers = mesh ? mesh.listPeers() : [];
    const total = peers.length + 1;
    const s = state.session || {};
    const fs = Boolean(document.fullscreenElement);
    const req = state.pendingJoinRequest;
    const focusedPeer = state.focusedPeerId ? peers.find((p) => p.id === state.focusedPeerId) : null;
    if (state.focusedPeerId && !focusedPeer) state.focusedPeerId = "";
    const isFocused = Boolean(focusedPeer);
    const approvalCard = req
      ? `<div class="approval-card" role="alert"><div class="section-label">CONNECTION REQUEST (NO PIN)</div><p class="approval-title"><strong>${escapeHTML(req.name || "Peer")}</strong>${req.address ? ` (${escapeHTML(req.address)})` : ""} wants to join your group call.</p><div class="inline-actions"><button class="primary" type="button" data-action="approve-join" data-request-id="${escapeHTML(req.requestId || "")}">Approve &amp; join</button><button class="secondary" type="button" data-action="reject-join" data-request-id="${escapeHTML(req.requestId || "")}">Reject</button></div></div>`
      : "";
    const inviteBar = s.role === "host"
      ? `<div class="group-invite-bar"><div class="group-invite-meta"><strong>Invite (${total}/6)</strong><span>Code: <code>${s.pairingRequired === false ? "None" : escapeHTML(s.code || "—")}</code></span><span>LAN: <code>${escapeHTML(s.address || "")}</code></span>${s.guestUrl ? `<span>Browser (HTTPS): <code>${escapeHTML(s.guestUrl)}</code></span>` : ""}</div><div class="inline-actions"><button class="secondary stage-btn" type="button" data-action="copy-details">Copy invite</button>${s.guestUrl ? '<button class="secondary stage-btn" type="button" data-action="copy-guest-url">Copy HTTPS link</button>' : ""}</div></div>`
      : "";
    const tileCount = Math.min(6, Math.max(1, peers.length + (state.watchOnly ? 0 : 1)));
    const localTile = state.watchOnly
      ? ""
      : `<div class="group-tile group-tile-local"><video class="local-video" id="localVideo" autoplay playsinline muted></video><span class="tile-label">${mesh?.screenStream ? "Your screen" : "You"}</span></div>`;
    const peerTiles = peers.map((p) => `<div class="group-tile${focusedPeer?.id === p.id ? " is-focused" : ""}" data-peer-tile="${escapeHTML(p.id)}"><video class="group-video" data-peer-id="${escapeHTML(p.id)}" autoplay playsinline></video><div class="video-placeholder" data-peer-placeholder="${escapeHTML(p.id)}"><div><strong>${p.watchOnly ? `${escapeHTML(p.name)} is in watch-only mode` : `Connecting ${escapeHTML(p.name)}…`}</strong><span>${p.watchOnly ? "Receiving media without sending camera or microphone." : "Negotiating direct LAN video."}</span></div></div><button class="secondary tile-focus-btn" type="button" data-action="focus-peer" data-peer-id="${escapeHTML(p.id)}" title="Focus ${escapeHTML(p.name)}" aria-label="Focus ${escapeHTML(p.name)}">Focus</button><span class="tile-label">${escapeHTML(p.name)}</span></div>`).join("");
    const emptyNote = peers.length === 0 && state.watchOnly
      ? '<div class="group-tile"><div class="video-placeholder"><div><strong>Waiting for participants…</strong><span>Share the invite details above to bring peers into this group room.</span></div></div></div>'
      : "";
    const micOn = mesh ? mesh.micOn : state.micOn;
    const camOn = mesh ? mesh.camOn : state.camOn;
    const sharing = Boolean(mesh?.screenStream);
    const stageClasses = ["video-stage", "group-stage"];
    if (state.videoFit === "cover") stageClasses.push("fit-cover");
    if (sharing) stageClasses.push("sharing-local");
    if (isFocused) stageClasses.push("group-focused");
    if (isFocused && (state.pipHidden || state.watchOnly)) stageClasses.push("pip-hidden");
    const focusActions = isFocused
      ? `<button class="secondary stage-btn" type="button" data-action="unfocus-peer" aria-pressed="true" title="Show all participants in grid">Show all (${total})</button><button class="secondary stage-btn" type="button" data-action="toggle-pip" ${state.watchOnly ? "hidden" : ""} aria-pressed="${state.pipHidden}" title="Hide or show floating self-view preview">${state.pipHidden ? "Show preview" : "Hide preview"}</button>`
      : "";
    return `<div class="call"><div class="call-header"><span class="icon-circle">${monitorIcon()}</span><div><div class="call-name">Group call · ${total} / 6 participants</div><div class="call-status">Direct LAN full-mesh${focusedPeer ? ` · Focusing ${escapeHTML(focusedPeer.name)}` : peers.length === 0 ? " · Waiting for others to join" : ""}</div></div></div>${errorBox()}${approvalCard}${inviteBar}<div class="${stageClasses.join(" ")}" id="videoStage"><div class="group-grid${isFocused ? " group-focused" : ""}" id="groupGrid" data-count="${tileCount}">${peerTiles}${localTile}${emptyNote}</div>${state.autoplayMuted ? '<button class="unmute-banner" type="button" data-action="unmute-remote">Audio muted by browser — tap or click to unmute</button>' : ""}<div class="stage-actions">${focusActions}<button class="secondary stage-btn" data-action="toggle-fit" aria-pressed="${state.videoFit === "cover"}">${state.videoFit === "cover" ? "Fit" : "Fill"}</button><button class="secondary fullscreen-button" data-action="fullscreen" aria-label="${fs ? "Exit fullscreen" : "Enter fullscreen"}">⛶ <span>${fs ? "Exit fullscreen" : "Fullscreen"}</span></button></div></div><div class="call-controls"><button class="secondary control" data-action="mic" ${state.watchOnly ? "hidden" : ""} aria-pressed="${micOn}">${callIcon(micOn ? "mic" : "mic-off")}<span>${micOn ? "Mic" : "Muted"}</span></button><button class="secondary control" data-action="camera" ${state.watchOnly ? "hidden" : ""} aria-pressed="${camOn}" ${sharing ? "disabled" : ""}>${callIcon(camOn ? "video" : "video-off")}<span>${camOn ? "Camera" : "Camera off"}</span></button><button class="secondary control" data-action="share" ${state.watchOnly ? "hidden" : ""} aria-pressed="${sharing}" ${!navigator.mediaDevices?.getDisplayMedia ? "disabled" : ""}>${monitorIcon()}<span>${sharing ? "Stop sharing" : "Share screen"}</span></button><button class="danger control end" data-action="end">${callIcon("phone-off")}<span>${s.role === "host" ? "End room" : "Leave"}</span></button></div></div>`;
  }
  function isLobbyHost() {
    return Boolean(state.session?.lobbyOnly && state.session?.role === "host");
  }
  function renderLobby() {
    const s = state.session || {};
    const peers = state.lobbyPeers || [];
    const req = state.pendingJoinRequest;
    const approvalCard = req
      ? `<div class="approval-card" role="alert"><div class="section-label">CONNECTION REQUEST (NO PIN)</div><p class="approval-title"><strong>${escapeHTML(req.name || "Peer")}</strong>${req.address ? ` (${escapeHTML(req.address)})` : ""} wants to join this lobby.</p><div class="inline-actions"><button class="primary" type="button" data-action="approve-join" data-request-id="${escapeHTML(req.requestId || "")}">Approve &amp; join</button><button class="secondary" type="button" data-action="reject-join" data-request-id="${escapeHTML(req.requestId || "")}">Reject</button></div></div>`
      : "";
    const inviteBar = `<div class="group-invite-bar"><div class="group-invite-meta"><strong>Invite (${peers.length}/6)</strong><span>Code: <code>${s.pairingRequired === false ? "None" : escapeHTML(s.code || "—")}</code></span><span>LAN: <code>${escapeHTML(s.address || "")}</code></span>${s.guestUrl ? `<span>Browser (HTTPS): <code>${escapeHTML(s.guestUrl)}</code></span>` : ""}</div><div class="inline-actions"><button class="secondary stage-btn" type="button" data-action="copy-details">Copy invite</button>${s.guestUrl ? '<button class="secondary stage-btn" type="button" data-action="copy-guest-url">Copy HTTPS link</button>' : ""}</div></div>`;
    const list = peers.length
      ? `<ul class="lobby-list">${peers.map((p) => `<li><span class="live-dot" aria-hidden="true"></span><strong>${escapeHTML(p.name || "Peer")}</strong>${p.address ? `<code>${escapeHTML(p.address)}</code>` : ""}</li>`).join("")}</ul>`
      : '<p class="help">No participants yet. Share the invite details above; participants call each other directly once two or more have joined.</p>';
    return `<div class="call lobby"><div class="call-header"><span class="icon-circle">${monitorIcon()}</span><div><div class="call-name">Lobby host · ${peers.length} / 6 participants</div><div class="call-status">This computer is not in the call. It admits participants and relays signaling only.</div></div></div>${errorBox()}${approvalCard}${inviteBar}<section class="panel lobby-panel" aria-label="Participants"><div class="section-label">PARTICIPANTS</div>${list}</section><div class="call-controls"><button class="danger control end" data-action="end">${callIcon("phone-off")}<span>Close lobby</span></button></div></div>`;
  }
  function renderCall() {
    if (isLobbyHost()) return renderLobby();
    if (state.groupMesh) return renderGroupCall();
    const split = state.videoLayout === "split" && !state.watchOnly && !state.tools?.controlling;
    const stageClasses = ["video-stage"];
    if (state.tools?.controlling) stageClasses.push("controlling");
    if (split) stageClasses.push("side-by-side");
    if (!split && (state.pipHidden || state.watchOnly)) stageClasses.push("pip-hidden");
    if (state.sharing?.active) stageClasses.push("sharing-local");
    if (state.videoFit === "cover" && !state.tools?.controlling) stageClasses.push("fit-cover");
    if (state.stageIdle && document.fullscreenElement?.id === "videoStage" && state.phase === "connected") stageClasses.push("stage-idle");
    const fs = Boolean(document.fullscreenElement);
    return `<div class="call"><div class="call-header"><span class="icon-circle">${monitorIcon()}</span><div><div class="call-name">${escapeHTML(state.remoteName)}</div><button class="call-status" data-action="doctor">${callStatus()}</button></div></div>${recoveryFeedback()}${errorBox()}<div class="${stageClasses.join(" ")}" id="videoStage" title="${state.tools?.controlling ? "Mouse and keyboard control enabled; Escape releases control" : "Double-click for fullscreen"}"><div class="stage-pane stage-remote"><video class="remote" id="remoteVideo" autoplay playsinline tabindex="0" aria-label="Peer screen; click to focus keyboard control when enabled"></video><div class="video-placeholder" id="videoPlaceholder">${videoPlaceholderMarkup()}</div><span class="remote-label">${escapeHTML(state.remoteName)}</span></div><div class="stage-pane stage-local"><video class="local-video" id="localVideo" autoplay playsinline muted></video><span class="local-label">${state.sharing?.active ? "Your screen" : "You"}</span></div>${state.autoplayMuted ? '<button class="unmute-banner" type="button" data-action="unmute-remote">Audio muted by browser — tap or click to unmute</button>' : ""}<div class="stage-hud" id="stageHud" aria-live="polite">${stageHudContent()}</div><div class="stage-actions"><button class="secondary stage-btn" data-action="toggle-layout" ${state.watchOnly ? "hidden" : ""} aria-pressed="${split}" ${state.tools?.controlling ? "disabled" : ""} title="Switch between picture-in-picture and side-by-side view">${split ? "PiP view" : "Side by side"}</button><button class="secondary stage-btn" data-action="toggle-pip" ${state.watchOnly || split ? "hidden" : ""} aria-pressed="${state.pipHidden}" title="Hide or show local self-view preview">${state.pipHidden ? "Show preview" : "Hide preview"}</button><button class="secondary stage-btn" data-action="toggle-fit" aria-pressed="${state.videoFit === "cover"}" ${state.tools?.controlling ? "disabled" : ""} title="Switch between full frame (Fit) and edge-to-edge (Fill)">${state.videoFit === "cover" ? "Fit" : "Fill"}</button><button class="secondary fullscreen-button" data-action="fullscreen" aria-label="${fs ? "Exit fullscreen" : "Enter fullscreen"}" title="${fs ? "Exit fullscreen" : "Enter fullscreen"}">⛶ <span>${fs ? "Exit fullscreen" : "Fullscreen"}</span></button></div></div><div class="call-controls"><button class="secondary control" data-action="mic" ${state.watchOnly ? "hidden" : ""} aria-pressed="${state.micOn}">${callIcon(state.micOn ? "mic" : "mic-off")}<span>${state.micOn ? "Mic" : "Muted"}</span></button><button class="secondary control" data-action="camera" ${state.watchOnly ? "hidden" : ""} aria-pressed="${state.camOn}" ${state.sharing?.active || state.sharing?.busy ? "disabled" : ""}>${callIcon(state.camOn ? "video" : "video-off")}<span>${state.camOn ? "Camera" : "Camera off"}</span></button><button class="secondary control" data-action="share" ${state.watchOnly ? "hidden" : ""} aria-pressed="${Boolean(state.sharing?.active)}" ${!navigator.mediaDevices?.getDisplayMedia || state.sharing?.busy ? "disabled" : ""} title="Share a screen or window; microphone audio continues">${monitorIcon()}<span>${state.sharing?.busy ? "Please wait…" : state.sharing?.active ? "Stop sharing" : "Share screen"}</span></button><button class="secondary control" data-action="allow-control" ${state.watchOnly || (!state.nativeControl && !state.tools?.token && !state.tools?.busy) ? "hidden" : ""} aria-pressed="${Boolean(state.tools?.token)}" ${state.tools?.token || controlEligible() && state.tools?.ready && !state.tools?.busy ? "" : "disabled"} title="Share a whole screen on a single-monitor Windows desktop to allow mouse and keyboard control"><span>${state.tools?.busy ? "Please wait…" : state.tools?.token ? "Revoke control" : "Allow control"}</span></button><button class="secondary control" data-action="control-screen" ${!state.tools?.remoteToken && !state.tools?.controlling ? "hidden" : ""} aria-pressed="${Boolean(state.tools?.controlling)}" ${state.tools?.ready && state.tools.remoteToken ? "" : "disabled"}><span>${state.tools?.controlling ? "Release control" : "Control screen"}</span></button><button class="secondary control" data-action="clipboard" aria-controls="clipboardDialog" aria-haspopup="dialog" aria-expanded="${state.clipboardOpen}"><span>Clipboard${state.tools?.clipboardUnread ? " •" : ""}</span></button><button class="danger control end" data-action="end">${callIcon("phone-off")}<span>End</span></button></div>${controlNotice()}</div>`;
  }
  function testRow(label, value, kind) {
    return `<div class="doctor-row"><span>${label}</span><strong class="${kind}">${escapeHTML(value)}</strong></div>`;
  }
  function renderDoctor() {
    return `<div class="narrow workspace">${back()}<div class="page-intro"><p class="eyebrow">TROUBLESHOOTING</p><h1>Connection Doctor</h1><p class="lead">Checks use current application and browser measurements. Unavailable statistics remain unavailable.</p></div><div class="page-content">${recoveryFeedback()}${errorBox()}<div class="panel"><div id="doctorMetrics">${doctorMetrics()}</div><details class="details" id="latencyDetails" ${state.latencyOpen ? "open" : ""}><summary>Session recording &amp; export</summary><div id="latencyMetrics">${latencyMetrics()}</div><div class="inline-actions"><button class="secondary" data-action="export-latency">Export session CSV</button><button class="secondary" data-action="export-session-json">Export session JSON</button></div></details><details class="details" id="speedTestDetails" ${state.speedTestOpen ? "open" : ""}><summary>Peer speed &amp; ping test</summary><div id="speedTestMetrics">${speedTestMetrics()}</div><div class="inline-actions"><button class="secondary" data-action="speed-test" ${!state.speedTest?.ready || state.speedTest?.running ? "disabled" : ""}>${state.speedTest?.running ? "Testing…" : "Run speed test"}</button></div></details><div class="inline-actions doctor-actions"><button class="secondary" data-action="probe" ${!state.session?.address || (state.session.role === "host" && !state.settings?.advanced?.relayAddress) ? "disabled" : ""}>Test peer reachability</button><button class="secondary" data-action="test-media" ${state.mediaTesting ? "disabled" : ""}>${state.mediaTesting ? "Testing media…" : "Test media"}</button><button class="primary" data-action="copy-report">Copy diagnostic report</button></div></div></div></div>`;
  }
  function speedTestMetrics() {
    const r = state.speedTestResult || state.speedTest?.lastResult;
    const availability = state.speedTest?.ready
      ? (state.speedTestProgress || "Runs direct ping, jitter, upload and download tests over WebRTC without external tools.")
      : "Available during an active call with a peer supporting speed tests.";
    let rows = `<p class="help">${escapeHTML(availability)}</p>`;
    if (r) {
      rows += kv("Upload throughput", metric(r.uploadMbps, " Mbps")) +
        kv("Download throughput", metric(r.downloadMbps, " Mbps")) +
        kv("Ping min / avg / p95 / max", [r.pingMinMs, r.pingAvgMs, r.pingP95Ms, r.pingMaxMs].map(v => metric(v, " ms")).join(" / ")) +
        kv("Ping jitter / packet loss", `${metric(r.pingJitterMs, " ms")} / ${metric(r.pingLossPct, "%")}`) +
        kv("Test duration", metric(r.durationMs, " ms"));
    }
    return rows;
  }
  function latencyMetrics() {
    if (!state.latencyOpen) return "";
    const session = state.latency.sessionSummary();
    const summary = state.latency.summary(session.rtt);
    return `<h3>Full session recording</h3><p class="help">${summary.count} samples retained (${formatDuration(Math.round(session.durationMs / 1000))}) · ${summary.measured} with transport RTT · ${session.eventCount} events · ${summary.dropped} older samples discarded. Up to 14,400 samples in memory. Empty CSV values mean unavailable.</p>${latencyChart()}${kv("Latest transport RTT", metric(summary.latest, " ms"))}${kv("Transport RTT avg / p95 / max", [summary.average, summary.p95, summary.max].map(v => metric(v, " ms")).join(" / "))}${kv("Data-channel ping avg / max", [session.ping.average, session.ping.max].map(v => metric(v, " ms")).join(" / "))}${kv("Video send avg / peak", [session.throughput.avgSendMbps, session.throughput.peakSendMbps].map(v => metric(v, " Mbps")).join(" / "))}${kv("Video receive avg / peak", [session.throughput.avgRecvMbps, session.throughput.peakRecvMbps].map(v => metric(v, " Mbps")).join(" / "))}${kv("Packet loss avg / max", [session.errors.avgLossPct, session.errors.maxLossPct].map(v => metric(v, "%")).join(" / "))}${kv("Lost packets / frame drops / freezes", `${metric(session.errors.totalPacketsLost)} / ${metric(session.errors.totalFramesDropped)} / ${metric(session.errors.totalFreezes)}`)}${kv("Reconnect attempts / speed tests", `${session.reconnectCount} / ${session.speedTestCount}`)}`;
  }
  function latencyChart() {
    const trend = state.latency.trend();
    if (trend.max == null) return `<p class="help">Transport RTT trend unavailable until the browser reports measurements.</p>`;
    let path = "", connected = false;
    for (const point of trend.points) {
      if (!point) { connected = false; continue; }
      path += `${connected ? "L" : "M"}${point.x.toFixed(2)},${point.y.toFixed(2)} `;
      connected = true;
    }
    return `<figure class="latency-chart"><svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Transport round-trip time over the most recent 120 samples; gaps indicate unavailable measurements"><path d="${path}" fill="none" stroke="#35bd8c" stroke-width="2" vector-effect="non-scaling-stroke"/>${trend.points.filter(Boolean).map(p => `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="1" fill="#35bd8c"/>`).join("")}</svg><figcaption>Transport RTT · 0–${trend.max} ms · last ${(trend.durationMs / 1000).toFixed(0)} seconds · up to 120 samples; gaps mean unavailable.</figcaption></figure>`;
  }
  function exportLatency() {
    if (!state.latency.samples.length) { status("No call session samples yet"); return; }
    const url = URL.createObjectURL(new Blob([state.latency.csv()], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "peerstream-session-" + new Date().toISOString().replace(/[:.]/g, "-") + ".csv";
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status("Session CSV exported");
  }
  function exportSessionJSON() {
    if (!state.latency.samples.length && !state.latency.events.length && !state.latency.speedTests.length) { status("No call session data yet"); return; }
    const payload = state.latency.json({ version: state.version || "", role: state.session?.role || "Idle" });
    const url = URL.createObjectURL(new Blob([payload], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "peerstream-session-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status("Session JSON exported");
  }
  function metric(v, unit = "") {
    return v == null ? "Unavailable" : escapeHTML(v) + unit;
  }
  function doctorMetrics() {
    const result = stages(state.observed);
    const stats = state.stats;
    const video = stats?.video?.inbound,
      audio = stats?.audio?.inbound;
    const check = (label, passed, waiting) =>
      testRow(
        label,
        passed === true
          ? "Received"
          : passed === false
            ? "Not received"
            : waiting,
        passed === true ? "good" : "pending",
      );
    let technical = kv("Signaling RTT", metric(state.observed.signalingRtt, " ms"));
    for (const [section, rows] of performanceRows(stats)) {
      technical += `<h3>${section}</h3>`;
      for (const [label, value, unit] of rows) technical += kv(label, metric(value, unit));
    }
    technical += kv("Camera tier cap", state.qualityController ? CAMERA_TIERS[state.qualityController.tier].name : "Unavailable") +
      kv("Adaptation method", state.qualityController?.mode || "Unavailable") +
      kv("Codec preference", state.lowLatency.codecPreference || "Unavailable") +
      kv("Receiver buffer hint", state.lowLatency.receiverBuffer || "Unavailable") +
      kv("Active video profile", state.lowLatency.videoProfile || "Unavailable") +
      kv("Screen wake lock", state.wakeLockActive ? "Active" : "Unavailable");
    let debug = kv("Media health", stats?.health?.join(", ") || "Unavailable") +
      kv("WebRTC state", state.pc?.connectionState || "Unavailable") +
      kv("SDP state", state.pc?.signalingState || "Unavailable") +
      kv("ICE gathering", state.pc?.iceGatheringState || "Unavailable") +
      kv("ICE connectivity", state.pc?.iceConnectionState || "Unavailable") +
      kv("Selected ICE candidate pair", stats?.candidatePath || "Unavailable") +
      kv("Protocol", stats?.protocol || "Unavailable") +
      kv("Data-channel RTT", metric(state.observed.dataRtt, " ms"));
    for (const kind of ["video", "audio"]) for (const direction of ["inbound", "outbound"])
      debug += kv(`${kind} ${direction} codec`, stats?.[kind]?.[direction]?.codec || "Unavailable");
    technical +=
      kv(
        "Camera track",
        state.localStream?.getVideoTracks()[0]?.readyState || (state.watchOnly ? "Watch-only mode" : "Not captured"),
      ) +
      kv(
        "Microphone track",
        state.localStream?.getAudioTracks()[0]?.readyState || (state.watchOnly ? "Watch-only mode" : "Not captured"),
      ) +
      kv("Capture error", state.mediaErrorCode || "None observed") +
      kv("Camera permission", state.permissions.camera || "Unavailable") +
      kv(
        "Microphone permission",
        state.permissions.microphone || "Unavailable",
      );
    technical +=
      kv("Backend ready", metric(state.backendReadyMs, " ms")) +
      kv("Frontend rendered", metric(state.renderMs, " ms")) +
      kv("Call setup after permission", metric(state.callSetupMs, " ms"));
    for (const [key, label] of [
      ["startupToUiMs", "Application startup → UI ready"], ["uiReadyMs", "Navigation → UI ready"], ["connectToSignalingMs", "Connect → signaling"],
      ["signalingToIceMs", "Signaling → ICE connected"], ["iceToAudioMs", "ICE → first audio RTP (sampled)"],
      ["iceToVideoMs", state.remoteVideoTimingKind === "playable" ? "ICE → first playable video" : "ICE → first rendered video"],
    ]) technical += kv(label, metric(state.timings[key], " ms"));
    const healthLabels = {
      healthy: "Media is healthy", bandwidth_limited: "Sender bandwidth limited",
      cpu_limited: "Sender CPU limited", lossy: "Packet loss observed", high_latency: "RTT or jitter elevated",
      receiver_stalled: "Receiver decoding is slow or stalled", receiver_delayed: "Receiver video buffering or processing delay elevated", video_disrupted: "Video drops or freezes observed",
      video_arrival_gap: "Video arrival gap (peer camera may be paused)", recovering: "Recovering direct connection",
      unavailable: "Media health unavailable",
    };
    const mediaRows = (stats?.health || [state.phase === "reconnecting" ? "recovering" : "unavailable"])
      .map(h => testRow("Media performance", healthLabels[h] || "Unavailable", h === "healthy" ? "good" : "pending")).join("");
    return `<div class="status-line doctor-health" role="status">${escapeHTML(result.health)}</div>${result.firstFailure ? `<div class="warning">First observed failure: ${escapeHTML(result.firstFailure.name)}. ${escapeHTML(result.firstFailure.text)}</div>` : ""}${state.mediaError ? `<div class="warning" role="alert">${escapeHTML(state.mediaError)}</div>` : ""}<div class="doctor-grid">${result.rows.map((r) => testRow(r.name, r.text, r.status === "pass" ? "good" : r.status === "fail" ? "bad" : "pending")).join("")}${testRow("Camera", state.deviceInfo.camera, "pending")}${testRow("Microphone", state.deviceInfo.microphone, "pending")}${check("Video frames", video?.frames != null ? video.frames > 0 : null, "Not measured")}${check("Audio packets", audio?.packets != null ? audio.packets > 0 : null, "Not measured")}${mediaRows}</div><details class="details" id="technicalDetails" ${state.technicalOpen ? "open" : ""}><summary>Technical details</summary>${technical}<details class="details" id="debugDetails" ${state.debugOpen ? "open" : ""}><summary>Developer diagnostics</summary>${debug}</details></details>`;

  }
  function kv(k, v) {
    return `<div class="kv"><span>${escapeHTML(k)}</span><strong>${escapeHTML(v)}</strong></div>`;
  }
  function renderSettings() {
    const s = state.settings || {};
    const option = (id, label, selected) =>
      `<option value="${escapeHTML(id)}"${id === selected ? " selected" : ""}>${escapeHTML(label)}</option>`;
    const watchOnlyToggle = state.guestMode || state.session?.role === "client" || Boolean(state.groupMesh)
      ? `<label class="toggle-row"><input type="checkbox" name="watchOnly" ${state.watchOnly ? "checked" : ""}>Watch-only mode (skip webcam &amp; microphone)</label>`
      : "";
    const desktopNetworking = state.guestMode
      ? `${watchOnlyToggle}<label class="toggle-row"><input type="checkbox" name="autoReconnect" ${s.autoReconnect !== false ? "checked" : ""}>Auto-reconnect after page refresh</label>`
      : `${watchOnlyToggle}<label class="toggle-row"><input type="checkbox" name="rememberPeers" ${s.rememberPeers ? "checked" : ""}>Remember recent peers</label><label class="toggle-row"><input type="checkbox" name="defaultNoPairing" ${s.defaultNoPairing ? "checked" : ""}>Allow direct connection without pairing code by default</label><p class="help">Starts hosting sessions with no pairing code required by default. Anyone who can reach your host address or browser link can join directly.</p><label class="toggle-row"><input type="checkbox" name="discoveryEnabled" ${s.discoveryEnabled ? "checked" : ""}>Discover and advertise waiting PeerStream hosts</label><p class="help">Uses local mDNS for PeerStream only. Hosts choose whether to require a pairing code. Across VLANs, your router needs an mDNS reflector for _peerstream._tcp. Hosting starts when you choose Start new session and returns to waiting when a client ends the call. Opening the app does not start hosting.</p><label class="toggle-row"><input type="checkbox" name="startWithoutDiscovery" ${s.startWithoutDiscovery ? "checked" : ""}>Start without network discovery (corporate / restricted networks)</label><p class="help">Never open UDP 5353 mDNS multicast sockets on startup. Connect using manual IP addresses, recent peers, or a signaling appliance.${state.discoveryLockedOff ? " Startup flag (-no-discovery) is currently active." : ""}</p>`;
    const advanced = state.guestMode
      ? ""
      : `<details class="details"><summary>Advanced networking</summary><label class="field relay-field">Host signaling port<input name="signalingPort" type="number" min="0" max="65535" value="${escapeHTML(s.advanced?.signalingPort || 0)}"><span class="help">0 uses the default port with automatic fallback. Applies to the next session.</span></label><label class="field relay-field">Host LAN interface<input name="bindInterface" placeholder="Automatic" value="${escapeHTML(s.advanced?.bindInterface || "")}"><span class="help">Optional local LAN IPv4 address. Leave blank for automatic selection.</span></label><label class="field relay-field">Appliance address<input name="relayAddress" placeholder="192.168.1.50:47393" value="${escapeHTML(s.advanced?.relayAddress || "")}"><span class="help">Optional Raspberry Pi relay. Leave blank to host directly on this device.</span></label></details>`;
    const resetBtn = state.guestMode ? "" : '<button class="secondary" type="button" data-action="reset-peers">Reset remembered peers</button>';
    return `<div class="narrow workspace">${back()}<div class="page-intro"><p class="eyebrow">PREFERENCES</p><h1>Settings</h1><p class="lead">${state.guestMode ? "Browser guest preferences are stored locally in this browser." : "PeerStream selects sensible defaults automatically. Choose devices here when needed."}</p></div><div class="page-content">${errorBox()}<form id="settingsForm" class="panel"><label class="field">Device name<input name="deviceName" maxlength="60" required value="${escapeHTML(s.deviceName || "")}"></label><div class="settings-grid"><label class="field">Camera<select name="cameraId" id="cameraSelect">${option("", "Automatic")}</select></label><label class="field">Microphone<select name="microphoneId" id="micSelect">${option("", "Automatic")}</select></label><label class="field">Speaker<select name="speakerId" id="speakerSelect">${option("", "Automatic")}</select></label><label class="field">Quality<select name="quality">${option("automatic", "Automatic", s.quality)}${option("low", "Low — up to 540p / 24 fps", s.quality)}${option("medium", "Medium — up to 720p / 30 fps", s.quality)}${option("high", "High — up to 1080p / 30 fps", s.quality)}</select><span class="help">Automatic adapts to the connection. Presets set camera targets; actual quality depends on your webcam and network. Applies to the next call.</span></label></div>${desktopNetworking}<label class="field">Wait before reconnecting (seconds)<input name="reconnectGraceSeconds" type="number" min="5" max="300" step="1" required value="${escapeHTML(s.reconnectGraceSeconds || 30)}"><span class="help">Keep a disconnected call open for this long, then start automatic ICE restarts. Default: 30 seconds. Applies to the next interruption. You can always retry manually or end the call.</span></label><label class="toggle-row"><input type="checkbox" name="reconnectIndefinitely" ${s.reconnectIndefinitely ? "checked" : ""}>Keep reconnecting indefinitely during outages</label><p class="help">Keep retrying with bounded backoff until the wireless link returns or you end the call, instead of pausing after five minutes.</p>${advanced}<div class="settings-actions spaced-actions"><button class="primary" type="submit">Save settings</button>${resetBtn}</div></form></div></div>`;
  }
  function render() {
    if (state.tools?.controlling && state.view !== "call") { state.tools.release(); state.tools.controlling = false; }
    const draft = $("#clipboardDraft");
    if (draft) state.clipboardDraft = draft.value;
    const doctorScroll = state.view === "doctor" && $("#doctorMetrics") ? app.scrollTop : null;
    const latencyDetails = $("#latencyDetails"), speedTestDetails = $("#speedTestDetails");
    if (latencyDetails) state.latencyOpen = latencyDetails.open;
    if (speedTestDetails) state.speedTestOpen = speedTestDetails.open;
    const details = $("#technicalDetails"), debug = $("#debugDetails");
    if (details) state.technicalOpen = details.open;
    if (debug) state.debugOpen = debug.open;
    app.classList.toggle("call-view", state.view === "call");
    const fullscreenStage = document.fullscreenElement;
    if (fullscreenStage?.id === "videoStage" && state.view === "call") {
      if (state.groupMesh) {
        const preserved = new Map();
        const local = $("#localVideo");
        local?.remove();
        for (const gv of app.querySelectorAll("video[data-peer-id]")) {
          preserved.set(gv.dataset.peerId, gv);
          gv.remove();
        }
        const updated = document.createElement("template");
        updated.innerHTML = renderCall();
        for (const selector of [".call-header", ".call-controls", "#groupGrid", ".stage-actions"]) {
          document.querySelector(selector)?.replaceWith(updated.content.querySelector(selector));
        }
        if (local) $("#localVideo")?.replaceWith(local);
        for (const [peerId, gv] of preserved) {
          app.querySelector(`video[data-peer-id="${peerId}"]`)?.replaceWith(gv);
        }
        const isFocused = Boolean(state.focusedPeerId && state.groupMesh?.listPeers().some((p) => p.id === state.focusedPeerId));
        fullscreenStage.classList.toggle("fit-cover", state.videoFit === "cover");
        fullscreenStage.classList.toggle("sharing-local", Boolean(state.groupMesh?.screenStream));
        fullscreenStage.classList.toggle("group-focused", isFocused);
        fullscreenStage.classList.toggle("pip-hidden", isFocused && (state.pipHidden || state.watchOnly));
        attachGroupVideos();
        return;
      }
      const updated = document.createElement("template");
      updated.innerHTML = renderCall();
      for (const selector of [".call-header", ".call-controls", ".control-notice", "#stageHud"]) {
        document.querySelector(selector)?.replaceWith(updated.content.querySelector(selector));
      }
      syncStageClasses(fullscreenStage);
      syncVideoPlaceholder();
      attachVideos();
      syncClipboardDialog();
      syncControlAccess();
      scheduleStats();
      return;
    }
    const version = $("#appVersion");
    if (version) { version.textContent = state.version ? `v${state.version}` : ""; version.title = state.revision || ""; }
    // Keep the same playback elements alive through mute, Doctor and recovery.
    // Recreating them interrupts audio and discards browser presentation state.
    const remote = $("#remoteVideo"), local = $("#localVideo");
    remote?.remove(); local?.remove();
    const groupVideos = new Map();
    for (const gv of app.querySelectorAll("video[data-peer-id]")) {
      groupVideos.set(gv.dataset.peerId, gv);
      gv.remove();
    }
    app.innerHTML =
      state.view === "home"
        ? renderHome()
        : state.view === "host-setup"
          ? renderHostSetup()
        : state.view === "join"
          ? renderJoin()
          : state.view === "waiting"
            ? renderWaiting()
            : state.view === "connecting" || state.view === "interrupted" || state.view === "rehosting"
              ? renderConnecting()
              : state.view === "call"
                ? renderCall()
                : state.view === "doctor"
                  ? renderDoctor()
                  : renderSettings();
    if (state.groupMesh) {
      if (local) {
        const ph = $("#localVideo");
        if (ph) ph.replaceWith(local);
        else { local.hidden = true; app.append(local); }
      }
      for (const [peerId, gv] of groupVideos) {
        const ph = app.querySelector(`video[data-peer-id="${peerId}"]`);
        if (ph) ph.replaceWith(gv);
      }
      if (state.view === "call") {
        if (local) local.hidden = false;
        attachGroupVideos();
      }
    } else {
      if (state.pc) {
        for (const [id, className, muted] of [["remoteVideo", "remote", false], ["localVideo", "local-video", true]]) {
          if (!$("#" + id) && ![remote, local].some(v => v?.id === id)) {
            const video = document.createElement("video");
            Object.assign(video, { id, className, autoplay: true, playsInline: true, muted, hidden: true });
            app.append(video);
          }
        }
      }
      for (const video of [remote, local]) {
        if (!video) continue;
        const placeholder = $("#" + video.id);
        if (placeholder) placeholder.replaceWith(video);
        else if (state.pc) { video.hidden = true; app.append(video); }
      }
      if (state.view === "call") {
        if (remote) remote.hidden = false;
        if (local) local.hidden = false;
        attachVideos();
      }
      if (state.pc && state.view !== "call") attachVideos();
    }
    scheduleStats();
    if (state.view === "settings") fillDevices();
    void refreshDiscovery();
    syncClipboardDialog();
    syncControlAccess();
    if (doctorScroll != null) app.scrollTop = doctorScroll;
  }
  function attachVideos() {
    const remote = $("#remoteVideo"),
      local = $("#localVideo");
    if (remote) {
      remote.tabIndex = 0;
      const gen = state.generation;
      if (remote.srcObject !== state.remoteStream) {
        remote.srcObject = state.remoteStream;
        state.renderedFrames = null;
        const onFrame = (_now, metadata) => {
          if (gen !== state.generation || remote.srcObject !== state.remoteStream) return;
          state.renderedFrames = metadata.presentedFrames;
          if (state.timings.iceAt != null && state.timings.iceToVideoMs == null)
            state.timings.iceToVideoMs = Math.max(0, Math.round(performance.now() - state.timings.iceAt));
          remote.requestVideoFrameCallback(onFrame);
        };
        if (typeof remote.requestVideoFrameCallback === "function") {
          const onFirstOrNextFrame = (_now, metadata) => {
            if (gen !== state.generation || remote.srcObject !== state.remoteStream) return;
            syncVideoPlaceholder();
            onFrame(_now, metadata);
          };
          remote.requestVideoFrameCallback(onFirstOrNextFrame);
        }
      }
      remote.play().catch((err) => {
        if (gen !== state.generation) return;
        if (err?.name === "NotAllowedError" && !remote.muted) {
          remote.muted = true;
          state.autoplayMuted = true;
          remote.play().catch(() => {});
          if (state.view === "call" && !$("#videoStage .unmute-banner")) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "unmute-banner";
            btn.dataset.action = "unmute-remote";
            btn.textContent = "Audio muted by browser — tap or click to unmute";
            $("#videoStage")?.append(btn);
          }
        } else {
          status("Click the video to enable audio playback");
        }
      });
      remote.onloadeddata = () => {
        if (gen !== state.generation) return;
        syncVideoPlaceholder();
        // Fallback is first playable video, rather than a confirmed rendered frame.
        if (!remote.requestVideoFrameCallback && state.timings.iceAt != null && state.timings.iceToVideoMs == null) {
          state.remoteVideoTimingKind = "playable";
          state.timings.iceToVideoMs = Math.max(0, Math.round(performance.now() - state.timings.iceAt));
        }
      };
      syncVideoPlaceholder();
    }
    const label = $(".local-label");
    if (label) label.textContent = state.sharing?.active ? "Your screen" : "You";
    const preview = state.sharing?.stream || state.localStream;
    if (local && local.srcObject !== preview) local.srcObject = preview;
    if (
      remote &&
      state.settings?.speakerId &&
      typeof remote.setSinkId === "function"
    )
      remote.setSinkId(state.settings.speakerId).catch(() => {});
  }
  function syncGroupPlaceholder(peerId) {
    const ph = app.querySelector(`[data-peer-placeholder="${peerId}"]`);
    if (!ph) return;
    const v = app.querySelector(`video[data-peer-id="${peerId}"]`);
    const p = state.groupMesh?.listPeers().find((item) => item.id === peerId);
    const hasLive = Boolean(v && (v.readyState >= 2 || v.videoWidth > 0) && p?.stream?.getVideoTracks().some((t) => t.readyState === "live"));
    if (p?.watchOnly || !hasLive) ph.removeAttribute("hidden");
    else ph.setAttribute("hidden", "");
  }
  function attachGroupVideos() {
    const mesh = state.groupMesh;
    if (!mesh) return;
    const gen = state.generation;
    const local = $("#localVideo");
    const preview = mesh.activeVideoStream();
    if (local) {
      local.muted = true;
      local.playsInline = true;
      local.setAttribute("playsinline", "");
      if (local.srcObject !== preview) local.srcObject = preview || null;
    }
    for (const p of mesh.listPeers()) {
      const v = app.querySelector(`video[data-peer-id="${p.id}"]`);
      if (v) {
        v.playsInline = true;
        v.setAttribute("playsinline", "");
        const refreshPh = () => { if (gen === state.generation) syncGroupPlaceholder(p.id); };
        v.onloadeddata = refreshPh;
        v.onplaying = refreshPh;
        v.onresize = refreshPh;
        if (v.srcObject !== p.stream) {
          v.srcObject = p.stream;
          if (typeof v.requestVideoFrameCallback === "function") {
            v.requestVideoFrameCallback(() => { refreshPh(); });
          }
        }
        v.play().catch((err) => {
          if (gen !== state.generation) return;
          if (err?.name === "NotAllowedError" && !v.muted) {
            v.muted = true;
            state.autoplayMuted = true;
            v.play().catch(() => {});
            if (state.view === "call" && !$("#videoStage .unmute-banner")) {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = "unmute-banner";
              btn.dataset.action = "unmute-remote";
              btn.textContent = "Audio muted by browser — tap or click to unmute";
              $("#videoStage")?.append(btn);
            }
          }
        });
        if (state.settings?.speakerId && typeof v.setSinkId === "function") {
          v.setSinkId(state.settings.speakerId).catch(() => {});
        }
      }
      syncGroupPlaceholder(p.id);
    }
  }
  async function load() {
    try {
      const isLocalLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
      if (!isLocalLoopback) {
        state.guestMode = true;
        state.nativeControl = false;
        state.discoveryLockedOff = true;
        state.settings = loadGuestSettings();
        state.watchOnly = Boolean(state.settings.watchOnly);
        state.guestReconnectToken = loadGuestReconnectToken();
        let info = null;
        for (let attempt = 0; attempt < 6; attempt++) {
          try {
            info = await lanApi("guest-info", undefined, "GET");
            break;
          } catch (err) {
            if (attempt === 5) throw err;
            await new Promise((r) => setTimeout(r, 500));
          }
        }
        state.guestInfo = info;
        state.version = info.version;
        state.revision = info.revision;
        let wantsAuto = false;
        try {
          wantsAuto = Boolean(state.guestReconnectToken && state.settings.autoReconnect !== false && sessionStorage.getItem(GUEST_AUTORECONNECT_KEY) === "1");
        } catch {}
        if (wantsAuto) state.guestAutoReconnecting = true;
        render();
        const navigation = performance.getEntriesByType("navigation")[0];
        state.timings.uiReadyMs = Math.round(performance.now());
        state.renderMs = Math.round(performance.now() - (navigation?.responseEnd || 0));
        if (wantsAuto) {
          if (info.waiting) {
            stopGuestAutoReconnect(false);
            void join(location.host, "", state.guestReconnectToken);
          } else {
            scheduleGuestAutoReconnect();
          }
        }
        return;
      }
      const data = await api("state", undefined, "GET");
      state.settings = data.settings;
      state.disablePairing = Boolean(data.settings?.defaultNoPairing);
      state.discoveryLockedOff = data.discoveryLockedOff === true;
      state.nativeControl = data.nativeControl === true;
      state.version = data.version;
      state.revision = data.revision;
      state.warning = data.warning;
      if (data.session) {
        state.session = data.session;
        state.disablePairing = data.session.pairingRequired === false;
        state.pendingJoinRequest = data.session.pendingRequest || null;
        state.remoteName =
          data.session.peerName || data.session.hostName || "Peer";
        if (data.session.role === "host" && !data.session.connected) {
          state.ownsSession = true;
          state.phase = "hosting";
          state.view = "waiting";
          runSignals(++state.generation);
          lease();
        } else {
          state.error =
            "A session is active in another tab. End it here if that call has stopped.";
          state.phase = "interrupted";
          state.view = "interrupted";
        }
      }
      render();
      const navigation = performance.getEntriesByType("navigation")[0];
      state.timings.uiReadyMs = Math.round(performance.now());
      state.timings.startupToUiMs = Number.isFinite(data.applicationStartedAtMs)
        ? Math.max(0, Math.round(performance.timeOrigin + performance.now() - data.applicationStartedAtMs)) : null;
      state.renderMs = Math.round(
        performance.now() - (navigation?.responseEnd || 0),
      );

    } catch {
      app.innerHTML =
        '<div class="error">PeerStream could not load its local state. Reload this page.</div>';
    }
  }
  async function start() {
    if (state.phase !== "idle") return;
    state.rehosting = false;
    state.pendingJoinRequest = null;
    state.error = "";
    state.requestId = crypto.randomUUID();
    const gen = ++state.generation;
    state.commandAbort = new AbortController();
    resetCallObservations();
    setPhase("hosting");
    try {
      const session = await api(
        "session/start",
        { requestId: state.requestId, disablePairing: state.disablePairing, allowBrowserGuest: state.allowBrowserGuest, groupMode: state.groupMode, lobbyOnly: state.lobbyOnly },
        "POST",
        state.commandAbort.signal,
      );
      if (gen !== state.generation) return;
      signalingEstablished();
      state.session = { ...session, role: "host", connected: false };
      state.ownsSession = true;
      state.remoteName = session.groupMode ? "Group call" : "Peer";
      state.since = 0;
      if (session.lobbyOnly) {
        // The lobby host coordinates the room without capturing or receiving media.
        state.lobbyPeers = [];
        lease();
        setPhase("pairing");
        setPhase("negotiating");
        setPhase("connected");
        runSignals(gen);
        try {
          const latest = await api("state", undefined, "GET");
          if (gen === state.generation && Array.isArray(latest.session?.roster)) {
            state.lobbyPeers = latest.session.roster;
            if (state.view === "call") render();
          }
        } catch {}
      } else if (session.groupMode) {
        lease();
        await prepareGroupCall(gen, session.selfId || "host", Number(session.selfSeq || 0), []);
        if (gen !== state.generation) return;
        runSignals(gen);
        try {
          const latest = await api("state", undefined, "GET");
          if (gen === state.generation && latest.session?.roster && state.groupMesh) {
            state.groupMesh.syncRoster(latest.session.roster);
          }
        } catch {}
      } else {
        setView("waiting");
        lease();
        runSignals(gen);
      }
    } catch (e) {
      if (gen !== state.generation) return;
      state.error = e.message;
      setPhase("idle");
    }
  }
  async function refreshSettings() {
    if (state.guestMode) return;
    const gen = state.generation;
    try {
      const data = await api("state", undefined, "GET");
      state.settings = data.settings;
      state.discoveryLockedOff = data.discoveryLockedOff === true;
      if (state.view === "home" && gen === state.generation) render();
    } catch {}
  }
  async function join(address, code, token = "", requestApproval = false) {
    if (state.phase !== "idle") return;
    state.error = "";
    state.joinAddress = address;
    state.joinCode = code;
    state.requestId = crypto.randomUUID();
    state.requestingApproval = Boolean(requestApproval);
    const gen = ++state.generation;
    state.commandAbort = new AbortController();
    resetCallObservations();
    setPhase("joining");
    try {
      const s = state.guestMode
        ? await lanApi(
            requestApproval ? "request-join" : "join",
            requestApproval
              ? { name: state.settings?.deviceName || "Browser guest", clientId: getGuestInstanceId() }
              : { code, name: state.settings?.deviceName || "Browser guest", reconnectToken: token, clientId: getGuestInstanceId() },
            "POST",
            state.commandAbort.signal,
          )
        : await api(
            "session/join",
            { address, code, reconnectToken: token, requestApproval: Boolean(requestApproval), requestId: state.requestId },
            "POST",
            state.commandAbort.signal,
          );
      if (gen !== state.generation) return;
      state.requestingApproval = false;
      signalingEstablished();
      if (state.guestMode) {
        state.guestToken = s.token;
        state.guestReconnectToken = s.reconnectToken || token || "";
        saveGuestReconnectToken(state.guestReconnectToken);
        setGuestAutoReconnectSession(state.settings?.autoReconnect !== false);
      }
      state.session = {
        sessionId: s.sessionId,
        role: "client",
        connected: true,
        groupMode: Boolean(s.groupMode),
        address: state.guestMode ? location.host : s.address,
        hostName: s.hostName,
      };
      state.groupMode = Boolean(s.groupMode);
      state.lastPeer = state.guestMode ? null : { address: s.address, name: s.hostName || "Host" };
      state.ownsSession = true;
      state.remoteName = s.hostName || "Host";
      state.since = 0;
      state.observed.pairing = "paired";
      state.observed.peerReachable = true;
      void refreshSettings();
      if (s.groupMode) {
        lease();
        await prepareGroupCall(gen, s.selfId, Number(s.selfSeq || 1), s.roster || s.peers || []);
        if (gen !== state.generation) return;
        runSignals(gen);
      } else {
        setPhase("pairing");
        lease();
        await prepareCall(gen);
        if (gen !== state.generation) return;
        runSignals(gen);
        await makeOffer(false, gen);
      }
    } catch (e) {
      if (gen !== state.generation) return;
      const message = e.message;
      const wasTokenRejected = state.guestMode && token && e.status === 403;
      state.requestingApproval = false;
      state.observed.pairing = state.session ? "paired" : "failed";
      if ((await end()) !== state.generation) return;
      if (wasTokenRejected) {
        clearGuestReconnectToken();
        stopGuestAutoReconnect(true);
      }
      state.error = message;
      setView(state.guestMode || token ? "home" : "join");
    }
  }
  function resetCallObservations() {
    Object.assign(state.observed, {
      peerReachable: null,
      pairing: "idle",
      sdp: "pending",
      gathering: null,
      ice: null,
      dataChannel: null,
      dataRtt: null,
      mediaCapture: null,
      videoReceived: null,
      audioReceived: null,
    });
    state.micOn = true;
    state.camOn = true;
    state.latency.reset();
    state.mediaError = "";
    state.mediaErrorCode = "";
    state.signalingOffline = false;
    state.mediaTests = {};
    state.mediaTesting = false;
    state.stats = null;
    state.statsPrevious = new Map();
    state.pendingCandidates = [];
    state.timings = { uiReadyMs: state.timings.uiReadyMs, startupToUiMs: state.timings.startupToUiMs, connectAt: performance.now() };
    state.frameSample = null;
    state.remoteVideoTimingKind = null;
    state.observed.signalingRtt = null;
    state.speedTestResult = null;
    state.speedTestProgress = "";
    state.lowLatency = { codecPreference: null, receiverBuffer: null, videoProfile: null, jitterTargetMs: 0 };
  }
  function signalingEstablished() {
    state.timings.signalingAt = performance.now();
    state.timings.connectToSignalingMs = Math.round(state.timings.signalingAt - state.timings.connectAt);
  }
  async function captureLocalMedia(gen) {
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: cameraTierForQuality(state.settings?.quality).width },
          height: { ideal: cameraTierForQuality(state.settings?.quality).height },
          frameRate: { ideal: cameraTierForQuality(state.settings?.quality).fps, max: cameraTierForQuality(state.settings?.quality).fps },
          deviceId: state.settings?.cameraId
            ? { exact: state.settings.cameraId }
            : undefined,
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          deviceId: state.settings?.microphoneId
            ? { exact: state.settings.microphoneId }
            : undefined,
        },
      });
    } catch (e) {
      if (gen !== state.generation) return null;
      const failure = captureFailure(e);
      state.mediaError = failure.message;
      state.mediaErrorCode = failure.code;
      state.observed.mediaCapture = "failed";
      throw Error("Camera or microphone access failed. " + failure.message);
    }
    if (gen !== state.generation) {
      stream.getTracks().forEach((t) => t.stop());
      return null;
    }
    state.observed.mediaCapture = "available";
    return stream;
  }
  function setupLocalVideoControllers(pc, stream, gen) {
    const videoTrack = stream?.getVideoTracks()[0] || null;
    const sender = videoTrack ? pc.getSenders().find((s) => s.track === videoTrack) : null;
    const isCurrent = () => gen === state.generation && pc === state.pc;
    state.sharing = videoTrack && sender ? new ScreenShare({
      capture: (constraints) => navigator.mediaDevices.getDisplayMedia(constraints),
      sender, camera: videoTrack, isCurrent,
      onChange: () => {
        if (!isCurrent()) return;
        videoTrack.enabled = state.camOn && !state.sharing.active;
        if (!controlEligible()) state.tools?.revoke();
        state.qualityController?.resetEvidence();
        if (state.sharing.active) {
          state.lowLatency.videoProfile = SCREEN_SHARE_PROFILE.name;
          state.latency.recordEvent("screen_share_start");
          void applyScreenShareProfile(sender, () => isCurrent() && state.sharing?.active);
        } else if (!state.sharing.busy) {
          const tier = CAMERA_TIERS[state.qualityController?.tier ?? 2];
          state.lowLatency.videoProfile = tier.name;
          state.latency.recordEvent("screen_share_stop");
          void applyCameraTier(sender, videoTrack, tier, () => isCurrent() && !state.sharing?.active && !state.sharing?.busy);
        }
        render();
      },
      onError: (message) => status(message),
    }) : null;
    state.qualityController = videoTrack && sender ? new QualityController({
      quality: state.settings?.quality || "automatic",
      isCurrent: () => isCurrent() && !state.sharing?.active && !state.sharing?.busy,
      apply: (tier, stats) => applyCameraTier(sender, videoTrack, tier, () => isCurrent() && !state.sharing?.active && !state.sharing?.busy, stats?.video?.outbound?.limitation === "cpu"),
    }) : null;
    return isCurrent;
  }
  async function prepareGroupCall(gen, selfId, selfSeq = 0, initialPeers = []) {
    if (gen !== state.generation) return;
    state.focusedPeerId = "";
    setPhase("pairing");
    let stream = null;
    if (!state.watchOnly) {
      stream = await captureLocalMedia(gen);
      if (!stream || gen !== state.generation) {
        stream?.getTracks().forEach((t) => t.stop());
        return;
      }
    } else {
      state.observed.mediaCapture = "available";
      state.deviceInfo.camera = "Watch-only mode";
      state.deviceInfo.microphone = "Watch-only mode";
    }
    void acquireWakeLock();
    const mesh = new GroupMesh({
      selfId,
      selfSeq,
      localStream: stream,
      watchOnly: state.watchOnly,
      sendSignal: (type, payload, to) =>
        sendSignal(type, payload, gen, () => gen === state.generation && state.groupMesh === mesh, to),
      onChange: () => {
        if (gen !== state.generation || state.groupMesh !== mesh) return;
        if (state.view === "call") render();
        else attachGroupVideos();
      },
      onStatus: status,
    });
    state.groupMesh = mesh;
    mesh.syncRoster(initialPeers);
    setPhase("negotiating");
    setPhase("connected");
    void inspectDevices();
  }
  async function applyWatchOnlyMidCall(enabled) {
    const pc = state.pc;
    const gen = state.generation;
    if (!pc) return;
    if (enabled) {
      state.tools?.revoke();
      state.sharing?.dispose();
      state.sharing = null;
      state.qualityController = null;
      for (const sender of pc.getSenders()) {
        try { await sender.replaceTrack(null); } catch {}
      }
      if (gen !== state.generation || pc !== state.pc) return;
      state.localStream?.getTracks().forEach((t) => t.stop());
      state.localStream = null;
      state.videoLayout = "pip";
      state.lowLatency.videoProfile = "watch-only";
      state.deviceInfo.camera = "Watch-only mode";
      state.deviceInfo.microphone = "Watch-only mode";
      const local = $("#localVideo");
      if (local) local.srcObject = null;
      state.tools?.sendMediaState(true);
      refreshPeerTools();
      return;
    }
    const stream = await captureLocalMedia(gen);
    if (!stream || gen !== state.generation || pc !== state.pc) {
      stream?.getTracks().forEach((t) => t.stop());
      return;
    }
    state.localStream = stream;
    state.camOn = true;
    state.micOn = true;
    let needsNegotiation = false;
    const transceivers = pc.getTransceivers();
    for (const track of stream.getTracks()) {
      if (track.kind === "video" && "contentHint" in track) track.contentHint = "motion";
      const match = transceivers.find(
        (t) => t.receiver?.track?.kind === track.kind || t.sender?.track?.kind === track.kind,
      );
      if (match?.sender) {
        await match.sender.replaceTrack(track);
        if (match.direction === "recvonly" || match.currentDirection === "recvonly") {
          match.direction = "sendrecv";
          needsNegotiation = true;
        }
      } else {
        pc.addTrack(track, stream);
        needsNegotiation = true;
      }
    }
    if (gen !== state.generation || pc !== state.pc) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    setupLocalVideoControllers(pc, stream, gen);
    state.lowLatency.videoProfile = cameraTierForQuality(state.settings?.quality).name;
    if (needsNegotiation) await makeOffer(false, gen);
    state.tools?.sendMediaState(false);
    attachVideos();
    refreshPeerTools();
    void inspectDevices();
  }
  async function prepareCall(gen) {
    if (gen !== state.generation) return;
    if (!state.observed.browserSupported)
      throw Error(
        "This browser lacks required WebRTC or capture features. Use a current browser.",
      );
    let stream = null;
    if (!state.watchOnly) {
      stream = await captureLocalMedia(gen);
      if (!stream) return;
    } else {
      state.observed.mediaCapture = "available";
      state.deviceInfo.camera = "Watch-only mode";
      state.deviceInfo.microphone = "Watch-only mode";
    }
    state.setupStarted = performance.now();
    state.localStream = stream;
    state.remoteStream = new MediaStream();
    state.pendingCandidates = [];
    void acquireWakeLock();
    const pc = new RTCPeerConnection({ iceServers: [] });
    state.pc = pc;
    if (stream) {
      stream.getTracks().forEach((track) => {
        if (track.kind === "video" && "contentHint" in track) track.contentHint = "motion";
        pc.addTrack(track, stream);
      });
    } else {
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.addTransceiver("audio", { direction: "recvonly" });
    }
    state.lowLatency.codecPreference = preferLowLatencyCodecs(pc);
    state.lowLatency.videoProfile = state.watchOnly ? "watch-only" : cameraTierForQuality(state.settings?.quality).name;
    const isCurrent = setupLocalVideoControllers(pc, stream, gen);
    const graceMs = (state.settings?.reconnectGraceSeconds || 30) * 1000;
    state.recovery = new RecoveryController({
      graceMs,
      retryWindowMs: state.settings?.reconnectIndefinitely ? Infinity : Math.max(300000, graceMs),
      restart: async (valid) => {
        if (!isCurrent() || !valid()) return;
        if (state.session.role === "client") await makeOffer(true, gen, valid);
        else await sendSignal("restart", {}, gen, valid);
      },
      onState: (phase) => {
        if (gen === state.generation) {
          if (phase === "waiting_reconnect" || phase === "reconnecting") {
            clearTimeout(state.setupTimer);
            state.pendingCandidates = [];
            state.qualityController?.resetEvidence();
          }
          state.latency.recordEvent(phase, { attempts: state.recovery?.attempts, elapsedSeconds: state.recovery?.elapsedSeconds() });
          setPhase(phase);
        }
      },
    });
    pc.ontrack = (e) => {
      if (gen !== state.generation) return;
      const receiverHint = configureLowLatencyReceiver(e.receiver, 0);
      if (e.track?.kind === "video" || !state.lowLatency.receiverBuffer) state.lowLatency.receiverBuffer = receiverHint;
      for (const track of e.streams[0]?.getTracks() || [e.track]) {
        if (!state.remoteStream.getTracks().includes(track))
          state.remoteStream.addTrack(track);
        if (track.kind === "video") {
          track.onunmute = () => { if (gen === state.generation) syncVideoPlaceholder(); };
        }
      }
      attachVideos();
    };
    pc.onicecandidate = (e) => {
      if (e.candidate && gen === state.generation)
        sendSignal("candidate", e.candidate.toJSON(), gen).catch(
          () => { if (gen === state.generation) showSignalError(); },
        );
    };
    pc.onicegatheringstatechange = () => {
      if (gen === state.generation)
        state.observed.gathering = pc.iceGatheringState;
    };
    const releaseToolsForDisconnect = () => {
      state.tools?.revoke();
      state.tools?.release();
      if (state.tools) { state.tools.controlling = false; state.tools.remoteToken = ""; }
    };
    pc.oniceconnectionstatechange = () => {
      if (gen !== state.generation) return;
      state.observed.ice = pc.iceConnectionState;
      if (["connected", "completed"].includes(pc.iceConnectionState)) {
        if (state.timings.iceAt == null) {
          state.timings.iceAt = performance.now();
          state.timings.signalingToIceMs = Math.round(state.timings.iceAt - state.timings.signalingAt);
        }
        if (pc.connectionState === "connected") state.recovery?.connected();
      } else if (pc.iceConnectionState === "disconnected") {
        releaseToolsForDisconnect();
        state.qualityController?.resetEvidence();
        state.recovery?.disconnected();
      } else if (pc.iceConnectionState === "failed") {
        releaseToolsForDisconnect();
        state.recovery?.failed();
      }
    };
    pc.onconnectionstatechange = () => {
      if (gen !== state.generation) return;
      if (pc.connectionState === "connected") {
        clearTimeout(state.setupTimer);
        if (!state.connectedAt) state.connectedAt = Date.now();
        state.callSetupMs = Math.round(performance.now() - state.setupStarted);
        state.error = "";
        state.recovery.connected();
        refreshPeerTools();
        updateStageHud();
        void acquireWakeLock();
        const remote = $("#remoteVideo");
        if (remote && remote.paused && state.remoteStream?.getVideoTracks().some(t => t.readyState === "live")) {
          remote.play().catch(() => {});
        }
        syncVideoPlaceholder();
        void state.qualityController?.sample(null);
        void prioritizeAudio(pc, isCurrent);
      } else if (pc.connectionState === "disconnected") {
        releaseToolsForDisconnect();
        state.qualityController?.resetEvidence();
        state.recovery.disconnected();
      } else if (pc.connectionState === "failed") {
        releaseToolsForDisconnect();
        state.recovery.failed();
      } else if (pc.connectionState === "closed" && pc === state.pc) {
        releaseToolsForDisconnect();
        setPhase("interrupted");
      }
    };
    if (state.session.role === "client") {
      wireData(pc.createDataChannel("diagnostics", { ordered: false, maxRetransmits: 0 }), gen);
      wireTools(pc.createDataChannel("peer-tools"), gen);
      wireSpeedTest(pc.createDataChannel("speed-test"), gen);
    } else pc.ondatachannel = (e) => {
      if (e.channel.label === "diagnostics") wireData(e.channel, gen);
      else if (e.channel.label === "peer-tools" && !state.tools) wireTools(e.channel, gen);
      else if (e.channel.label === "speed-test" && !state.speedTest) wireSpeedTest(e.channel, gen);
      else e.channel.close();
    };
    setPhase("negotiating");
    state.setupTimer = setTimeout(() => {
      if (gen === state.generation && pc.connectionState !== "connected") {
        state.error =
          "Call setup timed out. Check peer permissions and LAN reachability in Connection Doctor.";
        setPhase("interrupted");
      }
    }, 20000);
    void inspectDevices();
  }
  function wireSpeedTest(channel, gen) {
    if (gen !== state.generation) { channel.close(); return; }
    state.speedTest = new SpeedTest({
      channel,
      current: () => gen === state.generation && Boolean(state.pc),
      onProgress: message => {
        if (gen !== state.generation) return;
        state.speedTestProgress = message;
        if (state.view === "doctor") {
          const box = $("#speedTestMetrics");
          if (box) box.innerHTML = speedTestMetrics();
        }
      },
      onChange: () => {
        if (gen === state.generation && state.view === "doctor") renderDoctorMetrics();
      },
    });
  }
  function wireTools(channel, gen) {
    const sessionId = state.session.sessionId, requestId = state.requestId;
    if (gen !== state.generation) { channel.close(); return; }
    state.tools = new PeerTools({ channel,
      current: () => gen === state.generation && Boolean(state.pc),
      eligible: controlEligible,
      getMediaState: () => ({ watchOnly: state.watchOnly }),
      local: (action, token, event) => api("control", { sessionId, requestId, action, token, ...(event ? { event } : {}) }),
      changed: () => { if (gen === state.generation) refreshPeerTools(); },
      error: message => status(message),
    });
  }
  function wireData(channel, gen) {
    let timer = null;
    let sent = null;
    const tick = () => {
      if (gen !== state.generation || channel.readyState !== "open") return;
      state.observed.dataRtt = null;
      if (channel.bufferedAmount === 0) {
        sent = performance.now();
        try { channel.send("ping:" + sent); } catch {}
      }
      timer = setTimeout(tick, state.view === "doctor" && state.technicalOpen ? POLICY.technicalSampleMs : POLICY.normalSampleMs);
    };
    channel.onmessage = (e) => {
      if (
        gen !== state.generation ||
        typeof e.data !== "string" ||
        e.data.length > 128
      )
        return;
      const [kind, value] = e.data.split(":");
      const timestamp = Number(value);
      if (!Number.isFinite(timestamp)) return;
      if (kind === "ping" && channel.readyState === "open" && channel.bufferedAmount === 0) {
        try { channel.send("pong:" + value); } catch {}
      }
      else if (kind === "pong" && timestamp === sent)
        state.observed.dataRtt = Math.round(performance.now() - sent);
    };
    channel.onopen = () => {
      if (gen !== state.generation) return;
      state.observed.dataChannel = "open";
      tick();
    };
    channel.onclose = () => {
      clearTimeout(timer);
      if (gen === state.generation) state.observed.dataChannel = "closed";
    };
    channel.onerror = () => {
      if (gen === state.generation) state.observed.dataChannel = "error";
    };
  }
  async function makeOffer(restart, gen = state.generation, valid = () => true) {
    const pc = state.pc;
    if (!pc || gen !== state.generation || !valid() || !["stable", "have-local-offer"].includes(pc.signalingState)) return;
    const operation = ++state.offerOperation;
    const current = () => gen === state.generation && pc === state.pc && operation === state.offerOperation && valid();
    if (restart && pc.signalingState === "have-local-offer") {
      try { await pc.setLocalDescription({ type: "rollback" }); } catch {}
      if (!current()) return;
    }
    const offer = await pc.createOffer(
      restart ? { iceRestart: true } : undefined,
    );
    if (!current()) return;
    await pc.setLocalDescription(offer);
    if (!current()) return;
    await sendSignal("offer", { type: offer.type, sdp: offer.sdp }, gen, current);
  }
  async function sendSignal(type, payload, gen = state.generation, valid = () => true, to = "") {
    if (gen !== state.generation || !valid() || !state.session) return;
    const start = performance.now();
    try {
      const body = { version: 1, sessionId: state.session.sessionId, type, payload, ...(to ? { to } : {}) };
      if (state.guestMode) {
        await lanApi("signal", body, "POST", state.commandAbort?.signal, state.guestToken);
      } else {
        await api("signal", body, "POST", state.commandAbort?.signal);
      }
    }
    catch (error) {
      if (gen === state.generation && valid()) showSignalError();
      throw error;
    }
    if (gen === state.generation && valid()) {
      state.lastSignalingAt = Date.now();
      if (
        state.session?.role === "client" ||
        state.settings?.advanced?.relayAddress
      )
        state.observed.signalingRtt = Math.round(performance.now() - start);
      state.observed.peerReachable = true;
    }
  }
  function clearSignalError() {
    clearTimeout(state.signalingWarningTimer);
    state.signalingWarningTimer = null;
    state.signalingOffline = false;
    state.signalingWarning = false;
    state.error = "";
  }
  function showSignalError() {
    state.signalingOffline = true;
    state.observed.peerReachable = false;
    // ICE is authoritative for media recovery. A failed control request must
    // never restart a connected media path or flash duplicate error banners.
    if (state.pc && state.pc.connectionState !== "connected") {
      state.recovery?.disconnected();
      return;
    }
    if (state.signalingWarningTimer !== null || state.signalingWarning) return;
    const gen = state.generation;
    state.signalingWarningTimer = setTimeout(() => {
      state.signalingWarningTimer = null;
      if (gen !== state.generation || !state.signalingOffline) return;
      state.signalingWarning = true;
      render();
    }, SIGNAL_WARNING_DELAY_MS);
  }
  async function runSignals(gen) {
    if (state.signalsGeneration === gen) return;
    state.signalsGeneration = gen;
    let failures = 0;
    try {
      while (gen === state.generation && state.session) {
        const controller = new AbortController();
        state.pollAbort = controller;
        try {
          // An idle long poll may take 25 seconds even after the network is
          // healthy again. A short control probe lets the grace period end early.
          if (state.signalingOffline && (state.session.role === "client" || state.settings?.advanced?.relayAddress)) {
            try {
              let probe;
              if (state.guestMode) {
                const t0 = performance.now();
                await lanApi("health", undefined, "GET", controller.signal);
                probe = { reachable: true, rttMs: Math.round(performance.now() - t0) };
              } else {
                probe = await api("peer/probe", { address: state.session.address }, "POST", controller.signal);
              }
              if (gen !== state.generation) return;
              if (probe.reachable) {
                clearSignalError();
                state.observed.peerReachable = true;
                state.observed.signalingRtt = probe.rttMs;
                if (state.pc?.connectionState === "connected" && state.phase === "waiting_reconnect") state.recovery?.connected();
                else if (state.phase === "waiting_reconnect" && state.pc && (state.recovery?.attempts > 0 || state.pc.connectionState === "failed")) state.recovery?.networkReturned();
                else render();
              }
            } catch { if (gen !== state.generation) return; }
          }
          const pollQuery = "signals?since=" + state.since + "&sessionId=" + encodeURIComponent(state.session.sessionId) + "&version=1";
          const events = state.guestMode
            ? await lanApi(pollQuery, undefined, "GET", controller.signal, state.guestToken)
            : await api(pollQuery, undefined, "GET", controller.signal);
          if (gen !== state.generation) return;
          failures = 0;
          if (state.signalingOffline) {
            clearSignalError();
            if (state.pc?.connectionState === "connected" && state.phase === "waiting_reconnect") state.recovery?.connected();
            else if (state.phase === "waiting_reconnect" && state.pc && (state.recovery?.attempts > 0 || state.pc.connectionState === "failed")) state.recovery?.networkReturned();
            else render();
          }
          state.lastSignalingAt = Date.now();
          // A local host poll proves local health; remote activity comes from its backend.
          if (
            state.session.role === "client" ||
            state.settings?.advanced?.relayAddress
          )
            state.observed.peerReachable = true;
          for (const event of events) {
            if (gen !== state.generation) return;
            if (
              event.version !== 1 ||
              event.sessionId !== state.session.sessionId
            )
              continue;
            state.since = Math.max(state.since, event.id);
            await handleSignal(event, gen);
          }
        } catch (e) {
          if (gen !== state.generation) return;
          const staleClientSession = state.session?.role === "client" && state.pc?.connectionState !== "connected" && (e.message === "Session authorization failed." || e.message === "Stale signaling session.");
          if (
            e.message === "The session ended or expired." ||
            e.message.includes("session changed") ||
            staleClientSession
          ) {
            if ((await end()) !== state.generation) return;
            state.error = staleClientSession ? "The host session ended or restarted. Reconnect if the host is waiting." : e.message;
            setView("home");
            return;
          }
          showSignalError();
          if (!state.pc && ++failures >= 3) { state.error = e.message; setPhase("interrupted"); return; }
          // Retry only within the controlled grace/restart window. Session and
          // media remain owned; a timeout never ends the call automatically.
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    } finally {
      if (state.signalsGeneration === gen) state.signalsGeneration = 0;
    }
  }
  async function handleSignal(event, gen) {
    if (gen !== state.generation) return;
    if (event.type === "join_request") {
      state.pendingJoinRequest = event.payload || null;
      if (state.view === "waiting" || (state.view === "call" && (state.groupMesh || isLobbyHost()))) render();
      status("Connection request from " + (event.payload?.name || "Peer"));
      return;
    }
    if (event.type === "join_request_cleared") {
      if (state.pendingJoinRequest) {
        state.pendingJoinRequest = null;
        if (state.view === "waiting" || (state.view === "call" && (state.groupMesh || isLobbyHost()))) render();
      }
      return;
    }
    if (isLobbyHost()) {
      if (event.type === "roster") {
        state.pendingJoinRequest = null;
        state.lobbyPeers = Array.isArray(event.payload?.peers) ? event.payload.peers : [];
        state.session.connected = state.lobbyPeers.length > 0;
        if (state.view === "call") render();
        return;
      }
      if (event.type === "peer_joined" || event.type === "peer_left") {
        if (event.type === "peer_joined") state.pendingJoinRequest = null;
        status((event.payload?.name || "Peer") + (event.type === "peer_joined" ? " joined the lobby" : " left the lobby"));
        return;
      }
      if (["offer", "answer", "candidate", "restart"].includes(event.type)) return;
    }
    if (state.groupMesh) {
      if (event.type === "roster") {
        state.pendingJoinRequest = null;
        state.groupMesh.syncRoster(event.payload?.peers || []);
        return;
      }
      if (event.type === "peer_joined") {
        state.pendingJoinRequest = null;
        const peerSeq = Number(event.payload?.seq || 0);
        const shouldOffer = state.groupMesh.selfSeq > peerSeq;
        state.groupMesh.addPeer(event.payload?.id, event.payload?.name || "Peer", shouldOffer, event.payload?.address || "");
        status((event.payload?.name || "Peer") + " joined the group");
        return;
      }
      if (event.type === "peer_left") {
        state.groupMesh.removePeer(event.payload?.id);
        status((event.payload?.name || "Peer") + " left the group");
        return;
      }
      if (["offer", "answer", "candidate", "restart"].includes(event.type)) {
        try {
          await state.groupMesh.handleSignal(event);
        } catch {}
        return;
      }
    }
    if (event.type === "joined") {
      state.pendingJoinRequest = null;
      state.session.connected = true;
      state.session.peerAddress = event.payload?.address || "";
      state.remoteName = event.payload?.name || "Peer";
      state.error = "";
      state.observed.pairing = "paired";
      state.observed.peerReachable = true;
      setPhase("pairing");
      try {
        await prepareCall(gen);
      } catch (e) {
        if (gen === state.generation) {
          state.error = e.message;
          setPhase("interrupted");
        }
      }
      return;
    }
    if (event.type === "expired" || event.type === "hangup") {
      const message =
        event.type === "expired"
          ? "The waiting session expired. Start a new session."
          : "The peer ended the session.";
      const rehost = event.type === "hangup" && state.session?.role === "host" && state.ownsSession;
      const drainMs = state.settings?.advanced?.relayAddress ? APPLIANCE_DRAIN_MS : HOST_DRAIN_MS;
      const ended = await end();
      if (ended !== state.generation) return;
      if (rehost) {
        state.rehosting = true;
        setView("rehosting");
        // Let the old listener drain its final hangup before reusing its port.
        await new Promise(resolve => setTimeout(resolve, drainMs));
        if (ended !== state.generation || state.phase !== "idle") return;
        await start();
      } else {
        state.error = event.type === "hangup" ? "" : message;
        if (event.type === "hangup" && state.guestMode) stopGuestAutoReconnect(true);
        setView("home");
        if (event.type === "hangup") status(message);
      }
      return;
    }
    const pc = state.pc;
    if (!pc) return;
    try {
      if (event.type === "offer") {
        state.error = "";
        await pc.setRemoteDescription(event.payload);
        if (gen !== state.generation) return;
        await flushCandidates(pc, gen);
        const answer = await pc.createAnswer();
        if (gen !== state.generation) return;
        await pc.setLocalDescription(answer);
        if (gen !== state.generation) return;
        await sendSignal("answer", { type: answer.type, sdp: answer.sdp }, gen);
        if (gen === state.generation && pc === state.pc) state.observed.sdp = "complete";
      } else if (event.type === "answer") {
        await pc.setRemoteDescription(event.payload);
        if (gen !== state.generation) return;
        await flushCandidates(pc, gen);
        if (gen === state.generation && pc === state.pc) state.observed.sdp = "complete";
      } else if (event.type === "candidate") {
        if (
          pc.remoteDescription &&
          (!event.payload?.usernameFragment ||
            pc.remoteDescription.sdp.includes(
              "a=ice-ufrag:" + event.payload.usernameFragment,
            ))
        )
          await pc.addIceCandidate(event.payload);
        else if (state.pendingCandidates.length < 128)
          state.pendingCandidates.push(event.payload);
      } else if (event.type === "restart" && state.session.role === "client") {
        if (!(pc.signalingState === "have-local-offer" && state.recovery?.active)) {
          await makeOffer(true, gen);
        }
      }
    } catch {
      if (gen === state.generation) {
        if (state.signalingOffline) { showSignalError(); return; }
        state.observed.sdp = "failed";
        state.error =
          "The direct connection could not be negotiated. Retry or open Connection Doctor.";
        setPhase("interrupted");
      }
    }
  }
  async function flushCandidates(pc, gen) {
    for (const candidate of state.pendingCandidates.splice(0)) {
      if (gen !== state.generation) return;
      if (
        candidate?.usernameFragment &&
        !pc.remoteDescription.sdp.includes(
          "a=ice-ufrag:" + candidate.usernameFragment,
        )
      )
        continue;
      await pc.addIceCandidate(candidate);
    }
  }
  async function recover() {
    if (!state.pc) return;
    state.error = "";
    if (state.pc.connectionState === "connected" && state.phase === "connected") {
      state.recovery?.connected();
      setPhase("connected");
      runSignals(state.generation);
      return;
    }
    clearTimeout(state.setupTimer);
    const attempt = state.recovery?.attempt(true);
    runSignals(state.generation);
    await attempt;
  }
  async function end() {
    const sessionId = state.session?.sessionId || "",
      requestId = state.requestId,
      guestToken = state.guestToken;
    state.guestToken = "";
    state.clipboardOpen = false;
    state.clipboardDraft = "";
    $("#clipboardDialog")?.close();
    $("#clipboardDialog")?.remove();
    state.tools?.dispose();
    state.tools = null;
    state.speedTest?.dispose();
    state.speedTest = null;
    state.speedTestProgress = "";
    state.clipboardOpen = false;
    state.clipboardDraft = "";
    const endedGeneration = ++state.generation;
    state.rehosting = false;
    state.pendingJoinRequest = null;
    state.requestingApproval = false;
    clearTimeout(state.stageIdleTimer);
    state.stageIdleTimer = null;
    state.stageIdle = false;
    void releaseWakeLock();
    clearSignalError();
    state.pollAbort?.abort();
    state.commandAbort?.abort();
    state.pollAbort = null;
    clearTimeout(state.setupTimer);
    state.recovery?.dispose();
    if (state.pc) {
      state.pc.close();
      state.pc = null;
    }
    state.sharing?.dispose();
    state.sharing = null;
    state.groupMesh?.dispose();
    state.groupMesh = null;
    state.focusedPeerId = "";
    state.groupMode = false;
    state.lobbyPeers = [];
    state.localStream?.getTracks().forEach((t) => t.stop());
    state.localStream = null;
    state.remoteStream = null;
    state.mediaTesting = false;
    state.pendingCandidates = [];
    state.stats = null;
    state.statsPrevious = new Map();
    state.since = 0;
    clearTimeout(state.statsTimer);
    state.qualityController = null;
    state.frameSample = null;
    state.renderedFrames = null;
    state.offerOperation++;
    for (const id of ["remoteVideo", "localVideo"]) {
      const video = $("#" + id);
      if (video) { video.srcObject = null; video.remove(); }
    }
    for (const gv of document.querySelectorAll("video[data-peer-id]")) {
      gv.srcObject = null;
      gv.remove();
    }
    state.connectedAt = 0;
    state.videoLayout = "pip";
    state.autoplayMuted = false;
    state.session = null;
    state.ownsSession = false;
    state.requestId = "";
    setPhase("idle");
    try {
      if (state.guestMode) {
        if (sessionId && guestToken) {
          await fetch("/lan/v1/signal", {
            method: "POST",
            keepalive: true,
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + guestToken },
            body: JSON.stringify({ version: 1, sessionId, type: "hangup" }),
          }).catch(() => {});
        }
        try {
          state.guestInfo = await lanApi("guest-info", undefined, "GET");
          if (state.view === "home" && endedGeneration === state.generation) render();
        } catch {}
      } else {
        await api("session/end", { sessionId, requestId });
        await refreshSettings();
      }
    } catch (e) {
      if (endedGeneration === state.generation) status(e.message);
    }
    return endedGeneration;
  }
  async function openDoctor() {
    if (state.view !== "doctor") state.doctorFrom = state.view;
    state.view = "doctor";
    render();
    await refreshDiagnostics();
    await collectStats();
    if (state.view === "doctor") renderDoctorMetrics();
  }
  async function refreshDiagnostics() {
    const gen = state.generation;
    try {
      if (state.guestMode) {
        const h = await lanApi("health", undefined, "GET");
        if (gen !== state.generation) return;
        state.observed.localOK = h.ok === true;
        state.observed.configValid = true;
        state.nativeControl = false;
        state.observed.listener = "HTTPS guest";
        state.observed.peerReachable = h.ok === true;
      } else {
        const h = await api("health", undefined, "GET");
        if (gen !== state.generation) return;
        state.observed.localOK = h.ok === true;
        state.observed.configValid = h.configValid;
        const nativeChanged = state.nativeControl !== (h.nativeControl === true);
        state.nativeControl = h.nativeControl === true;
        if (nativeChanged) {
          if (!state.nativeControl) state.tools?.revoke();
          refreshPeerTools();
        }
        state.observed.listener = h.listener;
        state.backendReadyMs = h.backendReadyMs;
        if (
          state.session?.role === "host" &&
          !state.settings?.advanced?.relayAddress
        ) {
          state.observed.peerReachable =
            h.peerSignalAgeMs != null && h.peerSignalAgeMs < 35000 ? true : null;
        }
      }
    } catch {
      if (gen !== state.generation) return;
      state.observed.localOK = false;
    }
    if (gen !== state.generation) return;
    await inspectDevices();
    if (gen !== state.generation) return;
  }
  function renderDoctorMetrics() {
    const container = $("#doctorMetrics");
    if (!container) return;
    const details = $("#technicalDetails"), debug = $("#debugDetails");
    const changed = details && state.technicalOpen !== details.open;
    if (details) state.technicalOpen = details.open;
    if (debug) state.debugOpen = debug.open;
    const open = state.technicalOpen;
    const focusedSummary = document.activeElement === $("#technicalDetails summary")
      ? "#technicalDetails summary" : document.activeElement === $("#debugDetails summary") ? "#debugDetails summary" : null;
    const scrollPositions = [];
    for (let node = container.parentElement; node; node = node.parentElement)
      scrollPositions.push([node, node.scrollTop, node.scrollLeft]);
    container.innerHTML = doctorMetrics();
    const latency = $("#latencyMetrics");
    if (latency && state.latencyOpen) latency.innerHTML = latencyMetrics();
    const speedBox = $("#speedTestMetrics");
    if (speedBox) speedBox.innerHTML = speedTestMetrics();
    const speedBtn = $("[data-action=speed-test]");
    if (speedBtn) {
      speedBtn.disabled = !state.speedTest?.ready || Boolean(state.speedTest?.running);
      speedBtn.textContent = state.speedTest?.running ? "Testing…" : "Run speed test";
    }
    if (open && $("#technicalDetails")) $("#technicalDetails").open = true;
    if (focusedSummary) $(focusedSummary)?.focus({ preventScroll: true });
    for (const [node, top, left] of scrollPositions) { node.scrollTop = top; node.scrollLeft = left; }
    if (changed) scheduleStats();
  }
  function browserFamily() {
    const ua = navigator.userAgent;
    return /Edg\//.test(ua)
      ? "Edge"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrom(e|ium)\//.test(ua)
          ? "Chromium"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Unavailable";
  }
  function osFamily() {
    const ua = navigator.userAgent;
    return /Windows/.test(ua)
      ? "Windows"
      : /Android/.test(ua)
        ? "Android"
        : /Linux/.test(ua)
          ? "Linux"
          : /Mac/.test(ua)
            ? "macOS"
            : "Unavailable";
  }
  async function inspectDevices() {
    if (state.watchOnly) {
      state.deviceInfo.camera = "Watch-only mode";
      state.deviceInfo.microphone = "Watch-only mode";
      return;
    }
    const gen = state.generation;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const permissions = await mediaPermissions(navigator.permissions);
      if (gen !== state.generation) return;
      state.permissions = permissions;
      for (const [kind, key] of [
        ["videoinput", "camera"],
        ["audioinput", "microphone"],
      ]) {
        const tracks =
          key === "camera"
            ? state.localStream?.getVideoTracks()
            : state.localStream?.getAudioTracks();
        state.deviceInfo[key] = tracks?.some((t) => t.readyState === "live")
          ? "Capture available"
          : state.mediaTests[key]?.available === true
            ? "Access succeeded in media test"
            : state.mediaTests[key]?.available === false
              ? `Capture failed (${state.mediaTests[key].code})`
              : permissions[key] === "denied"
                ? "Access blocked; check site and Windows permissions"
                : devices.some((d) => d.kind === kind)
                  ? "Detected; capture not tested"
                  : "Not detected; device or permission unavailable";
      }
    } catch {
      if (gen !== state.generation) return;
      state.deviceInfo.camera = "Unavailable";
      state.deviceInfo.microphone = "Unavailable";
    }
  }
  async function collectStats() {
    const pc = state.pc,
      gen = state.generation;
    if (!pc || state.statsBusy === pc) return;
    state.statsBusy = pc;
    try {
      const reports = await pc.getStats();
      if (gen !== state.generation || pc !== state.pc) return;
      state.observed.ice = pc.iceConnectionState;
      state.observed.gathering = pc.iceGatheringState;
      const result = analyzeStats(reports, state.statsPrevious);
      state.stats = result.stats;
      state.latency.record(state.stats, state.observed, pc.connectionState, state.sharing?.active, Date.now(), {
        iceState: pc.iceConnectionState,
        videoProfile: state.lowLatency.videoProfile,
        jitterTargetMs: state.lowLatency.jitterTargetMs,
      });
      if (state.connectedAt && Date.now() - state.connectedAt > 5000) {
        const frames = state.stats.video.inbound?.frames;
        const packets = state.stats.audio.inbound?.packets;
        state.observed.videoReceived = frames == null ? null : frames > 0;
        state.observed.audioReceived = packets == null ? null : packets > 0;
      }
      state.statsPrevious = result.previous;
      const v = state.stats.video.inbound;
      const remote = $("#remoteVideo"), now = performance.now();
      const playback = remote?.getVideoPlaybackQuality?.();
      const current = { timestamp: now, frames: state.renderedFrames, dropped: playback?.droppedVideoFrames, visible: state.view === "call" && !document.hidden };
      const old = state.frameSample;
      if (v && old && current.visible && old.visible && now > old.timestamp) {
        if (current.frames != null && old.frames != null && current.frames >= old.frames)
          v.renderedFps = Number((1000 * (current.frames - old.frames) / (now - old.timestamp)).toFixed(2));
        if (current.dropped != null && old.dropped != null && current.dropped >= old.dropped)
          v.displayDrops = current.dropped - old.dropped;
      }
      state.frameSample = current;
      if (state.timings.iceAt != null && state.timings.iceToAudioMs == null && state.stats.audio.inbound?.packets > 0)
        state.timings.iceToAudioMs = Math.max(0, Math.round(now - state.timings.iceAt));
      state.stats.health = mediaHealth(state.stats, ["waiting_reconnect", "reconnecting"].includes(state.phase) || pc.connectionState !== "connected");
      if (remote && remote.paused && state.remoteStream?.getVideoTracks().some(t => t.readyState === "live")) {
        remote.play().catch(() => {});
      }
      if (pc.connectionState === "connected") {
        const nextJitter = adaptiveJitterTargetMs(state.stats, state.lowLatency.jitterTargetMs);
        if (nextJitter !== state.lowLatency.jitterTargetMs) {
          state.lowLatency.jitterTargetMs = nextJitter;
          state.latency.recordEvent("jitter_target_change", { jitterTargetMs: nextJitter });
          for (const r of pc.getReceivers()) {
            const hint = configureLowLatencyReceiver(r, nextJitter);
            if (r.track?.kind === "video" || !state.lowLatency.receiverBuffer) state.lowLatency.receiverBuffer = hint;
          }
        }
      }
      await state.qualityController?.sample(state.stats, pc.connectionState === "connected" && state.phase === "connected" && state.camOn);
    } catch {} finally {
      if (state.statsBusy === pc) state.statsBusy = null;
    }
  }
  function report() {
    return diagnosticReport({
      version: state.version || "0.1.0",
      os: osFamily(),
      browser: browserFamily(),
      role: state.session?.role || "Idle",
      peer:
        state.session?.role === "host" &&
        !state.settings?.advanced?.relayAddress
          ? state.session.peerAddress
          : state.session?.address,
      observed: state.observed,
      stats: state.stats,
      devices: state.deviceInfo,
      timings: state.timings,
    });
  }
  async function fillDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      for (const [kind, id] of [
        ["videoinput", "cameraSelect"],
        ["audioinput", "micSelect"],
        ["audiooutput", "speakerSelect"],
      ]) {
        const sel = $("#" + id);
        if (!sel) continue;
        for (const d of devices.filter((x) => x.kind === kind)) {
          const o = document.createElement("option");
          o.value = d.deviceId;
          o.textContent = d.label || `${kind} ${sel.options.length}`;
          sel.append(o);
        }
        const setting = {
          cameraSelect: "cameraId",
          micSelect: "microphoneId",
          speakerSelect: "speakerId",
        }[id];
        sel.value = state.settings?.[setting] || "";
      }
    } catch {}
  }
  async function lease() {
    if (state.guestMode) return;
    try {
      await api("lease", {
        sessionId: state.ownsSession ? state.session?.sessionId || "" : "",
      });
    } catch {}
  }
  setInterval(lease, 15000);
  lease();
  document.addEventListener("visibilitychange", lease);
  window.addEventListener("pageshow", lease);
  function scheduleStats() {
    clearTimeout(state.statsTimer);
    if (!state.pc) return;
    const gen = state.generation;
    const measuringFirstAudio = state.timings.iceAt != null && state.timings.iceToAudioMs == null && performance.now() - state.timings.iceAt < 5000;
    const interval = (state.view === "doctor" && state.technicalOpen) || measuringFirstAudio ? POLICY.technicalSampleMs : POLICY.normalSampleMs;
    state.statsTimer = setTimeout(async () => {
      if (gen !== state.generation) return;
      await collectStats();
      if (gen !== state.generation) return;
      if (state.view === "doctor") renderDoctorMetrics();
      updateStageHud();
      scheduleStats();
    }, interval);
  }
  document.addEventListener("toggle", (e) => {
    if (e.target === $("#technicalDetails")) {
      const changed = state.technicalOpen !== e.target.open;
      state.technicalOpen = e.target.open;
      if (changed) scheduleStats();
    } else if (e.target === $("#debugDetails")) state.debugOpen = e.target.open;
    else if (e.target === $("#latencyDetails")) {
      const opened = !state.latencyOpen && e.target.open;
      state.latencyOpen = e.target.open;
      if (opened) $("#latencyMetrics").innerHTML = latencyMetrics();
    }
    else if (e.target === $("#speedTestDetails")) state.speedTestOpen = e.target.open;
  }, true);
  // Local/device diagnostics do not need the high-frequency RTP polling cadence.
  setInterval(async () => {
    if (state.view === "doctor") {
      await refreshDiagnostics();
      if (state.view === "doctor") renderDoctorMetrics();
    }
  }, POLICY.normalSampleMs);
  document.addEventListener("submit", async (e) => {
    if (e.target.id === "hostForm") {
      e.preventDefault();
      const fd = new FormData(e.target);
      state.disablePairing = !fd.has("requirePairing");
      state.allowBrowserGuest = fd.has("allowBrowserGuest");
      state.lobbyOnly = fd.has("lobbyOnly");
      state.groupMode = fd.has("groupMode") || state.lobbyOnly;
      await start();
    } else if (e.target.id === "joinForm") {
      e.preventDefault();
      state.watchOnly = new FormData(e.target).has("watchOnly");
      await join($("#hostInput").value.trim(), $("#codeInput").value.trim());
    } else if (e.target.id === "guestJoinForm") {
      e.preventDefault();
      const name = ($("#guestNameInput")?.value || "").trim().slice(0, 60) || "Browser guest";
      state.watchOnly = Boolean($("#guestWatchOnly")?.checked);
      const autoReconnect = $("#guestAutoReconnect") ? Boolean($("#guestAutoReconnect").checked) : true;
      const reconnectIndefinitely = Boolean($("#guestReconnectIndefinitely")?.checked);
      state.settings = { ...defaultGuestSettings(), ...state.settings, deviceName: name, watchOnly: state.watchOnly, autoReconnect, reconnectIndefinitely };
      saveGuestSettings(state.settings);
      await join(location.host, ($("#codeInput")?.value || "").trim());
    } else if (e.target.id === "settingsForm") {
      e.preventDefault();
      const f = new FormData(e.target);
      const prevWatchOnly = state.watchOnly;
      try {
        if (state.guestMode) {
          const name = String(f.get("deviceName") || "").trim().slice(0, 60);
          const grace = Number(f.get("reconnectGraceSeconds"));
          if (!name) throw Error("Device name must be 1–60 characters.");
          if (!Number.isInteger(grace) || grace < 5 || grace > 300) throw Error("Reconnect wait must be 5–300 seconds.");
          state.watchOnly = f.has("watchOnly");
          state.settings = {
            ...defaultGuestSettings(),
            ...state.settings,
            deviceName: name,
            quality: f.get("quality") || "automatic",
            watchOnly: state.watchOnly,
            autoReconnect: f.has("autoReconnect"),
            reconnectGraceSeconds: grace,
            reconnectIndefinitely: f.has("reconnectIndefinitely"),
            cameraId: f.get("cameraId") || "",
            microphoneId: f.get("microphoneId") || "",
            speakerId: f.get("speakerId") || "",
          };
          saveGuestSettings(state.settings);
          setGuestAutoReconnectSession(Boolean(state.session && state.settings.autoReconnect !== false));
        } else {
          if ((state.session?.role === "client" || state.groupMesh) && e.target.querySelector('[name="watchOnly"]')) {
            state.watchOnly = f.has("watchOnly");
          }
          await api("settings", {
            deviceName: f.get("deviceName"),
            quality: f.get("quality"),
            rememberPeers: f.has("rememberPeers"),
            defaultNoPairing: f.has("defaultNoPairing"),
            discoveryEnabled: f.has("discoveryEnabled"),
            startWithoutDiscovery: f.has("startWithoutDiscovery"),
            reconnectGraceSeconds: Number(f.get("reconnectGraceSeconds")),
            reconnectIndefinitely: f.has("reconnectIndefinitely"),
            cameraId: f.get("cameraId"),
            microphoneId: f.get("microphoneId"),
            speakerId: f.get("speakerId"),
            relayAddress: f.get("relayAddress"),
            signalingPort: Number(f.get("signalingPort")),
            bindInterface: f.get("bindInterface"),
            resetPeers: false,
          });
          const stateData = await api("state", undefined, "GET");
          state.settings = stateData.settings;
          state.discoveryLockedOff = stateData.discoveryLockedOff === true;
          state.discovered = [];
        }
        if (state.groupMesh && prevWatchOnly !== state.watchOnly) {
          const mesh = state.groupMesh;
          await mesh.setWatchOnly(state.watchOnly, () => captureLocalMedia(state.generation));
          if (mesh !== state.groupMesh) return;
          state.micOn = mesh.micOn;
          state.camOn = mesh.camOn;
        } else if (state.pc && prevWatchOnly !== state.watchOnly) {
          await applyWatchOnlyMidCall(state.watchOnly);
        }
        if (state.recovery) {
          state.recovery.graceMs = state.settings.reconnectGraceSeconds * 1000;
          state.recovery.retryWindowMs = state.settings.reconnectIndefinitely ? Infinity : Math.max(300000, state.recovery.graceMs);
        }
        status("Settings saved");
        setView(underlyingView());
      } catch (err) {
        if ((state.pc || state.groupMesh) && prevWatchOnly !== state.watchOnly && state.watchOnly === false) {
          state.watchOnly = true;
          if (state.guestMode) {
            state.settings.watchOnly = true;
            saveGuestSettings(state.settings);
          }
        }
        state.error = err.message;
        render();
      }
    }
  });
  document.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-action]");
    if (!b) return;
    const action = b.dataset.action;
    if (action === "back") {
      if (state.view === "doctor") {
        setView(underlyingView());
      } else if (state.view === "settings") {
        setView(underlyingView());
      } else {
        stopGuestAutoReconnect(true);
        if ((state.session || state.rehosting) && (await end()) !== state.generation) return;
        state.error = "";
        setView("home");
      }
    } else if (action === "start") {
      state.error = "";
      state.disablePairing = Boolean(state.settings?.defaultNoPairing);
      state.groupMode = false;
      state.lobbyOnly = false;
      setView("host-setup");
    } else if (action === "join") {
      state.error = "";
      setView("join");
    } else if (action === "recent") {
      const p = state.settings?.peers?.[Number(b.dataset.index)];
      if (p?.role === "host") {
        state.disablePairing = Boolean(state.settings?.defaultNoPairing);
        setView("host-setup");
      } else if (p?.token) await join(p.address, "", p.token);
      else {
        state.joinAddress = p?.address || "";
        setView("join");
      }
    } else if (action === "discovered") {
      state.joinAddress = b.dataset.address;
      state.joinCode = "";
      state.error = "";
      setView("join");
      $("#codeInput")?.focus();
    } else if (action === "copy-details") {
      const guestLine = state.session.guestUrl ? `\nBrowser link (HTTPS): ${state.session.guestUrl}` : "";
      await navigator.clipboard.writeText(
        `PeerStream host: ${state.session.address}${guestLine}\n${state.session.pairingRequired === false ? "No pairing code required" : "Pairing code: " + state.session.code}`,
      );
      status("Connection details copied");
    } else if (action === "copy-guest-url") {
      if (state.session?.guestUrl) {
        await navigator.clipboard.writeText(state.session.guestUrl);
        status("Browser guest link copied");
      }
    } else if (action === "refresh-guest") {
      try {
        state.guestInfo = await lanApi("guest-info", undefined, "GET");
        state.error = "";
        render();
      } catch (err) {
        state.error = err.message;
        render();
      }
    } else if (action === "guest-reconnect") {
      if (!state.guestReconnectToken) return;
      const name = ($("#guestNameInput")?.value || "").trim().slice(0, 60) || state.settings?.deviceName || "Browser guest";
      state.watchOnly = Boolean($("#guestWatchOnly")?.checked);
      const autoReconnect = $("#guestAutoReconnect") ? Boolean($("#guestAutoReconnect").checked) : state.settings?.autoReconnect !== false;
      const reconnectIndefinitely = Boolean($("#guestReconnectIndefinitely")?.checked);
      state.settings = { ...defaultGuestSettings(), ...state.settings, deviceName: name, watchOnly: state.watchOnly, autoReconnect, reconnectIndefinitely };
      saveGuestSettings(state.settings);
      await join(location.host, "", state.guestReconnectToken);
    } else if (action === "guest-request-approval") {
      const name = ($("#guestNameInput")?.value || "").trim().slice(0, 60) || state.settings?.deviceName || "Browser guest";
      state.watchOnly = Boolean($("#guestWatchOnly")?.checked);
      const autoReconnect = $("#guestAutoReconnect") ? Boolean($("#guestAutoReconnect").checked) : state.settings?.autoReconnect !== false;
      const reconnectIndefinitely = Boolean($("#guestReconnectIndefinitely")?.checked);
      state.settings = { ...defaultGuestSettings(), ...state.settings, deviceName: name, watchOnly: state.watchOnly, autoReconnect, reconnectIndefinitely };
      saveGuestSettings(state.settings);
      await join(location.host, "", "", true);
    } else if (action === "guest-forget") {
      clearGuestReconnectToken();
      stopGuestAutoReconnect(true);
      render();
      status("Saved reconnect credential cleared");
    } else if (action === "cancel-auto-reconnect") {
      stopGuestAutoReconnect(true);
      render();
    } else if (action === "approve-join" || action === "reject-join") {
      const reqId = b.dataset.requestId || "";
      b.disabled = true;
      try {
        await api("session/respond", { requestId: reqId, approve: action === "approve-join" });
        state.pendingJoinRequest = null;
        if ((action === "reject-join" || state.groupMesh || isLobbyHost()) && (state.view === "waiting" || state.view === "call")) {
          render();
          if (action === "reject-join") status("Connection request declined");
        }
      } catch (err) {
        state.error = err.message;
        render();
      }
    } else if (action === "request-approval") {
      const addr = $("#hostInput")?.value.trim() || state.joinAddress || "";
      state.watchOnly = Boolean($("[name=watchOnly]")?.checked);
      await join(addr, "", "", true);
    } else if (action === "end") {
      stopGuestAutoReconnect(true);
      if ((await end()) !== state.generation) return;
      state.error = "";
      setView("home");
    } else if (action === "mic") {
      if (state.groupMesh) {
        state.micOn = !state.groupMesh.micOn;
        state.groupMesh.setMic(state.micOn);
        return;
      }
      state.micOn = !state.micOn;
      state.localStream
        ?.getAudioTracks()
        .forEach((t) => (t.enabled = state.micOn));
      render();
    } else if (action === "share") {
      if (state.groupMesh) {
        if (state.groupMesh.screenStream) await state.groupMesh.stopScreenShare();
        else await state.groupMesh.startScreenShare((c) => navigator.mediaDevices.getDisplayMedia(c));
        return;
      }
      if (state.sharing?.active) await state.sharing.stop();
      else await state.sharing?.start();
    } else if (action === "allow-control") {
      if (state.tools?.token) state.tools.revoke();
      else await state.tools?.grant();
    } else if (action === "control-screen") {
      state.tools?.toggleControl();
      if (state.tools?.controlling) $("#remoteVideo")?.focus({ preventScroll: true });
    } else if (action === "clipboard") {
      if (state.clipboardOpen) closeClipboard();
      else {
        state.tools?.release();
        if (state.tools) state.tools.controlling = false;
        state.clipboardOpen = true; refreshPeerTools();
      }
    } else if (action === "close-clipboard") {
      closeClipboard();
    } else if (action === "read-clipboard") {
      const tools = state.tools, gen = state.generation;
      try {
        const text = await navigator.clipboard.readText();
        if (gen !== state.generation || tools !== state.tools) return;
        if (text.length > 16000) throw Error("Clipboard text must be at most 16,000 characters.");
        state.clipboardDraft = text;
        const draft = $("#clipboardDraft"); if (draft) draft.value = text;
      } catch (error) { if (gen === state.generation) status("Could not read clipboard. Paste text into the box instead. " + error.message); }
    } else if (action === "send-clipboard") {
      try { if (!state.tools) throw Error("Peer tools are unavailable."); state.tools.sendClipboard($("#clipboardDraft")?.value || ""); }
      catch (error) { status(error.message); }
    } else if (action === "copy-clipboard") {
      const gen = state.generation;
      try { await navigator.clipboard.writeText(state.tools.received); if (gen === state.generation) status("Peer text copied"); }
      catch { if (gen === state.generation) status("Could not copy clipboard. Select the received text and copy it manually."); }
    } else if (action === "camera") {
      if (state.groupMesh) {
        if (state.groupMesh.screenStream) return;
        state.camOn = !state.groupMesh.camOn;
        state.groupMesh.setCamera(state.camOn);
        return;
      }
      if (state.sharing?.active || state.sharing?.busy) return;
      state.camOn = !state.camOn;
      state.qualityController?.resetEvidence();
      state.localStream
        ?.getVideoTracks()
        .forEach((t) => (t.enabled = state.camOn));
      render();
    } else if (action === "focus-peer") {
      if (!state.groupMesh) return;
      state.focusedPeerId = b.dataset.peerId || "";
      render();
    } else if (action === "unfocus-peer") {
      if (!state.groupMesh) return;
      state.focusedPeerId = "";
      render();
    } else if (action === "fullscreen") await toggleFullscreen();
    else if (action === "toggle-layout") {
      if (state.groupMesh || state.watchOnly || state.tools?.controlling) return;
      state.videoLayout = state.videoLayout === "split" ? "pip" : "split";
      if (state.videoLayout === "split") state.pipHidden = false;
      syncStageClasses($("#videoStage"));
      render();
    } else if (action === "unmute-remote") {
      for (const v of [$("#remoteVideo"), ...document.querySelectorAll("video[data-peer-id]")]) {
        if (v) { v.muted = false; v.play().catch(() => {}); }
      }
      state.autoplayMuted = false;
      b.remove();
    } else if (action === "toggle-pip") {
      if (state.groupMesh) {
        state.pipHidden = !state.pipHidden;
        $("#videoStage")?.classList.toggle("pip-hidden", Boolean(state.focusedPeerId) && (state.pipHidden || state.watchOnly));
        b.setAttribute("aria-pressed", String(state.pipHidden));
        b.textContent = state.pipHidden ? "Show preview" : "Hide preview";
        return;
      }
      if (state.videoLayout === "split") state.videoLayout = "pip";
      state.pipHidden = !state.pipHidden;
      syncStageClasses($("#videoStage"));
    } else if (action === "toggle-fit") {
      if (state.groupMesh) {
        state.videoFit = state.videoFit === "cover" ? "contain" : "cover";
        $("#videoStage")?.classList.toggle("fit-cover", state.videoFit === "cover");
        b.setAttribute("aria-pressed", String(state.videoFit === "cover"));
        b.textContent = state.videoFit === "cover" ? "Fit" : "Fill";
        return;
      }
      if (state.tools?.controlling) return;
      state.videoFit = state.videoFit === "cover" ? "contain" : "cover";
      $("#videoStage")?.classList.toggle("fit-cover", state.videoFit === "cover");
      b.setAttribute("aria-pressed", String(state.videoFit === "cover"));
      b.textContent = state.videoFit === "cover" ? "Fit" : "Fill";
    } else if (action === "doctor") await openDoctor();
    else if (action === "reconnect") {
      await recover();
    } else if (action === "rejoin-host") {
      const target = rememberedPeerFor(state.session?.address || state.lastPeer?.address);
      if (!target) { state.error = "No saved reconnect credential for this peer."; render(); return; }
      if (state.session || state.rehosting) {
        if ((await end()) !== state.generation) return;
      }
      await join(target.address, "", target.token);
    } else if (action === "reconnect-saved") {
      const addr = $("#hostInput")?.value.trim() || state.joinAddress || "";
      const target = rememberedPeerFor(addr);
      if (!target) { state.error = "No saved reconnect credential for this host."; render(); return; }
      await join(target.address, "", target.token);
    } else if (action === "probe") {
      const addr =
        state.session?.address || state.settings?.peers?.[0]?.address;
      try {
        let p;
        if (state.guestMode) {
          const t0 = performance.now();
          await lanApi("health", undefined, "GET");
          p = { reachable: true, rttMs: Math.round(performance.now() - t0) };
        } else {
          p = await api("peer/probe", { address: addr });
        }
        state.observed.signalingRtt = p.rttMs;
        state.observed.peerReachable = p.reachable;
        if (!p.reachable)
          throw Error("Peer signaling returned an unexpected response.");
        status("Peer signaling is reachable");
        renderDoctorMetrics();
      } catch (err) {
        state.observed.peerReachable = false;
        state.error = err.message;
        render();
      }
    } else if (action === "test-media") {
      if (state.mediaTesting) return;
      const gen = state.generation;
      state.mediaTesting = true;
      b.disabled = true;
      b.textContent = "Testing media…";
      status(
        "Testing camera and microphone. Respond to browser prompts if shown.",
      );
      try {
        const results = await testCaptureDevices(
          (constraints) => navigator.mediaDevices.getUserMedia(constraints),
          () => gen === state.generation,
        );
        if (!results) return;
        state.mediaTests = results;
        const failures = Object.values(results).filter(
          (result) => !result.available,
        );
        state.mediaError = failures.map((result) => result.message).join(" ");
        state.mediaErrorCode = failures.map((result) => result.code).join(", ");
        state.observed.mediaCapture = failures.length ? "failed" : "available";
        await inspectDevices();
        if (gen !== state.generation) return;
        status(
          failures.length
            ? "Media test failed. See the device-specific explanation in Connection Doctor."
            : "Camera and microphone access succeeded",
        );
      } finally {
        if (gen !== state.generation) return;
        state.mediaTesting = false;
        if (state.view === "doctor") render();
      }
    } else if (action === "export-latency") {
      exportLatency();
    } else if (action === "export-session-json") {
      exportSessionJSON();
    } else if (action === "speed-test") {
      if (!state.speedTest?.ready || state.speedTest.running) return;
      const st = state.speedTest, gen = state.generation;
      state.speedTestOpen = true;
      renderDoctorMetrics();
      try {
        const res = await st.run();
        if (gen !== state.generation) return;
        state.speedTestResult = res;
        state.latency.recordSpeedTest(res);
        state.latency.recordEvent("speed_test", res);
        status(`Speed test: ↑ ${res.uploadMbps} Mbps · ↓ ${res.downloadMbps} Mbps · ${res.pingAvgMs ?? "—"} ms ping`);
      } catch (err) {
        if (gen === state.generation) status(err.message);
      } finally {
        if (gen === state.generation && state.view === "doctor") renderDoctorMetrics();
      }
    } else if (action === "copy-report") {
      const gen = state.generation;
      await refreshDiagnostics();
      await collectStats();
      if (gen !== state.generation) return;
      await navigator.clipboard.writeText(report());
      status("Diagnostic report copied");
    } else if (action === "reset-peers") {
      if (!confirm("Forget recent peers and their reconnect permissions?"))
        return;
      const s = state.settings;
      await api("settings", {
        deviceName: s.deviceName,
        rememberPeers: s.rememberPeers,
        defaultNoPairing: Boolean(s.defaultNoPairing),
        discoveryEnabled: s.discoveryEnabled,
        startWithoutDiscovery: s.startWithoutDiscovery,
        reconnectGraceSeconds: s.reconnectGraceSeconds,
        reconnectIndefinitely: s.reconnectIndefinitely,
        cameraId: s.cameraId,
        microphoneId: s.microphoneId,
        speakerId: s.speakerId,
        relayAddress: s.advanced?.relayAddress || "",
        resetPeers: true,
      });
      state.settings = (await api("state", undefined, "GET")).settings;
      status("Remembered peers cleared");
      render();
    }
  });
  $("#homeBtn").addEventListener("click", async () => {
    stopGuestAutoReconnect(true);
    if ((state.session || state.rehosting) && (await end()) !== state.generation) return;
    state.error = "";
    setView("home");
  });
  $("#doctorBtn").addEventListener("click", openDoctor);
  $("#changelogBtn")?.addEventListener("click", openChangelog);
  async function openChangelog() {
    let dialog = $("#changelogDialog");
    if (!dialog) {
      const template = document.createElement("template");
      template.innerHTML = '<dialog id="changelogDialog" class="clipboard-panel changelog-panel" aria-labelledby="changelogTitle"><div class="clipboard-header"><div><h2 id="changelogTitle">What&#39;s new</h2><p class="help">PeerStream is experimental software. Release history for this build.</p></div><form method="dialog"><button class="secondary" aria-label="Close what&#39;s new">Close</button></form></div><div class="changelog-body" id="changelogBody" tabindex="0"><p class="help">Loading…</p></div></dialog>';
      dialog = template.content.firstElementChild;
      dialog.addEventListener("close", () => dialog.remove());
      (document.fullscreenElement || document.body).append(dialog);
    }
    if (!dialog.open) dialog.showModal();
    try {
      const response = await fetch("/changelog.md", { cache: "no-cache" });
      if (!response.ok) throw Error("HTTP " + response.status);
      $("#changelogBody").innerHTML = renderChangelog(await response.text());
    } catch {
      $("#changelogBody").innerHTML = '<p class="help">The changelog is unavailable.</p>';
    }
  }
  $("#settingsBtn").addEventListener("click", () => {
    state.settingsFrom = state.view;
    state.error = "";
    setView("settings");
  });
  document.addEventListener("click", (e) => {
    if (e.target.closest("#videoStage")) {
      if (state.autoplayMuted) {
        state.autoplayMuted = false;
        $("#videoStage .unmute-banner")?.remove();
      }
      for (const v of [$("#remoteVideo"), ...document.querySelectorAll("video[data-peer-id]")]) {
        if (v) { v.muted = false; v.play().catch(() => {}); }
      }
    }
  });
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {
        const stage = $("#videoStage");
        if (!stage?.requestFullscreen) { status("Fullscreen is unavailable in this browser"); return; }
        await stage.requestFullscreen();
      }
    } catch { status("Could not switch fullscreen. Try again from the video button."); }
  }
  document.addEventListener("fullscreenchange", () => {
    const button = $("[data-action=fullscreen]");
    if (!button) return;
    const label = document.fullscreenElement ? "Exit fullscreen" : "Enter fullscreen";
    button.setAttribute("aria-label", label);
    button.title = label;
    button.querySelector("span").textContent = document.fullscreenElement ? "Exit fullscreen" : "Fullscreen";
    if (document.fullscreenElement?.id === "videoStage") bumpStageActivity();
    else {
      clearTimeout(state.stageIdleTimer);
      state.stageIdleTimer = null;
      state.stageIdle = false;
      $("#videoStage")?.classList.remove("stage-idle");
      if (state.view === "call") render();
    }
  });
  document.addEventListener("dblclick", (e) => {
    if (!state.tools?.controlling && e.target.closest("#videoStage") && !e.target.closest("button")) void toggleFullscreen();
  });
  for (const ev of ["pointermove", "pointerdown", "keydown"]) {
    document.addEventListener(ev, () => {
      if (document.fullscreenElement?.id === "videoStage") bumpStageActivity();
    });
  }
  // Browser online/offline notifications are hints, never an Internet-access
  // requirement. Direct peer probes/ICE decide whether LAN connectivity works.
  window.addEventListener("offline", () => {
    if (!state.pc) return;
    showSignalError();
    state.pollAbort?.abort();
  });
  window.addEventListener("online", () => {
    if (!state.pc || !state.session) return;
    state.pollAbort?.abort();
    runSignals(state.generation);
    if (state.phase === "waiting_reconnect" && state.pc.connectionState !== "connected" && (state.recovery?.attempts > 0 || state.pc.connectionState === "failed")) {
      state.recovery?.networkReturned();
    }
  });
  let lastPointer = 0;
  function pointerEvent(e, kind) {
    const video = $("#remoteVideo");
    if (!state.tools?.controlling || e.target !== video) return;
    const point = videoPoint(e.clientX, e.clientY, video.getBoundingClientRect(), video.videoWidth, video.videoHeight);
    if (!point) return;
    e.preventDefault();
    if (kind === "move") {
      if (performance.now() - lastPointer < 12) return;
      lastPointer = performance.now();
    } else {
      if (e.button > 2) return;
      video.focus({ preventScroll: true });
      if (e.type === "pointerdown") video.setPointerCapture(e.pointerId);
    }
    return state.tools.input({ kind, ...point, ...(kind === "button" ? { button: e.button, down: e.type === "pointerdown" } : {}) });
  }
  document.addEventListener("pointermove", e => pointerEvent(e, "move"));
  document.addEventListener("pointerdown", e => pointerEvent(e, "button"));
  document.addEventListener("pointerup", e => {
    const delivered = pointerEvent(e, "button");
    // Pointer-up outside the letterboxed image still releases any held button.
    if (!delivered && state.tools?.controlling && e.target.id === "remoteVideo") state.tools.release();
  });
  document.addEventListener("pointercancel", () => state.tools?.release());
  document.addEventListener("contextmenu", e => { if (state.tools?.controlling && e.target.id === "remoteVideo") e.preventDefault(); });
  document.addEventListener("wheel", e => {
    if ($("#clipboardDialog")?.open || !state.tools?.controlling || e.target.id !== "remoteVideo") return;
    e.preventDefault();
    const delta = wheelDelta(e.deltaY, e.deltaMode);
    if (delta) state.tools.input({ kind: "wheel", delta });
  }, { passive: false });
  for (const type of ["keydown", "keyup"]) document.addEventListener(type, e => {
    if ($("#clipboardDialog")?.open || !state.tools?.controlling || e.target.id !== "remoteVideo") return;
    if (e.code === "Escape") { e.preventDefault(); if (type === "keydown") state.tools.toggleControl(); return; }
    const event = { kind: "key", code: e.code, down: type === "keydown" };
    if (validInput(event)) { e.preventDefault(); state.tools.input(event); }
  });
  document.addEventListener("focusout", e => { if (e.target.id === "remoteVideo") state.tools?.release(); });
  window.addEventListener("blur", () => state.tools?.release());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { state.tools?.release(); state.tools?.revoke(); }
    else if (state.pc) void acquireWakeLock();
  });
  window.addEventListener("pagehide", () => {
    state.tools?.dispose();
    if (state.guestMode && state.session?.sessionId && state.guestToken) {
      try {
        void fetch("/lan/v1/signal", {
          method: "POST",
          keepalive: true,
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + state.guestToken },
          body: JSON.stringify({ version: 1, sessionId: state.session.sessionId, type: "hangup" }),
        });
      } catch {}
    }
  });
  setInterval(refreshDiscovery, 5000);
  setInterval(async () => {
    if (!state.guestMode || state.view !== "home" || state.phase !== "idle") return;
    try {
      const next = await lanApi("guest-info", undefined, "GET");
      const prev = state.guestInfo || {};
      const changed = prev.waiting !== next.waiting || prev.pairingRequired !== next.pairingRequired || prev.hostName !== next.hostName;
      state.guestInfo = next;
      if (changed && state.guestMode && state.view === "home" && state.phase === "idle") {
        const activeId = document.activeElement?.id;
        if (activeId !== "guestNameInput" && activeId !== "codeInput") render();
      }
    } catch {}
  }, 2500);
  setInterval(() => {
    if (!["waiting_reconnect", "reconnecting", "interrupted"].includes(state.phase)) return;
    const countdown = $(".recovery-countdown");
    if (countdown) countdown.textContent = `${state.recovery?.remainingSeconds() || 0} s`;
    const bannerStrong = $(".recovery-banner strong");
    if (bannerStrong && state.recovery) {
      const elapsed = formatDuration(state.recovery.elapsedSeconds());
      if (state.phase === "waiting_reconnect") bannerStrong.textContent = `Signal interrupted (${elapsed}). Live call kept open.`;
      else if (state.phase === "reconnecting") bannerStrong.textContent = `Reconnecting (attempt ${Math.max(1, state.recovery.attempts)} · ${elapsed})…`;
      else bannerStrong.textContent = `Automatic reconnection paused after ${elapsed}.`;
    }
    updateStageHud();
  }, 1000);
  load();
})();
