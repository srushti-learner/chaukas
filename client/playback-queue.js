// Gapless playback of server PCM16 mono audio on one AudioContext. Reply audio and approved
// progress clips are tracked separately so a progress clip never counts as readback playback.
// flush() is the barge-in path: it stops every scheduled and playing source synchronously and
// advances the epoch, so a callback from a stopped source can never revive flushed audio.
globalThis.PlaybackQueue = class PlaybackQueue {
  constructor(sampleRate, onStopError = () => {}) {
    if (!Number.isInteger(sampleRate) || sampleRate <= 0) throw new Error("Invalid playback sample rate.");
    this.sampleRate = sampleRate;
    this.onStopError = onStopError;
    this.reply = new Set();
    this.progress = new Set();
    this.nextTime = 0;
    this.epoch = 0;
    this.progressStartedAt = 0;
  }

  get size() { return this.reply.size + this.progress.size; }

  /** Schedules one PCM16 chunk after anything already queued; onEnded runs only for natural completion. */
  play(context, pcm, { progress = false, onEnded } = {}) {
    if (Object.prototype.toString.call(pcm) !== "[object ArrayBuffer]" || pcm.byteLength % 2) throw new Error("Expected PCM16 audio.");
    const samples = new Int16Array(pcm), data = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) data[i] = samples[i] / 32768;
    const buffer = context.createBuffer(1, data.length, this.sampleRate);
    buffer.copyToChannel(data, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const at = Math.max(context.currentTime + 0.01, this.nextTime);
    source.start(at);
    this.nextTime = at + buffer.duration;
    if (progress) this.progressStartedAt = at;
    const owner = progress ? this.progress : this.reply, epoch = this.epoch;
    owner.add(source);
    source.onended = () => {
      if (!owner.delete(source) || epoch !== this.epoch) return;
      onEnded?.(source);
    };
    return source;
  }

  /** Stops progress clips only; queued reply audio keeps its schedule. */
  stopProgress() {
    const stopped = this.stop(this.progress, "progress");
    if (!this.reply.size) this.nextTime = 0;
    return stopped;
  }

  /** Stops and discards all queued and playing audio immediately. */
  flush() {
    this.epoch++;
    const stopped = this.stop(this.reply, "reply") + this.stop(this.progress, "progress");
    this.nextTime = 0;
    return stopped;
  }

  stop(owner, kind) {
    const stopped = owner.size;
    for (const source of owner) {
      source.onended = null;
      try { source.stop(); } catch (error) { this.onStopError(kind, error); }
    }
    owner.clear();
    return stopped;
  }
};
