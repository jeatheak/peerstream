// Reuse the negotiated video sender; microphone audio stays on its own track.
export class ScreenShare {
  constructor({ capture, sender, camera, isCurrent, onChange, onError }) {
    Object.assign(this, { capture, sender, camera, isCurrent, onChange, onError });
    this.stream = null;
    this.busy = false;
    this.disposed = false;
  }
  get active() { return Boolean(this.stream); }
  current() { return !this.disposed && this.isCurrent(); }
  async start() {
    if (!this.current() || this.busy || this.active) return;
    this.busy = true;
    this.onChange();
    let stream;
    try {
      // Call capture before awaiting anything, preserving user activation.
      stream = await this.capture({ video: { frameRate: { ideal: 60, max: 60 } }, audio: false });
      if (!this.current()) return;
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== "live") throw Error("No screen video was selected.");
      if ("contentHint" in track) track.contentHint = "detail";
      await this.sender.replaceTrack(track);
      if (!this.current()) return;
      this.stream = stream;
      track.onended = () => { void this.stop(); };
      // The picker can be closed while replaceTrack is pending.
      if (track.readyState !== "live") {
        this.busy = false;
        await this.stop();
      }
    } catch (error) {
      if (this.current() && error.name !== "NotAllowedError" && error.name !== "AbortError")
        this.onError("Could not share the screen. " + error.message);
    } finally {
      if (stream !== this.stream) stream?.getTracks().forEach(t => t.stop());
      this.busy = false;
      if (this.current()) this.onChange();
    }
  }
  async stop() {
    if (!this.current() || this.busy || !this.active) return;
    this.busy = true;
    this.onChange();
    const stream = this.stream;
    try {
      await this.sender.replaceTrack(this.camera);
      if (!this.current()) return;
      this.stream = null;
      stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    } catch (error) {
      if (this.current()) this.onError("Could not return to the camera. Try Stop sharing again. " + error.message);
    } finally {
      this.busy = false;
      if (this.current()) this.onChange();
    }
  }
  dispose() {
    this.disposed = true;
    this.stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
    this.stream = null;
  }
}
