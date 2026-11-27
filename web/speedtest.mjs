// Direct peer-to-peer WebRTC DataChannel speed & ping test (no external tool or extra ports).
const HIGH_WATER = 1048576;
const LOW_WATER = 262144;
const MAX_BYTES = 268435456;

export class SpeedTest {
  constructor({ channel, current, onProgress, onChange, now = () => performance.now(), transferMs = 3000, pingCount = 20, chunkSize = 16384 }) {
    Object.assign(this, { channel, current, onProgress, onChange, now, transferMs, pingCount, chunkSize });
    this.peerSupported = false;
    this.running = false;
    this.disposed = false;
    this.lastResult = null;
    this.sequence = 0;
    this.waiters = new Map();
    this.rxActive = false;
    this.rxId = 0;
    this.rxBytes = 0;
    this.rxStarted = 0;
    this.sendingRemote = false;
    try { channel.binaryType = "arraybuffer"; } catch {}
    channel.onopen = () => this.hello();
    channel.onmessage = e => this.receive(e.data);
    channel.onclose = channel.onerror = () => {
      this.peerSupported = false;
      this.rxActive = false;
      this.rejectAll(Error("Speed test connection closed."));
      if (this.current()) this.onChange?.();
    };
    if (channel.readyState === "open") this.hello();
  }
  hello() {
    if (!this.disposed && this.current() && this.channel.readyState === "open") {
      try { this.channel.send(JSON.stringify({ v: 1, kind: "hello" })); } catch {}
    }
  }
  get ready() {
    return !this.disposed && this.current() && this.channel.readyState === "open" && this.peerSupported;
  }
  sendControl(message) {
    if (this.disposed || !this.current() || this.channel.readyState !== "open") return false;
    try {
      this.channel.send(JSON.stringify({ v: 1, ...message }));
      return true;
    } catch {
      return false;
    }
  }
  waitFor(key, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(key);
        reject(Error("Speed test timed out."));
      }, timeoutMs);
      this.waiters.set(key, {
        resolve: value => { clearTimeout(timer); this.waiters.delete(key); resolve(value); },
        reject: error => { clearTimeout(timer); this.waiters.delete(key); reject(error); },
      });
    });
  }
  rejectAll(error) {
    for (const waiter of [...this.waiters.values()]) waiter.reject(error);
    this.waiters.clear();
  }
  receive(data) {
    if (this.disposed || !this.current() || this.channel.readyState !== "open") return;
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      if (this.rxActive && this.rxBytes < MAX_BYTES) this.rxBytes += data.byteLength;
      return;
    }
    if (typeof data !== "string" || data.length > 8192) return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || m.v !== 1) return;
    if (m.kind === "hello") {
      if (!this.peerSupported) {
        this.peerSupported = true;
        this.hello();
        this.onChange?.();
      }
      return;
    }
    if (!this.peerSupported) return;
    if (m.kind === "ping") {
      this.sendControl({ kind: "pong", id: m.id, seq: m.seq });
    } else if (m.kind === "pong") {
      this.waiters.get(`pong:${m.id}:${m.seq}`)?.resolve(m);
    } else if (m.kind === "tx-start" && Number.isSafeInteger(m.id)) {
      this.rxActive = true;
      this.rxId = m.id;
      this.rxBytes = 0;
      this.rxStarted = this.now();
      this.sendControl({ kind: "tx-ready", id: m.id });
    } else if (m.kind === "tx-ready") {
      this.waiters.get(`tx-ready:${m.id}`)?.resolve(m);
    } else if (m.kind === "tx-end" && m.id === this.rxId) {
      const bytes = this.rxBytes;
      const durationMs = Math.max(1, Math.round(this.now() - this.rxStarted));
      this.rxActive = false;
      this.sendControl({ kind: "tx-done", id: m.id, bytes, durationMs });
    } else if (m.kind === "tx-done") {
      this.waiters.get(`tx-done:${m.id}`)?.resolve(m);
    } else if (m.kind === "rx-request" && Number.isSafeInteger(m.id) && !this.sendingRemote) {
      const duration = Math.min(5000, Math.max(200, Number(m.durationMs) || this.transferMs));
      void this.serveDownload(m.id, duration);
    } else if (m.kind === "rx-end") {
      this.rxActive = false;
      this.waiters.get(`rx-end:${m.id}`)?.resolve(m);
    }
  }
  async waitBufferSpace() {
    if (this.disposed || !this.current() || this.channel.readyState !== "open") return false;
    if ((this.channel.bufferedAmount || 0) < HIGH_WATER) return true;
    return new Promise(resolve => {
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (typeof this.channel.removeEventListener === "function") {
          this.channel.removeEventListener("bufferedamountlow", onLow);
        }
        resolve(ok);
      };
      const onLow = () => finish(!this.disposed && this.current() && this.channel.readyState === "open");
      const timer = setTimeout(onLow, 15);
      try { this.channel.bufferedAmountLowThreshold = LOW_WATER; } catch {}
      if (typeof this.channel.addEventListener === "function") {
        this.channel.addEventListener("bufferedamountlow", onLow, { once: true });
      }
    });
  }
  async pumpBytes(durationMs) {
    const chunk = new Uint8Array(this.chunkSize);
    const start = this.now();
    let sentBytes = 0, chunks = 0;
    while (!this.disposed && this.current() && this.channel.readyState === "open" && (this.now() - start) < durationMs && sentBytes < MAX_BYTES) {
      if (!(await this.waitBufferSpace())) break;
      if (this.channel.bufferedAmount >= HIGH_WATER) continue;
      try {
        this.channel.send(chunk);
        sentBytes += chunk.byteLength;
        chunks++;
      } catch {
        break;
      }
      if (chunks % 16 === 0) await new Promise(r => setTimeout(r, 0));
    }
    return { sentBytes, elapsedMs: Math.max(1, this.now() - start) };
  }
  async serveDownload(id, durationMs) {
    this.sendingRemote = true;
    try {
      await this.pumpBytes(durationMs);
      this.sendControl({ kind: "rx-end", id });
    } finally {
      this.sendingRemote = false;
    }
  }
  async run() {
    if (!this.ready) throw Error("Peer speed test is unavailable. Connect to a peer running PeerStream 0.7+.");
    if (this.running) throw Error("A speed test is already running.");
    this.running = true;
    this.onChange?.();
    const id = ++this.sequence;
    const started = this.now();
    try {
      this.onProgress?.("Measuring ping & jitter…");
      const rtts = [];
      for (let seq = 0; seq < this.pingCount; seq++) {
        if (!this.ready) throw Error("Peer disconnected during speed test.");
        const t0 = this.now();
        if (!this.sendControl({ kind: "ping", id, seq })) throw Error("Could not send speed test ping.");
        try {
          await this.waitFor(`pong:${id}:${seq}`, 1500);
          rtts.push(Math.max(0, this.now() - t0));
        } catch {
          if (this.disposed || !this.current() || this.channel.readyState !== "open") throw Error("Speed test connection closed.");
        }
      }
      const sorted = [...rtts].sort((a, b) => a - b);
      let jitterSum = 0;
      for (let i = 1; i < rtts.length; i++) jitterSum += Math.abs(rtts[i] - rtts[i - 1]);
      const pingMinMs = sorted.length ? Number(sorted[0].toFixed(2)) : null;
      const pingAvgMs = sorted.length ? Number((rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(2)) : null;
      const pingP95Ms = sorted.length ? Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)) : null;
      const pingMaxMs = sorted.length ? Number(sorted.at(-1).toFixed(2)) : null;
      const pingJitterMs = rtts.length > 1 ? Number((jitterSum / (rtts.length - 1)).toFixed(2)) : (rtts.length === 1 ? 0 : null);
      const pingLossPct = Number((((this.pingCount - rtts.length) / this.pingCount) * 100).toFixed(2));

      this.onProgress?.("Testing upload throughput…");
      if (!this.sendControl({ kind: "tx-start", id })) throw Error("Could not start upload test.");
      await this.waitFor(`tx-ready:${id}`, 3000);
      const { sentBytes } = await this.pumpBytes(this.transferMs);
      if (!this.sendControl({ kind: "tx-end", id, sentBytes })) throw Error("Could not finish upload test.");
      const txDone = await this.waitFor(`tx-done:${id}`, 5000);
      const uploadMbps = Number(((txDone.bytes * 8) / (Math.max(1, txDone.durationMs) * 1000)).toFixed(2));

      this.onProgress?.("Testing download throughput…");
      this.rxActive = true;
      this.rxId = id;
      this.rxBytes = 0;
      this.rxStarted = this.now();
      if (!this.sendControl({ kind: "rx-request", id, durationMs: this.transferMs })) {
        this.rxActive = false;
        throw Error("Could not start download test.");
      }
      await this.waitFor(`rx-end:${id}`, this.transferMs + 5000);
      const rxElapsed = Math.max(1, this.now() - this.rxStarted);
      const downloadMbps = Number(((this.rxBytes * 8) / (rxElapsed * 1000)).toFixed(2));

      const result = {
        uploadMbps,
        downloadMbps,
        pingMinMs,
        pingAvgMs,
        pingP95Ms,
        pingMaxMs,
        pingJitterMs,
        pingLossPct,
        durationMs: Math.max(1, Math.round(this.now() - started)),
      };
      this.lastResult = result;
      this.onProgress?.("");
      return result;
    } finally {
      this.rxActive = false;
      this.running = false;
      this.onProgress?.("");
      if (!this.disposed && this.current()) this.onChange?.();
    }
  }
  dispose() {
    this.disposed = true;
    this.running = false;
    this.rxActive = false;
    this.rejectAll(Error("Speed test stopped."));
    this.channel.onmessage = this.channel.onopen = this.channel.onclose = this.channel.onerror = null;
    this.channel.close();
  }
}
