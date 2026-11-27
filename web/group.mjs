import { preferLowLatencyCodecs, configureLowLatencyReceiver, groupVideoBudget, applyGroupVideoBudget } from "./performance.mjs";
import { PeerTools } from "./tools.mjs";

function stopStream(stream) {
  stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
}

export class GroupMesh {
  constructor({ selfId, selfSeq = 0, localStream, watchOnly, sendSignal, onChange, onStatus }) {
    this.selfId = selfId || "host";
    this.selfSeq = Number(selfSeq) || 0;
    this.localStream = localStream || null;
    this.screenStream = null;
    this.picker = null;
    this.mediaRevision = 0;
    this.watchOnly = Boolean(watchOnly);
    this.sendSignal = sendSignal;
    this.onChange = onChange || (() => {});
    this.onStatus = onStatus || (() => {});
    this.micOn = true;
    this.camOn = true;
    this.peers = new Map();
    this.disposed = false;
    this.budgetTimer = null;
  }

  // Re-split the uplink budget after the room or the shared source changes.
  scheduleBudget() {
    if (this.disposed || this.budgetTimer) return;
    this.budgetTimer = setTimeout(() => {
      this.budgetTimer = null;
      void this.applyBudget();
    }, 250);
  }

  async applyBudget() {
    if (this.disposed) return;
    const track = this.activeVideoTrack();
    if (!track) return;
    const budget = groupVideoBudget(this.peers.size, Boolean(this.screenStream));
    await Promise.allSettled(Array.from(this.peers.values(), (entry) => {
      const sender = entry.pc.getSenders?.().find((s) => s.track === track);
      return applyGroupVideoBudget(sender, budget, () => !this.disposed && this.peers.get(entry.id) === entry && this.activeVideoTrack() === track);
    }));
  }

  activeVideoTrack() {
    if (this.watchOnly) return null;
    return this.screenStream?.getVideoTracks()[0] || this.localStream?.getVideoTracks()[0] || null;
  }

  activeVideoStream() {
    return this.screenStream || this.localStream;
  }

  activeAudioTrack() {
    if (this.watchOnly) return null;
    return this.localStream?.getAudioTracks()[0] || null;
  }

  addPeer(peerId, name, shouldOffer, address = "", silent = false) {
    if (this.disposed || !peerId || peerId === this.selfId) return null;
    const existing = this.peers.get(peerId);
    if (existing) {
      if (name && name !== existing.name) {
        existing.name = name;
        if (!silent) this.onChange();
      }
      return existing;
    }

    const pc = new RTCPeerConnection({ iceServers: [] });
    const entry = {
      id: peerId,
      name: name || "Peer",
      address,
      shouldOffer: Boolean(shouldOffer),
      pc,
      stream: new MediaStream(),
      tools: null,
      pendingCandidates: [],
      offerOp: 0,
      remoteWatchOnly: false,
      state: "connecting",
      retryTimer: null,
      retries: 0,
    };
    this.peers.set(peerId, entry);
    this.scheduleBudget();

    const videoTrack = this.activeVideoTrack();
    if (videoTrack) {
      if ("contentHint" in videoTrack) videoTrack.contentHint = "motion";
      pc.addTrack(videoTrack, this.activeVideoStream());
    } else {
      pc.addTransceiver("video", { direction: "recvonly" });
    }
    const audioTrack = this.activeAudioTrack();
    if (audioTrack) {
      pc.addTrack(audioTrack, this.localStream);
    } else {
      pc.addTransceiver("audio", { direction: "recvonly" });
    }
    preferLowLatencyCodecs(pc);

    pc.ontrack = (e) => {
      if (this.disposed || this.peers.get(peerId) !== entry) return;
      configureLowLatencyReceiver(e.receiver, 0);
      for (const track of e.streams[0]?.getTracks() || [e.track]) {
        if (!entry.stream.getTracks().includes(track)) entry.stream.addTrack(track);
        if (track.kind === "video") {
          track.onunmute = () => {
            if (!this.disposed && this.peers.get(peerId) === entry) this.onChange();
          };
        }
      }
      this.onChange();
    };

    pc.onicecandidate = (e) => {
      if (e.candidate && !this.disposed && this.peers.get(peerId) === entry) {
        void this.sendSignal("candidate", e.candidate.toJSON(), peerId).catch(() => {});
      }
    };

    const scheduleRetry = (delayMs) => {
      if (this.disposed || entry.retryTimer || entry.retries >= 12) return;
      entry.retryTimer = setTimeout(async () => {
        entry.retryTimer = null;
        if (this.disposed || this.peers.get(peerId) !== entry || pc.connectionState === "connected") return;
        entry.retries++;
        try {
          if (entry.shouldOffer) await this.makeOffer(peerId, true);
          else await this.sendSignal("restart", {}, peerId);
        } catch {}
        if (!this.disposed && this.peers.get(peerId) === entry && pc.connectionState !== "connected") {
          scheduleRetry(Math.min(15000, delayMs * 1.5));
        }
      }, delayMs);
    };

    const syncConnectionState = () => {
      if (this.disposed || this.peers.get(peerId) !== entry) return;
      if (pc.connectionState === "connected" || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
        entry.retries = 0;
        if (pc.connectionState === "connected") entry.state = "connected";
        this.scheduleBudget();
        this.onChange();
      } else if (pc.connectionState === "failed" || pc.iceConnectionState === "failed") {
        entry.state = "reconnecting";
        scheduleRetry(1500);
        this.onChange();
      } else if (pc.connectionState === "disconnected" || pc.iceConnectionState === "disconnected") {
        entry.state = "reconnecting";
        scheduleRetry(4000);
        this.onChange();
      }
    };
    pc.onconnectionstatechange = syncConnectionState;
    pc.oniceconnectionstatechange = syncConnectionState;

    const wireTools = (channel) => {
      entry.tools = new PeerTools({
        channel,
        current: () => !this.disposed && this.peers.get(peerId) === entry,
        eligible: () => false,
        getMediaState: () => ({ watchOnly: this.watchOnly }),
        local: async () => ({}),
        changed: () => {
          if (this.disposed || this.peers.get(peerId) !== entry) return;
          const next = Boolean(entry.tools?.remoteWatchOnly);
          if (entry.remoteWatchOnly !== next) {
            entry.remoteWatchOnly = next;
            this.onChange();
          }
        },
        error: () => {},
      });
    };

    if (entry.shouldOffer) {
      wireTools(pc.createDataChannel("peer-tools"));
      void this.makeOffer(peerId, false);
    } else {
      pc.ondatachannel = (e) => {
        if (e.channel.label === "peer-tools" && !entry.tools) wireTools(e.channel);
        else e.channel.close();
      };
    }

    if (!silent) this.onChange();
    return entry;
  }

  syncRoster(roster = []) {
    if (this.disposed || !Array.isArray(roster)) return false;
    let changed = false;
    const desired = new Map();
    for (const item of roster) {
      if (!item || !item.id || item.id === this.selfId) continue;
      desired.set(item.id, item);
    }
    for (const id of Array.from(this.peers.keys())) {
      if (!desired.has(id)) {
        this.removePeer(id, true);
        changed = true;
      }
    }
    for (const [id, item] of desired) {
      const had = this.peers.has(id);
      const existing = this.peers.get(id);
      const peerSeq = Number(item.seq || 0);
      const shouldOffer = this.selfSeq > peerSeq;
      if (!had || (item.name && existing.name !== item.name)) changed = true;
      this.addPeer(id, item.name || "Peer", shouldOffer, item.address || "", true);
    }
    if (changed) this.onChange();
    return changed;
  }

  async makeOffer(peerId, restart = false) {
    const entry = this.peers.get(peerId);
    if (!entry || this.disposed) return;
    const pc = entry.pc;
    if (!["stable", "have-local-offer"].includes(pc.signalingState)) return;
    const op = ++entry.offerOp;
    const valid = () => !this.disposed && this.peers.get(peerId) === entry && op === entry.offerOp;
    if (restart && pc.signalingState === "have-local-offer") {
      try { await pc.setLocalDescription({ type: "rollback" }); } catch {}
      if (!valid()) return;
    }
    const offer = await pc.createOffer(restart ? { iceRestart: true } : undefined);
    if (!valid()) return;
    await pc.setLocalDescription(offer);
    if (!valid()) return;
    await this.sendSignal("offer", { type: offer.type, sdp: offer.sdp }, peerId);
  }

  async flushCandidates(entry) {
    for (const candidate of entry.pendingCandidates.splice(0)) {
      if (this.disposed || this.peers.get(entry.id) !== entry) return;
      if (candidate?.usernameFragment && !entry.pc.remoteDescription?.sdp.includes("a=ice-ufrag:" + candidate.usernameFragment)) continue;
      await entry.pc.addIceCandidate(candidate);
    }
  }

  async handleSignal(event) {
    if (this.disposed) return;
    const from = event.from || "host";
    if (event.type === "offer") {
      const entry = this.peers.get(from) || this.addPeer(from, "Peer", false);
      if (!entry) return;
      const pc = entry.pc;
      if (pc.signalingState === "have-local-offer") {
        try { await pc.setLocalDescription({ type: "rollback" }); } catch {}
      }
      await pc.setRemoteDescription(event.payload);
      if (this.disposed || this.peers.get(from) !== entry) return;
      await this.flushCandidates(entry);
      const answer = await pc.createAnswer();
      if (this.disposed || this.peers.get(from) !== entry) return;
      await pc.setLocalDescription(answer);
      if (this.disposed || this.peers.get(from) !== entry) return;
      await this.sendSignal("answer", { type: answer.type, sdp: answer.sdp }, from);
    } else if (event.type === "answer") {
      const entry = this.peers.get(from);
      if (!entry) return;
      await entry.pc.setRemoteDescription(event.payload);
      if (this.disposed || this.peers.get(from) !== entry) return;
      await this.flushCandidates(entry);
    } else if (event.type === "candidate") {
      const entry = this.peers.get(from);
      if (!entry) return;
      const pc = entry.pc;
      if (pc.remoteDescription && (!event.payload?.usernameFragment || pc.remoteDescription.sdp.includes("a=ice-ufrag:" + event.payload.usernameFragment))) {
        await pc.addIceCandidate(event.payload);
      } else if (entry.pendingCandidates.length < 128) {
        entry.pendingCandidates.push(event.payload);
      }
    } else if (event.type === "restart") {
      const entry = this.peers.get(from);
      if (entry?.shouldOffer) await this.makeOffer(from, true);
    }
  }

  removePeer(peerId, silent = false) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    entry.tools?.dispose();
    entry.pc.onicecandidate = entry.pc.ontrack = entry.pc.onconnectionstatechange = entry.pc.oniceconnectionstatechange = entry.pc.ondatachannel = null;
    entry.pc.close();
    this.peers.delete(peerId);
    this.scheduleBudget();
    if (!silent) this.onChange();
  }

  setMic(on) {
    this.micOn = Boolean(on);
    this.localStream?.getAudioTracks().forEach((t) => { t.enabled = this.micOn; });
    this.onChange();
  }

  setCamera(on) {
    this.camOn = Boolean(on);
    this.localStream?.getVideoTracks().forEach((t) => { t.enabled = this.camOn && !this.screenStream; });
    this.onChange();
  }

  async replaceKindTrack(kind, track) {
    const results = await Promise.allSettled(Array.from(this.peers.values(), async entry => {
      const match = entry.pc.getTransceivers().find((t) => t.sender?.track?.kind === kind || t.receiver?.track?.kind === kind);
      if (match?.sender) {
        await match.sender.replaceTrack(track);
        if (this.disposed || this.peers.get(entry.id) !== entry ||
            track !== (kind === "video" ? this.activeVideoTrack() : this.activeAudioTrack())) return;
        if (track && (match.direction === "recvonly" || match.currentDirection === "recvonly")) {
          match.direction = "sendrecv";
          await this.makeOffer(entry.id, false);
        }
      } else if (track) {
        entry.pc.addTrack(track, kind === "video" ? this.activeVideoStream() : this.localStream);
        await this.makeOffer(entry.id, false);
      }
    }));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    if (kind === "video") this.scheduleBudget();
  }

  async startScreenShare(captureDisplay) {
    if (this.disposed || this.watchOnly || this.screenStream || this.picker) return;
    const picker = this.picker = {};
    let display;
    try {
      display = await captureDisplay({
        video: { frameRate: { ideal: 60, max: 60 }, width: { max: 1920 }, height: { max: 1080 } },
        audio: false,
      });
    } catch (e) {
      if (this.picker === picker && !this.disposed && e?.name !== "NotAllowedError" && e?.name !== "AbortError") {
        this.onStatus("Could not share the screen. " + e.message);
      }
      if (this.picker === picker) this.picker = null;
      return;
    }
    if (this.disposed || this.picker !== picker) { stopStream(display); return; }
    this.picker = null;
    const videoTrack = display.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState === "ended") { stopStream(display); return; }
    this.screenStream = display;
    this.localStream?.getVideoTracks().forEach((t) => { t.enabled = false; });
    videoTrack.onended = () => { if (this.screenStream === display) void this.stopScreenShare(); };
    try {
      await this.replaceKindTrack("video", videoTrack);
      if (this.screenStream === display) this.onChange();
    } catch (error) {
      if (this.screenStream !== display) return;
      await this.stopScreenShare();
      if (!this.disposed) this.onStatus("Could not share the screen. " + error.message);
    }
  }

  async stopScreenShare() {
    this.picker = null;
    const prev = this.screenStream;
    if (!prev) return;
    this.screenStream = null;
    stopStream(prev);
    const camTrack = this.watchOnly ? null : (this.localStream?.getVideoTracks()[0] || null);
    if (camTrack) camTrack.enabled = this.camOn;
    try {
      if (!this.disposed) await this.replaceKindTrack("video", camTrack);
    } catch (error) {
      if (!this.disposed) this.onStatus("Could not restore the camera for every participant. " + error.message);
    }
    if (!this.disposed) this.onChange();
  }

  async setWatchOnly(enabled, captureLocal) {
    if (this.disposed) return;
    const revision = ++this.mediaRevision;
    if (enabled) {
      this.watchOnly = true;
      this.picker = null;
      stopStream(this.screenStream);
      stopStream(this.localStream);
      this.screenStream = null;
      this.localStream = null;
      for (const entry of this.peers.values()) {
        entry.tools?.sendMediaState(true);
      }
      await Promise.allSettled(["video", "audio"].map(kind => this.replaceKindTrack(kind, null)));
      if (this.disposed || revision !== this.mediaRevision) return;
      this.onChange();
      return;
    }
    const stream = await captureLocal();
    if (!stream || this.disposed || revision !== this.mediaRevision) {
      stopStream(stream);
      return;
    }
    this.localStream = stream;
    this.watchOnly = false;
    this.camOn = true;
    this.micOn = true;
    try {
      for (const track of stream.getTracks()) {
        if (track.kind === "video" && "contentHint" in track) track.contentHint = "motion";
        await this.replaceKindTrack(track.kind, track);
        if (this.disposed || revision !== this.mediaRevision) return;
      }
    } catch (error) {
      if (this.disposed || revision !== this.mediaRevision) return;
      await this.setWatchOnly(true);
      throw error;
    }
    for (const entry of this.peers.values()) {
      entry.tools?.sendMediaState(false);
    }
    this.onChange();
  }

  isPeerWatchOnly(entry) {
    if (entry.remoteWatchOnly) return true;
    if (entry.pc?.connectionState === "connected") {
      const vt = entry.pc.getTransceivers?.().find((t) => t.receiver?.track?.kind === "video");
      if (vt && vt.currentDirection === "sendonly") return true;
    }
    return false;
  }

  listPeers() {
    return Array.from(this.peers.values()).map((entry) => ({
      id: entry.id,
      name: entry.name,
      address: entry.address,
      stream: entry.stream,
      watchOnly: this.isPeerWatchOnly(entry),
      state: entry.pc.connectionState || entry.state,
    }));
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.budgetTimer);
    this.budgetTimer = null;
    for (const entry of this.peers.values()) {
      clearTimeout(entry.retryTimer);
      entry.tools?.dispose();
      entry.pc.onicecandidate = entry.pc.ontrack = entry.pc.onconnectionstatechange = entry.pc.oniceconnectionstatechange = entry.pc.ondatachannel = null;
      entry.pc.close();
    }
    this.peers.clear();
    this.screenStream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    this.screenStream = null;
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
  }
}
