import createRNNWasmModuleSync from "/audio/rnnoise-sync.js";

class RnnoiseCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    if (sampleRate !== 48000) throw new Error("RNNoise requires a 48 kHz AudioContext.");
    this.module = createRNNWasmModuleSync();
    this.state = this.module._rnnoise_create(0);
    this.pointer = this.module._malloc(480 * 4);
    if (!this.state || !this.pointer) {
      if (this.state) this.module._rnnoise_destroy(this.state);
      if (this.pointer) this.module._free(this.pointer);
      throw new Error("RNNoise allocation failed.");
    }
    this.frame = new Float32Array(480);
    this.used = 0;
    this.previous = undefined;
    this.clock = globalThis.performance?.now ? () => performance.now() : () => Date.now();
    this.port.onmessage = event => {
      if (event.data === "close" && this.state) {
        this.module._rnnoise_destroy(this.state);
        this.module._free(this.pointer);
        this.state = 0;
        this.previous = undefined;
      }
    };
    this.port.postMessage({ type: "ready", sample_rate: 48000 });
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!this.state) return false;
    if (!channel) return true;
    for (const value of channel) {
      this.frame[this.used++] = value;
      if (this.used !== 480) continue;
      const raw = this.frame.slice();
      const offset = this.pointer / 4;
      for (let i = 0; i < 480; i++) this.module.HEAPF32[offset + i] = raw[i] * 32768;
      const started = this.clock();
      const speechProbability = this.module._rnnoise_process_frame(this.state, this.pointer, this.pointer);
      const processingMs = this.clock() - started;
      const selected = new Float32Array(480);
      for (let i = 0; i < 480; i++) selected[i] = this.module.HEAPF32[offset + i] / 32768;
      // RNNoise overlap-add output has one 480-sample frame of algorithmic delay.
      // Drop startup output and pair each output with its original input, not the next frame.
      if (this.previous) this.port.postMessage({ raw: this.previous, selected, speech_probability: speechProbability,
        processing_ms: processingMs, buffering_ms: 10, algorithmic_delay_ms: 10 },
        [this.previous.buffer, selected.buffer]);
      this.previous = raw;
      this.used = 0;
    }
    return true;
  }
}
registerProcessor("rnnoise-capture", RnnoiseCapture);
