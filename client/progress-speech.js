// Neural RNNoise VAD plus a bounded, delay-tolerant check against the actual progress PCM.
// This rejects correlated loudspeaker echo; it is not speaker authentication.
globalThis.ProgressSpeechDetector = class ProgressSpeechDetector {
  constructor(reference) {
    if (!(reference instanceof Float32Array) || reference.length > 16000 * 30) throw new Error("Invalid progress reference.");
    this.reference = reference;
    this.frames = [];
    this.window = [];
    this.voicedMs = 0;
    this.noise = .001;
  }
  feed(selected, raw, probability, position) {
    if (selected.length !== 160 || raw.length !== 160 || !Number.isFinite(probability) || !Number.isFinite(position))
      throw new Error("Expected aligned 10 ms speech detector frames.");
    this.frames.push({ selected: selected.slice(), raw: raw.slice() });
    if (this.frames.length > 100) this.frames.shift();
    for (let i = 0; i < raw.length; i += 4) this.window.push(raw[i]);
    if (this.window.length > 160) this.window.splice(0, this.window.length - 160);
    let power = 0;
    for (const value of this.window) power += value * value;
    power /= this.window.length;
    if (probability < .2) this.noise = Math.max(.0005, Math.min(.02, this.noise * .98 + Math.sqrt(power) * .02));
    let speech = probability >= .8 && power > Math.max(.000025, this.noise ** 2 * 9) && this.window.length === 160;
    if (speech) {
      let explained = 0;
      // Search 650 ms of possible acoustic/browser delay, at 4 kHz. Fit echo gain
      // rather than comparing absolute energy, so an attenuated output is still echo.
      const end = Math.min(this.reference.length - 640, Math.floor((position + .08) * 16000));
      const start = Math.max(0, Math.floor((position - .65) * 16000) - 640);
      for (let offset = start; offset <= end; offset += 4) {
        let dot = 0, referencePower = 0;
        for (let i = 0; i < 160; i++) {
          const value = this.reference[offset + i * 4];
          dot += value * this.window[i]; referencePower += value * value;
        }
        if (referencePower > 1e-8) explained = Math.max(explained, dot * dot / (referencePower * 160 * power));
      }
      speech = explained < .55;
    }
    this.voicedMs = speech ? this.voicedMs + 10 : Math.max(0, this.voicedMs - 30);
    return this.voicedMs >= 150 ? this.frames : undefined;
  }
};
