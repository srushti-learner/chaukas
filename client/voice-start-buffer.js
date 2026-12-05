// Holds microphone audio captured while the voice connection is still opening, so the worker can start
// speaking immediately. Nothing leaves the browser until the server reports ready; the buffer is then sent
// in order, paced, through the ordinary /ws input path before live frames. Overflow, failure or stop discards
// everything: buffered speech is never replayed silently on a later connection.
class VoiceStartBuffer {
  constructor({ sampleRate = 16000, maxSeconds = 12, frameSamples = 3200, intervalMs = 25,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id) } = {}) {
    if (!Number.isInteger(frameSamples) || frameSamples <= 0 || frameSamples > 3200)
      throw new Error("Startup audio frames must hold 1-3200 PCM16 samples (the server's 6400-byte bound).");
    this.maxSamples = Math.floor(sampleRate * maxSeconds);
    this.sampleRate = sampleRate;
    this.frameSamples = frameSamples;
    this.intervalMs = intervalMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.frames = [];
    this.samples = 0;
    this.state = "buffering";
    this.timer = undefined;
    this.heardSpeech = false; // set by the caller's level meter; lets failures say speech was lost
  }

  // True while frames must go through this buffer rather than straight to the socket.
  get active() { return this.state === "buffering" || this.state === "overflowed" || this.state === "flushing"; }
  get bufferedMs() { return Math.round(this.samples * 1000 / this.sampleRate); }

  // Returns "buffered", "overflow" (the first frame past the cap; everything unsent was discarded) or "dropped".
  // Overflow while buffering keeps dropping until flush(); overflow while flushing (a stalled socket) ends
  // the flush so later frames go live. The caller must tell the worker either way.
  push(selected, raw = selected) {
    if (selected.length !== raw.length) throw new Error("Selected and raw startup audio must stay aligned.");
    if (this.state !== "buffering" && this.state !== "flushing") return "dropped";
    if (this.samples + selected.length > this.maxSamples) {
      const flushing = this.state === "flushing";
      this.discard();
      this.state = flushing ? "live" : "overflowed";
      return "overflow";
    }
    this.append(selected, raw);
    return "buffered";
  }

  append(selected, raw) {
    if (!selected.length) return;
    this.frames.push({ selected, raw });
    this.samples += selected.length;
  }

  // Removes up to frameSamples from the head, preserving order and splitting a frame if needed.
  take() {
    if (!this.samples) return undefined;
    const size = Math.min(this.frameSamples, this.samples);
    const selected = new Float32Array(size), raw = new Float32Array(size);
    let offset = 0;
    while (offset < size) {
      const head = this.frames[0], need = size - offset;
      if (head.selected.length <= need) {
        selected.set(head.selected, offset); raw.set(head.raw, offset);
        offset += head.selected.length; this.frames.shift();
      } else {
        selected.set(head.selected.subarray(0, need), offset); raw.set(head.raw.subarray(0, need), offset);
        this.frames[0] = { selected: head.selected.subarray(need), raw: head.raw.subarray(need) };
        offset = size;
      }
    }
    this.samples -= size;
    return { selected, raw };
  }

  // Called once the server is ready. Sends the buffer in order, paced so a burst cannot exceed the server's
  // bounded input queue; frames arriving meanwhile are appended behind it. onDone runs when the buffer is empty.
  flush(send, { canSend = () => true, onDone = () => {} } = {}) {
    if (this.state === "overflowed") { this.state = "live"; onDone({ sentMs: 0, overflowed: true }); return; }
    if (this.state !== "buffering") return;
    this.state = "flushing";
    let sent = 0;
    const step = () => {
      this.timer = undefined;
      if (this.state !== "flushing") return;
      if (canSend()) {
        const chunk = this.take();
        if (chunk) { send(chunk.selected, chunk.raw); sent += chunk.selected.length; }
        if (this.state !== "flushing") return;
        if (!this.samples) {
          this.state = "live";
          onDone({ sentMs: Math.round(sent * 1000 / this.sampleRate), overflowed: false });
          return;
        }
      }
      this.timer = this.setTimer(step, this.intervalMs);
    };
    step();
  }

  // Drops everything not yet sent. Returns the discarded duration in milliseconds.
  discard() {
    const discardedMs = this.bufferedMs;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.frames = []; this.samples = 0; this.state = "discarded";
    return discardedMs;
  }
}
