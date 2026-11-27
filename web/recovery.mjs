// Bounded ICE-restart recovery with optional multi-minute wireless retry backoff.
export class RecoveryController {
  constructor({
    restart,
    onState,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    graceMs = 30000,
    deadlineMs = 12000,
    retryWindowMs = 0,
    retryBaseMs = 5000,
    retryMaxMs = 15000,
    now = Date.now,
  }) {
    Object.assign(this, {
      restart,
      onState,
      setTimer,
      clearTimer,
      graceMs,
      deadlineMs,
      retryWindowMs,
      retryBaseMs,
      retryMaxMs,
      now,
    });
    this.waiting = false;
    this.graceUntil = null;
    this.disposed = false;
    this.epoch = 0;
    this.attempted = false;
    this.active = false;
    this.timer = null;
    this.disconnectedAt = null;
    this.attempts = 0;
    this.retryDelay = retryBaseMs;
  }
  clear() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.waiting = false;
    this.graceUntil = null;
  }
  remainingSeconds() {
    return this.graceUntil == null ? 0 : Math.max(0, Math.ceil((this.graceUntil - this.now()) / 1000));
  }
  elapsedSeconds() {
    return this.disconnectedAt == null ? 0 : Math.max(0, Math.floor((this.now() - this.disconnectedAt) / 1000));
  }
  isIndefinite() {
    return this.retryWindowMs === Infinity;
  }
  windowRemainingSeconds() {
    if (this.disconnectedAt == null || !this.retryWindowMs) return 0;
    if (!Number.isFinite(this.retryWindowMs)) return Infinity;
    return Math.max(0, Math.ceil((this.disconnectedAt + this.retryWindowMs - this.now()) / 1000));
  }
  canAutoRetry() {
    return this.retryWindowMs > 0 && this.disconnectedAt != null && (this.now() - this.disconnectedAt) < this.retryWindowMs;
  }
  scheduleNextOrInterrupt() {
    if (this.disposed) return;
    if (this.canAutoRetry()) {
      const delay = this.retryDelay;
      this.retryDelay = Math.min(this.retryMaxMs, Math.round(this.retryDelay * 1.5));
      this.waiting = true;
      this.graceUntil = this.now() + delay;
      this.onState("waiting_reconnect");
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.attempt(false);
      }, delay);
      return;
    }
    this.onState("interrupted");
  }
  connected() {
    if (this.disposed) return;
    this.clear();
    this.active = false;
    this.attempted = false;
    this.disconnectedAt = null;
    this.attempts = 0;
    this.retryDelay = this.retryBaseMs;
    this.epoch++;
    this.onState("connected");
  }
  disconnected() {
    if (this.disposed || this.active || this.timer !== null) return;
    if (this.attempted && !this.canAutoRetry()) return;
    this.disconnectedAt ??= this.now();
    const delay = this.attempts === 0 ? this.graceMs : this.retryDelay;
    this.waiting = true;
    this.graceUntil = this.now() + delay;
    this.onState("waiting_reconnect");
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.attempt(false);
    }, delay);
  }
  failed() {
    this.disconnected();
  }
  networkReturned() {
    if (this.disposed || this.active || !this.waiting) return false;
    void this.attempt(true);
    return true;
  }
  async attempt(manual = false) {
    if (this.disposed || this.active) return;
    this.clear();
    if (this.attempted && !manual && !this.canAutoRetry()) {
      this.onState("interrupted");
      return;
    }
    this.disconnectedAt ??= this.now();
    this.attempted = true;
    this.attempts++;
    this.active = true;
    const epoch = ++this.epoch;
    this.onState("reconnecting");
    // The deadline includes the signaling request, which can also fail to return.
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (epoch === this.epoch) {
        this.active = false;
        this.epoch++;
        this.scheduleNextOrInterrupt();
      }
    }, this.deadlineMs);
    try {
      await this.restart(() => epoch === this.epoch && this.active);
    } catch {
      if (epoch === this.epoch) {
        this.clear();
        this.active = false;
        this.scheduleNextOrInterrupt();
      }
    }
  }
  dispose() {
    this.disposed = true;
    this.clear();
    this.epoch++;
    this.active = false;
  }
}
