import { readFileSync, readdirSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";

interface Source {
  buffer?: { duration: number }; at?: number; stopped: boolean; onended: (() => void) | null;
  connect(): void; start(at: number): void; stop(): void;
}
interface Queue {
  reply: Set<Source>; progress: Set<Source>; nextTime: number; epoch: number; progressStartedAt: number; size: number;
  play(context: FakeContext, pcm: ArrayBuffer, options?: { progress?: boolean; onEnded?: (source: Source) => void }): Source;
  flush(): number; stopProgress(): number;
}
type FakeContext = ReturnType<typeof context>;

const PlaybackQueue: new (rate: number, onStopError?: (kind: string, error: Error) => void) => Queue = runInNewContext(
  readFileSync(new URL("../client/playback-queue.js", import.meta.url), "utf8") + "\nPlaybackQueue;",
  { Int16Array, Float32Array },
);

function context(throwOnStop = false) {
  const created: Source[] = [];
  return {
    created, currentTime: 0, destination: {},
    createBuffer(_channels: number, length: number, rate: number) {
      return { duration: length / rate, copied: new Float32Array() as Float32Array<ArrayBufferLike>, copyToChannel(data: Float32Array<ArrayBufferLike>) { this.copied = data; } };
    },
    createBufferSource() {
      const source: Source = { stopped: false, onended: null, connect() {}, start(at) { this.at = at; },
        stop() { if (throwOnStop) throw new Error("already stopped"); this.stopped = true; } };
      created.push(source);
      return source;
    },
  };
}
const chunk = (seconds: number) => new Int16Array(24000 * seconds).buffer;

test("chunks play gaplessly in order and only natural completion reports onEnded", () => {
  const queue = new PlaybackQueue(24000), ctx = context(), ended: Source[] = [];
  const first = queue.play(ctx, chunk(0.1), { onEnded: source => ended.push(source) });
  const second = queue.play(ctx, chunk(0.2), { onEnded: source => ended.push(source) });
  expect(first.at).toBeCloseTo(0.01); expect(second.at).toBeCloseTo(0.11); expect(queue.nextTime).toBeCloseTo(0.31);
  expect(queue.reply.size).toBe(2);
  first.onended!();
  expect(ended).toEqual([first]); expect(queue.reply.size).toBe(1);
  first.onended!();
  expect(ended).toEqual([first]);
});

test("flush stops reply and progress audio at once; stale callbacks cannot revive the flushed queue", () => {
  const queue = new PlaybackQueue(24000), ctx = context(), ended: string[] = [];
  const reply = [queue.play(ctx, chunk(0.5), { onEnded: () => ended.push("reply") }),
    queue.play(ctx, chunk(0.5), { onEnded: () => ended.push("reply") })];
  const progress = queue.play(ctx, chunk(0.5), { progress: true, onEnded: () => ended.push("progress") });
  const staleCallbacks = [...reply, progress].map(source => source.onended!);
  expect(queue.size).toBe(3);
  expect(queue.flush()).toBe(3);
  expect([...reply, progress].every(source => source.stopped && source.onended === null)).toBe(true);
  expect(queue.size).toBe(0); expect(queue.nextTime).toBe(0);
  staleCallbacks.forEach(callback => callback());
  expect(ended).toEqual([]);
  ctx.currentTime = 0.2;
  const next = queue.play(ctx, chunk(0.1), { onEnded: () => ended.push("next") });
  expect(next.at).toBeCloseTo(0.21);
  next.onended!();
  expect(ended).toEqual(["next"]);
});

test("stopping progress keeps the queued reply schedule; with no reply it resets the clock", () => {
  const queue = new PlaybackQueue(24000), ctx = context();
  queue.play(ctx, chunk(0.5), { progress: true });
  expect(queue.progressStartedAt).toBeCloseTo(0.01);
  expect(queue.stopProgress()).toBe(1); expect(queue.nextTime).toBe(0);
  queue.play(ctx, chunk(0.5));
  queue.play(ctx, chunk(0.5), { progress: true });
  queue.stopProgress();
  expect(queue.reply.size).toBe(1); expect(queue.nextTime).toBeCloseTo(1.01);
});

test("a source that fails to stop is reported but still discarded", () => {
  const errors: string[] = [], queue = new PlaybackQueue(24000, (kind, error) => errors.push(`${kind}: ${error.message}`));
  const ctx = context(true);
  queue.play(ctx, chunk(0.1)); queue.play(ctx, chunk(0.1), { progress: true });
  expect(queue.flush()).toBe(2);
  expect(errors).toEqual(["reply: already stopped", "progress: already stopped"]);
  expect(queue.size).toBe(0);
});

test("invalid audio and rates are rejected before scheduling", () => {
  expect(() => new PlaybackQueue(0)).toThrow("sample rate");
  const queue = new PlaybackQueue(24000), ctx = context();
  expect(() => queue.play(ctx, new ArrayBuffer(3))).toThrow("PCM16");
  expect(ctx.created).toHaveLength(0);
});

test("every audible client utterance is app PCM: no browser speech synthesis anywhere in the client", () => {
  const dir = new URL("../client/", import.meta.url);
  const files = readdirSync(dir).filter(name => /\.(html|js)$/.test(name));
  expect(files).toContain("index.html");
  for (const name of files) expect(readFileSync(new URL(name, dir), "utf8")).not.toMatch(/speechSynthesis|SpeechSynthesisUtterance/);
});

test("one voice config: only the primary Live bridge connects to Live and sets the speech voice", () => {
  const dir = new URL("../src/", import.meta.url);
  const sources = readdirSync(dir).filter(name => name.endsWith(".ts")).map(name => [name, readFileSync(new URL(name, dir), "utf8")] as const);
  expect(sources.filter(([, text]) => /speechConfig|prebuiltVoiceConfig/.test(text)).map(([name]) => name)).toEqual(["liveBridge.ts"]);
  expect(sources.filter(([, text]) => /\bconnectLive\(\s*this\.client/.test(text)).map(([name]) => name)).toEqual(["liveBridge.ts"]);
  const bridge = sources.find(([name]) => name === "liveBridge.ts")![1];
  expect(bridge.match(/speechConfig\s*=/g)).toHaveLength(1);
  expect(bridge.match(/\bconnectLive\(/g)).toHaveLength(1);
});
