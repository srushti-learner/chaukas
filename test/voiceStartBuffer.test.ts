import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, test } from "vitest";

type Chunk = { selected: Float32Array; raw: Float32Array };
type Buffer = {
  state: string; active: boolean; bufferedMs: number; maxSamples: number;
  push(selected: Float32Array, raw?: Float32Array): string;
  flush(send: (selected: Float32Array, raw: Float32Array) => void,
    options?: { canSend?: () => boolean; onDone?: (result: { sentMs: number; overflowed: boolean }) => void }): void;
  discard(): number;
};
const VoiceStartBuffer: new (options?: Record<string, unknown>) => Buffer = vm.runInNewContext(
  readFileSync(new URL("../client/voice-start-buffer.js", import.meta.url), "utf8") + "\nVoiceStartBuffer;",
  { Float32Array, Math, Number, Error, setTimeout, clearTimeout });

function manualTimers() {
  const pending = new Map<number, () => void>();
  let id = 0;
  return {
    setTimer: (run: () => void) => { pending.set(++id, run); return id; },
    clearTimer: (timer: number) => { pending.delete(timer); },
    pending,
    tick() { const [first] = pending; if (!first) return false; pending.delete(first[0]); first[1](); return true; },
  };
}
// A frame whose selected samples encode its position, with raw marked separately so pairing can be checked.
const frame = (start: number, length: number) => {
  const selected = new Float32Array(length), raw = new Float32Array(length);
  for (let i = 0; i < length; i++) { selected[i] = (start + i) / 100000; raw[i] = -(start + i) / 100000; }
  return [selected, raw] as const;
};
const positions = (chunks: Chunk[]) => chunks.flatMap(chunk => [...chunk.selected].map(value => Math.round(value * 100000)));

test("nothing is sent before flush; flush sends everything in order, paired, within the server frame bound", () => {
  const timers = manualTimers(), buffer = new VoiceStartBuffer(timers);
  const sent: Chunk[] = [];
  let at = 0;
  for (const size of [160, 128, 480, 3000, 160, 2000]) { expect(buffer.push(...frame(at, size))).toBe("buffered"); at += size; }
  expect(sent).toHaveLength(0);
  expect(timers.pending.size).toBe(0);
  expect(buffer.bufferedMs).toBe(Math.round(at / 16));
  let done: { sentMs: number; overflowed: boolean } | undefined;
  buffer.flush((selected, raw) => sent.push({ selected, raw }), { onDone: result => { done = result; } });
  expect(sent).toHaveLength(1); // the first chunk goes at once; the rest is paced
  while (timers.tick());
  expect(positions(sent)).toEqual([...Array(at).keys()]);
  for (const chunk of sent) {
    expect(chunk.selected.length).toBeLessThanOrEqual(3200);
    expect([...chunk.raw]).toEqual([...chunk.selected].map(value => -value));
  }
  expect(sent.slice(0, -1).every(chunk => chunk.selected.length === 3200)).toBe(true);
  expect(done).toEqual({ sentMs: Math.round(at / 16), overflowed: false });
  expect(buffer.state).toBe("live");
  expect(buffer.active).toBe(false);
});

test("frames captured while flushing queue behind the buffered speech, and pacing waits for the socket", () => {
  const timers = manualTimers(), buffer = new VoiceStartBuffer(timers);
  const sent: Chunk[] = [];
  buffer.push(...frame(0, 6400));
  let open = false;
  buffer.flush((selected, raw) => sent.push({ selected, raw }), { canSend: () => open });
  expect(sent).toHaveLength(0);
  timers.tick(); timers.tick();
  expect(sent).toHaveLength(0);
  expect(buffer.push(...frame(6400, 160))).toBe("buffered");
  open = true;
  while (timers.tick());
  expect(positions(sent)).toEqual([...Array(6560).keys()]);
  expect(buffer.push(...frame(0, 160))).toBe("dropped");
});

test("exceeding the cap discards all captured speech, drops later frames and reports overflow at flush", () => {
  const timers = manualTimers(), buffer = new VoiceStartBuffer({ ...timers, maxSeconds: 1 });
  expect(buffer.push(...frame(0, 16000))).toBe("buffered");
  expect(buffer.push(...frame(16000, 160))).toBe("overflow");
  expect(buffer.bufferedMs).toBe(0);
  expect(buffer.push(...frame(16160, 160))).toBe("dropped");
  expect(buffer.active).toBe(true);
  const sent: Chunk[] = [];
  let done: { sentMs: number; overflowed: boolean } | undefined;
  buffer.flush((selected, raw) => sent.push({ selected, raw }), { onDone: result => { done = result; } });
  expect(sent).toHaveLength(0);
  expect(done).toEqual({ sentMs: 0, overflowed: true });
  expect(buffer.active).toBe(false);
});

test("a stalled flush is still bounded: overflow ends it and drops the unsent remainder", () => {
  const timers = manualTimers(), buffer = new VoiceStartBuffer({ ...timers, maxSeconds: 1 });
  const sent: Chunk[] = [];
  buffer.push(...frame(0, 8000));
  buffer.flush((selected, raw) => sent.push({ selected, raw }), { canSend: () => false });
  expect(buffer.push(...frame(8000, 8000))).toBe("buffered");
  expect(buffer.push(...frame(16000, 160))).toBe("overflow");
  expect(buffer.state).toBe("live");
  expect(timers.pending.size).toBe(0);
  expect(sent).toHaveLength(0);
});

test("discard (stop or failed connection) clears buffered and in-flight speech and nothing is sent afterwards", () => {
  const timers = manualTimers(), buffer = new VoiceStartBuffer(timers);
  buffer.push(...frame(0, 3200));
  expect(buffer.discard()).toBe(200);
  const sent: Chunk[] = [];
  buffer.flush((selected, raw) => sent.push({ selected, raw }));
  expect(sent).toHaveLength(0);
  expect(buffer.push(...frame(0, 160))).toBe("dropped");

  const flushing = new VoiceStartBuffer(timers);
  flushing.push(...frame(0, 9600));
  flushing.flush((selected, raw) => sent.push({ selected, raw }));
  expect(sent).toHaveLength(1);
  expect(flushing.discard()).toBe(400);
  expect(timers.pending.size).toBe(0);
  expect(sent).toHaveLength(1);
});

test("misaligned selected/raw pairs and oversized frames are rejected", () => {
  const buffer = new VoiceStartBuffer();
  expect(() => buffer.push(new Float32Array(160), new Float32Array(159))).toThrow(/aligned/);
  expect(() => new VoiceStartBuffer({ frameSamples: 3201 })).toThrow(/6400-byte/);
});
