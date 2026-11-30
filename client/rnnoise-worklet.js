import createRNNWasmModuleSync from "/audio/rnnoise-sync.js";

class RnnoiseCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    if (sampleRate !== 48000) throw new Error("RNNoise requires a 48 kHz AudioContext.");
    this.module = createRNNWasmModuleSync();
    this.state = this.module._rnnoise_create(0);
    this.pointer = this.module._malloc(480 * 4);
    if (!this.state || !this.pointer) throw new Error("RNNoise allocation failed.");
    this.frame = new Float32Array(480);
    this.used = 0;
    this.clock = globalThis.performance?.now ? () => performance.now() : () => Date.now();
    this.port.onmessage = event => {
      if (event.data === "close" && this.state) {
        this.module._rnnoise_destroy(this.state);
        this.module._free(this.pointer);
        this.state = 0;
      }
    };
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
      this.module._rnnoise_process_frame(this.state, this.pointer, this.pointer);
      const processingMs = this.clock() - started;
      const selected = new Float32Array(480);
      for (let i = 0; i < 480; i++) selected[i] = this.module.HEAPF32[offset + i] / 32768;
      this.port.postMessage({ raw, selected, processing_ms: processingMs, buffering_ms: 10 },
        [raw.buffer, selected.buffer]);
      this.used = 0;
    }
    return true;
  }
}
registerProcessor("rnnoise-capture", RnnoiseCapture);
