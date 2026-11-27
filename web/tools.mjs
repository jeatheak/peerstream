// Session-scoped, reliable peer tools. Clipboard data never enters signaling.
export const CLIPBOARD_LIMIT = 16000;
const WIRE_LIMIT = 64000;
export function videoPoint(x, y, rect, width, height) {
  if (!(width > 0 && height > 0 && rect.width > 0 && rect.height > 0)) return null;
  const scale = Math.min(rect.width / width, rect.height / height);
  const w = width * scale, h = height * scale;
  const px = (x - rect.left - (rect.width - w) / 2) / w;
  const py = (y - rect.top - (rect.height - h) / 2) / h;
  return px >= 0 && px <= 1 && py >= 0 && py <= 1 ? { x: px, y: py } : null;
}
export function wheelDelta(value, mode = 0) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1200, Math.min(1200, Math.round(-value * (mode === 1 ? 40 : mode === 2 ? 120 : 1))));
}
export function validInput(e) {
  if (!e || typeof e !== "object") return false;
  if (e.kind === "move" || e.kind === "button") return Number.isFinite(e.x) && Number.isFinite(e.y) && e.x >= 0 && e.x <= 1 && e.y >= 0 && e.y <= 1 && (e.kind === "move" || Number.isInteger(e.button) && e.button >= 0 && e.button <= 2 && typeof e.down === "boolean");
  if (e.kind === "wheel") return Number.isInteger(e.delta) && e.delta !== 0 && Math.abs(e.delta) <= 1200;
  if (e.kind === "release" || e.kind === "keepalive") return true;
  return e.kind === "key" && typeof e.down === "boolean" && typeof e.code === "string" && /^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-2])|Backspace|Tab|Enter|Shift(Left|Right)|Control(Left|Right)|Alt(Left|Right)|Escape|Space|PageUp|PageDown|End|Home|Arrow(Left|Right|Up|Down)|Insert|Delete|Semicolon|Equal|Comma|Minus|Period|Slash|Backquote|BracketLeft|Backslash|BracketRight|Quote)$/.test(e.code);
}
export class PeerTools {
  constructor({ channel, current, eligible, local, changed, error, getMediaState }) {
    Object.assign(this, { channel, current, eligible, local, changed, error, getMediaState });
    this.token = ""; this.remoteToken = ""; this.controlling = false; this.peerSupported = false; this.remoteWatchOnly = false;
    this.received = ""; this.hasReceived = false; this.clipboardUnread = false; this.disposed = false;
    this.operation = 0; this.busy = false; this.queue = []; this.pumping = false;
    this.clipboardAt = -Infinity;
    this.clipboardSequence = 0; this.clipboardPending = 0; this.clipboardDelivery = "";
    this.heartbeat = setInterval(() => { if (this.controlling) this.input({ kind: "keepalive" }); }, 500);
    channel.onopen = () => this.hello();
    channel.onmessage = e => this.receive(e.data);
    channel.onclose = channel.onerror = () => { this.peerSupported = false; this.remoteWatchOnly = false; this.revoke(); this.remoteToken = ""; this.controlling = false; if (this.current()) this.changed(); };
    if (channel.readyState === "open") this.hello();
  }
  hello() {
    if (!this.disposed && this.current() && this.channel.readyState === "open") {
      try { this.channel.send(JSON.stringify({ v: 1, kind: "hello", watchOnly: Boolean(this.getMediaState?.().watchOnly) })); } catch {}
    }
  }
  sendMediaState(watchOnly) {
    return this.send({ kind: "peer-state", watchOnly: Boolean(watchOnly) });
  }
  get ready() { return !this.disposed && this.current() && this.channel.readyState === "open" && this.peerSupported; }
  send(message) {
    if (!this.ready || this.channel.bufferedAmount > WIRE_LIMIT) return false;
    try { const data = JSON.stringify({ v: 1, ...message }); if (new TextEncoder().encode(data).length > WIRE_LIMIT) return false; this.channel.send(data); return true; } catch { return false; }
  }
  sendClipboard(text) {
    if (typeof text !== "string" || text.length > CLIPBOARD_LIMIT) throw Error("Clipboard text must be at most 16,000 characters.");
    if (new TextEncoder().encode(JSON.stringify({ v: 1, kind: "clipboard", text })).length > WIRE_LIMIT) throw Error("Encoded clipboard text is too large. Send a shorter selection.");
    if (this.clipboardPending) throw Error("Wait for the current text transfer to finish.");
    const id = ++this.clipboardSequence;
    if (!this.send({ kind: "clipboard", text, id })) throw Error("Peer tools are unavailable or busy. Try again when connected.");
    this.clipboardPending = id; this.clipboardDelivery = "Sending text…";
    this.clipboardTimer = setTimeout(() => {
      if (this.disposed || !this.current() || this.clipboardPending !== id) return;
      this.clipboardPending = 0; this.clipboardDelivery = "Delivery not confirmed. Try again."; this.changed();
    }, 5000);
    this.changed();
  }
  receive(data) {
    if (this.disposed || !this.current() || this.channel.readyState !== "open" || typeof data !== "string" || data.length > WIRE_LIMIT) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || m.v !== 1) return;
    if (m.kind === "hello") {
      const prevWatch = this.remoteWatchOnly;
      if (typeof m.watchOnly === "boolean") this.remoteWatchOnly = m.watchOnly;
      if (!this.peerSupported) { this.peerSupported = true; this.hello(); this.changed(); }
      else if (prevWatch !== this.remoteWatchOnly) this.changed();
      return;
    }
    if (!this.ready) return;
    if (m.kind === "peer-state" && typeof m.watchOnly === "boolean") {
      if (this.remoteWatchOnly !== m.watchOnly) { this.remoteWatchOnly = m.watchOnly; this.changed(); }
    } else if (m.kind === "clipboard" && typeof m.text === "string" && m.text.length <= CLIPBOARD_LIMIT) {
      const accepted = Date.now() - this.clipboardAt >= 1000;
      if (Number.isSafeInteger(m.id) && m.id > 0) this.send({ kind: "clipboard-result", id: m.id, accepted });
      if (!accepted) return;
      this.clipboardAt = Date.now(); this.received = m.text; this.hasReceived = true; this.clipboardUnread = true; this.changed();
    } else if (m.kind === "clipboard-result" && m.id === this.clipboardPending && this.clipboardPending && typeof m.accepted === "boolean") {
      clearTimeout(this.clipboardTimer); this.clipboardPending = 0;
      this.clipboardDelivery = m.accepted ? "Text received by peer" : "Peer is busy. Text was not delivered; try again.";
      this.changed();
    } else if (m.kind === "grant" && typeof m.token === "string" && /^(|[a-f0-9]{64})$/.test(m.token)) {
      this.remoteToken = m.token; this.controlling = false; this.changed();
    } else if (m.kind === "input" && this.token && m.token === this.token && this.eligible() && validInput(m.event)) {
      if (this.queue.length >= 64) { this.revoke(); this.error("Remote input exceeded its queue limit; permission revoked."); return; }
      // Coalesce moves while preserving button and keyboard ordering.
      if (m.event.kind === "move" && this.queue.at(-1)?.kind === "move") this.queue[this.queue.length - 1] = m.event;
      else this.queue.push(m.event);
      void this.pump();
    }
  }
  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const token = this.token;
    try {
      while (this.queue.length && this.ready && this.eligible() && token === this.token) {
        await this.local("input", token, this.queue.shift());
      }
    } catch (e) { if (this.current() && token === this.token) { this.revoke(); this.error(e.message); } }
    finally {
      this.pumping = false;
      if (this.token && !this.eligible()) this.revoke();
      if (this.queue.length && this.token && this.ready && this.eligible()) void this.pump();
    }
  }
  async grant() {
    if (!this.ready || !this.eligible() || this.busy || this.token) return;
    const operation = ++this.operation;
    this.busy = true; this.changed();
    let token;
    try {
      ({ token } = await this.local("grant", ""));
      if (!this.ready || !this.eligible() || operation !== this.operation) { await this.local("revoke", token); return; }
      this.token = token;
      if (!this.send({ kind: "grant", token })) { this.revoke(); return; }
      this.timer = setInterval(() => { void this.renew(token); }, 1000);
    } catch (e) { if (this.current() && operation === this.operation) this.error(e.message); }
    finally { this.busy = false; if (this.current()) this.changed(); }
  }
  async renew(token) {
    if (this.renewing || token !== this.token) return;
    if (!this.ready || !this.eligible()) { this.revoke(); return; }
    this.renewing = true;
    try { await this.local("renew", token); }
    catch (e) { if (this.current() && token === this.token) { this.revoke(); this.error(e.message); } }
    finally { this.renewing = false; }
  }
  revoke() {
    ++this.operation;
    const token = this.token; this.token = ""; this.queue = [];
    clearInterval(this.timer);
    if (token) {
      this.send({ kind: "grant", token: "" });
      void this.local("revoke", token).catch(() => {});
      if (this.current()) this.changed();
    }
  }
  toggleControl() {
    if (this.controlling) { this.release(); this.controlling = false; }
    else this.controlling = this.ready && Boolean(this.remoteToken);
    this.changed();
  }
  input(event) {
    if (!this.controlling || !this.remoteToken || !validInput(event)) return false;
    if (this.send({ kind: "input", token: this.remoteToken, event })) return true;
    this.controlling = false; this.changed(); return false;
  }
  release() { if (this.remoteToken) this.send({ kind: "input", token: this.remoteToken, event: { kind: "release" } }); }
  dispose() {
    clearInterval(this.heartbeat);
    clearTimeout(this.clipboardTimer);
    this.clipboardPending = 0; this.clipboardDelivery = "";
    this.release(); this.revoke(); this.disposed = true;
    this.remoteToken = ""; this.received = ""; this.hasReceived = false; this.clipboardUnread = false; this.controlling = false; this.remoteWatchOnly = false;
    this.channel.onmessage = this.channel.onopen = this.channel.onclose = this.channel.onerror = null;
    this.channel.close();
  }
}
