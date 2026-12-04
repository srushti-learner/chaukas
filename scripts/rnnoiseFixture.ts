import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { runInNewContext } from "node:vm";

interface Frame { selected: Float32Array; raw: Float32Array; speech_probability: number; processing_ms: number }
interface CaptureProcessor {
  process(inputs: Float32Array[][]): boolean;
  port: { onmessage(event: { data: string }): void };
}

/** Executes the actual shipped worklet/WASM with synthetic 128-sample render quanta, not browser hardware. */
export async function denoiseFixture(pcm: Buffer) {
  if (pcm.length % 2) throw new Error("Expected mono PCM16 at 16 kHz.");
  const imported = await import(new URL("../node_modules/@jitsi/rnnoise-wasm/dist/rnnoise-sync.js", import.meta.url).href);
  const factory: unknown = imported.default;
  if (typeof factory !== "function") throw new Error("Synchronous RNNoise factory unavailable.");
  const source = await readFile(new URL("../client/rnnoise-worklet.js", import.meta.url), "utf8");
  const frames: Frame[] = [];
  let Processor: (new () => CaptureProcessor) | undefined;
  class AudioWorkletProcessor {
    port = { postMessage(frame: Frame | { type: string }) { if ("selected" in frame) frames.push(frame); } };
  }
  runInNewContext(source.replace('import createRNNWasmModuleSync from "/audio/rnnoise-sync.js";', ""), {
    createRNNWasmModuleSync: factory, sampleRate: 48000, AudioWorkletProcessor, Float32Array, performance,
    registerProcessor: (_name: string, implementation: new () => CaptureProcessor) => { Processor = implementation; },
  });
  if (!Processor) throw new Error("Worklet did not register.");
  const capture = new Processor();
  const samples = pcm.length / 2, upsampled = new Float32Array(samples * 3 + 480);
  for (let i = 0; i < samples; i++) {
    const a = pcm.readInt16LE(i * 2) / 32768, b = i + 1 < samples ? pcm.readInt16LE((i + 1) * 2) / 32768 : 0;
    for (let k = 0; k < 3; k++) upsampled[i * 3 + k] = a + (b - a) * k / 3;
  }
  try {
    for (let offset = 0; offset < upsampled.length; offset += 128) capture.process([[upsampled.subarray(offset, offset + 128)]]);
    const selected = Buffer.alloc(pcm.length), raw = Buffer.alloc(pcm.length);
    let cursor = 0;
    for (const frame of frames) for (let i = 0; i < frame.selected.length && cursor < samples; i += 3) {
      const value = frame.selected[i];
      if (!Number.isFinite(value)) throw new Error("RNNoise produced nonfinite audio.");
      selected.writeInt16LE(Math.trunc(Math.max(-32768, Math.min(32767, value * 32768))), cursor++ * 2);
      raw.writeInt16LE(Math.trunc(Math.max(-32768, Math.min(32767, frame.raw[i] * 32768))), (cursor - 1) * 2);
    }
    if (cursor !== samples) throw new Error("RNNoise output length mismatch.");
    const processing = frames.map(frame => frame.processing_ms).sort((a, b) => a - b);
    return { selected, raw, speechProbabilities: frames.map(frame => frame.speech_probability),
      frames: frames.length, frame_buffering_ms: 10, algorithmic_delay_ms: 10,
      processing_p50_ms: processing[Math.floor(processing.length / 2)] ?? null,
      processing_p95_ms: processing[Math.floor(processing.length * .95)] ?? null,
      limitation: "Actual shipped WASM in a simulated worklet; browser scheduling, resampling quality and hardware latency are unverified." };
  } finally { capture.port.onmessage({ data: "close" }); }
}
