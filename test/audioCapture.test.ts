import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { denoiseFixture } from "../scripts/rnnoiseFixture.js";

interface Frame {
  raw: Float32Array; selected: Float32Array; speech_probability: number;
}
interface Processor {
  process(inputs: Float32Array[][]): boolean;
  port: { onmessage(event: { data: string }): void };
}
async function worklet(rate = 48000) {
  const imported = await import(new URL("../node_modules/@jitsi/rnnoise-wasm/dist/rnnoise-sync.js", import.meta.url).href);
  const factory = imported.default;
  const frames: Frame[] = [], events: unknown[] = [];
  let Capture!: new () => Processor;
  class AudioWorkletProcessor {
    port = { postMessage(frame: Frame | { type: string }) {
      if ("selected" in frame) frames.push(frame); else events.push(frame);
    } };
  }
  runInNewContext(readFileSync(new URL("../client/rnnoise-worklet.js", import.meta.url), "utf8")
    .replace('import createRNNWasmModuleSync from "/audio/rnnoise-sync.js";', ""), {
    createRNNWasmModuleSync: factory, AudioWorkletProcessor, sampleRate: rate, Float32Array,
    registerProcessor: (_name: string, value: new () => Processor) => { Capture = value; },
  });
  return { Capture, frames, events };
}

test("shipped RNNoise WASM/worklet buffers render quanta, aligns delayed output to untouched raw input and frees on close", async () => {
  const { Capture, frames, events } = await worklet();
  const capture = new Capture();
  expect(events).toEqual([{ type: "ready", sample_rate: 48000 }]);
  const input = Float32Array.from({ length: 1920 }, (_, i) => Math.sin(i * .05) * .15);
  const original = input.slice();
  for (let offset = 0; offset < input.length; offset += 128) capture.process([[input.subarray(offset, offset + 128)]]);
  expect(frames).toHaveLength(3); // startup overlap-add frame is not transmitted
  for (const [index, frame] of frames.entries()) {
    expect(frame.raw).toEqual(original.slice(index * 480, (index + 1) * 480));
    expect(frame.selected).toHaveLength(480);
    expect([...frame.selected].every(Number.isFinite)).toBe(true);
    expect(frame.speech_probability).toBeGreaterThanOrEqual(0);
    expect(frame.speech_probability).toBeLessThanOrEqual(1);
  }
  expect(input).toEqual(original);
  capture.port.onmessage({ data: "close" });
  capture.port.onmessage({ data: "close" });
  expect(capture.process([[input]])).toBe(false);
  expect(frames).toHaveLength(3);
});

test("the actual worklet explicitly rejects unsupported sample rates before allocating", async () => {
  const { Capture } = await worklet(44100);
  expect(() => new Capture()).toThrow("48 kHz");
});

interface Detector {
  feed(selected: Float32Array, raw: Float32Array, probability: number, position: number): Frame[] | undefined;
}
const Detector: new (reference: Float32Array) => Detector = runInNewContext(
  readFileSync(new URL("../client/progress-speech.js", import.meta.url), "utf8") + "\nProgressSpeechDetector;",
  { Float32Array },
);
test("the actual neural worklet plus detector rejects sustained synthetic noise rather than mistaking energy for speech", async () => {
  const pcm = Buffer.alloc(16000 * 2 * 2);
  for (let i = 0; i < pcm.length / 2; i++)
    pcm.writeInt16LE(Math.round(Math.sin(i * 12.9898) * Math.sin(i * 78.233) * .025 * 32767), i * 2);
  const audio = await denoiseFixture(pcm), detector = new Detector(new Float32Array(32000));
  expect(audio.raw).toEqual(pcm);
  for (let frame = 0; frame < audio.frames; frame++) {
    const channel = (buffer: Buffer) => Float32Array.from({ length: 160 },
      (_, i) => buffer.readInt16LE((frame * 160 + i) * 2) / 32768);
    expect(detector.feed(channel(audio.selected), channel(audio.raw), audio.speechProbabilities[frame], frame / 100)).toBeUndefined();
  }
});
function signal(length: number, frequency: number) {
  return Float32Array.from({ length }, (_, i) => .1 * (Math.sin(i * frequency) + .4 * Math.sin(i * frequency * 2.71)));
}
test.each(["silence", "noise", "delayed echo"])("progress detector rejects %s without using an energy-only trigger", kind => {
  const reference = signal(32000, .071), detector = new Detector(reference);
  for (let frame = 0; frame < 100; frame++) {
    const raw = kind === "silence" ? new Float32Array(160)
      : kind === "noise" ? Float32Array.from({ length: 160 }, (_, i) => ((i * 73 + frame * 17) % 101 - 50) / 200)
      : reference.slice(frame * 160, (frame + 1) * 160).map(value => value * .3);
    expect(detector.feed(raw, raw, kind === "noise" ? .1 : .99, (frame + 1) / 100 + .12)).toBeUndefined();
  }
});
test("neural speech sustained over progress retains bounded onset audio; brief impulses cannot trigger", () => {
  const detector = new Detector(new Float32Array(32000));
  const first = signal(160, .127);
  expect(detector.feed(first, first, .99, 0)).toBeUndefined();
  for (let frame = 0; frame < 80; frame++) detector.feed(new Float32Array(160), new Float32Array(160), .1, frame / 100);
  let retained: Frame[] | undefined;
  const speech = signal(3200, .127);
  for (let frame = 0; frame < 20 && !retained; frame++) {
    const raw = speech.slice(frame * 160, (frame + 1) * 160);
    retained = detector.feed(raw.map(value => value * .5), raw, .99, 1 + frame / 100);
  }
  expect(retained).toBeDefined();
  expect(retained!.length).toBeLessThanOrEqual(100);
  expect(retained!.some(frame => frame.raw.every((value, i) => value === speech[i]))).toBe(true);
  expect(() => detector.feed(first, first, NaN, 0)).toThrow("10 ms");
});
