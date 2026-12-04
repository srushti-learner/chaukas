import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import WebSocket from "ws";
import { defaultConfig } from "../src/config.js";
import { connect } from "../src/db.js";
import type { Bridge, ToClient } from "../src/liveBridge.js";
import { type App, createApp } from "../src/server.js";
import { LatencyStats, TurnTrace, percentile } from "../src/timing.js";
import { UtteranceBuffer } from "../src/vad.js";
import { pcm, sleep } from "./helpers.js";

function feedAll(buf: UtteranceBuffer, audio: Buffer, chunkMs = 20): Buffer[] {
  const step = Math.floor((16000 * chunkMs) / 1000) * 2;
  const out: Buffer[] = [];
  for (let i = 0; i < audio.length; i += step) {
    const r = buf.feed(audio.subarray(i, i + step));
    if (r) out.push(r);
  }
  return out;
}

test("VAD detects one utterance after trailing silence", () => {
  const got = feedAll(new UtteranceBuffer(defaultConfig()), Buffer.concat([pcm(0.5, 0), pcm(0.6, 0.3), pcm(0.5, 0)]));
  expect(got.length).toBe(1);
  const secs = got[0].length / 2 / 16000;
  expect(secs).toBeGreaterThan(0.7);
  expect(secs).toBeLessThan(1.3);
});

test("VAD ignores silence and very short blips", () => {
  expect(feedAll(new UtteranceBuffer(defaultConfig()), pcm(1.0, 0))).toEqual([]);
  expect(feedAll(new UtteranceBuffer(defaultConfig()), Buffer.concat([pcm(0.5, 0), pcm(0.06, 0.4), pcm(0.6, 0)]))).toEqual([]);
});

test("VAD handles odd chunk sizes", () => {
  const b = new UtteranceBuffer(defaultConfig());
  const audio = Buffer.concat([pcm(0.3, 0), pcm(0.5, 0.3), pcm(0.5, 0)]);
  const got: Buffer[] = [];
  let i = 0;
  while (i < audio.length) {
    const step = 2 * (137 + (i % 5) * 31);
    const r = b.feed(audio.subarray(i, i + step));
    i += step;
    if (r) got.push(r);
  }
  expect(got.length).toBe(1);
});

test("percentiles and trace stages", () => {
  expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
  const st = new LatencyStats();
  const tr = new TurnTrace("t1", "x");
  tr.stage("a", () => undefined);
  tr.add("b", 5.0);
  st.recordTrace(tr);
  const rep = st.report();
  expect(rep.b.p50).toBe(5.0);
  expect(rep.local_total).toBeDefined();
});

// ---------------------------------------------------------------- server, with a fake bridge (no Gemini)

class FakeBridge implements Bridge {
  static last: FakeBridge;
  playback = 0;
  received: { pcm: Buffer; raw?: Buffer }[] = [];
  constructor(private toClient: ToClient) {
    FakeBridge.last = this;
  }
  async start() {
    this.toClient("event", { type: "ready" });
  }
  sendAudio(chunk: Buffer, raw?: Buffer) {
    this.received.push({ pcm: chunk, raw });
    this.toClient("audio", Buffer.from(chunk).reverse());
  }
  onPlaybackDone() {
    this.playback += 1;
  }
  close() {}
}

let app: App | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function serve(a: App): Promise<string> {
  app = a;
  await new Promise<void>((r) => a.server.listen(0, "127.0.0.1", r));
  return `127.0.0.1:${(a.server.address() as AddressInfo).port}`;
}

/** A WebSocket client that hands out messages in order. */
async function wsClient(url: string) {
  const ws = new WebSocket(url);
  const inbox: { data: Buffer; binary: boolean }[] = [];
  const waiters: (() => void)[] = [];
  ws.on("message", (data, binary) => {
    inbox.push({ data: data as Buffer, binary });
    waiters.shift()?.();
  });
  await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
  const next = async () => {
    while (!inbox.length) await new Promise<void>((r) => waiters.push(r));
    return inbox.shift()!;
  };
  return { ws, next };
}

test("WebSocket round trip and stats", async () => {
  const host = await serve(createApp({
    cfg: defaultConfig(), bridgeFactory: (_c, _x, _s, toClient) => new FakeBridge(toClient), secondListener: null, conn: connect(":memory:"),
  }));
  const { ws, next } = await wsClient(`ws://${host}/ws?user=raju`);
  expect(JSON.parse(String((await next()).data)).type).toBe("ready");
  ws.send(Buffer.from([1, 2, 3, 4]));
  expect([...(await next()).data]).toEqual([4, 3, 2, 1]);
  ws.send(JSON.stringify({ type: "playback_done" }));
  ws.send(JSON.stringify({ type: "client_latency", ms: 812 }));
  ws.send(Buffer.from([5, 6]));
  expect([...(await next()).data]).toEqual([6, 5]);
  ws.close();
  await sleep(20);
  expect(FakeBridge.last.playback).toBe(1);
  const stats = await (await fetch(`http://${host}/stats`)).json() as { stages: Record<string, { p50: number }> };
  expect(stats.stages.client_speech_end_to_first_audio.p50).toBe(812);
  expect((await fetch(`http://${host}/`)).status).toBe(200);
  expect(await (await fetch(`http://${host}/audit/no-such-turn`)).json()).toEqual([]);
  expect((await fetch(`http://${host}/nope`)).status).toBe(404);
});

test("a bridge setup error (like no API key) reaches the browser, not a silent disconnect", async () => {
  const saved = { a: process.env.GEMINI_API_KEY, b: process.env.GOOGLE_API_KEY, c: process.env.GOOGLE_GENAI_USE_VERTEXAI };
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
  try {
    const host = await serve(createApp({
      cfg: defaultConfig({ dbPath: ":memory:" }),
      bridgeFactory: () => {
        throw new Error("No API key was provided.");
      },
      secondListener: null,
    }));
    const { next } = await wsClient(`ws://${host}/ws`);
    const m = JSON.parse(String((await next()).data));
    expect(m.type).toBe("error");
    expect(m.message).toContain("GEMINI_API_KEY");
    expect(m.message).toContain("USE_VERTEX"); // the Cloud route is offered too, for orgs that block API keys
  } finally {
    for (const [k, v] of [["GEMINI_API_KEY", saved.a], ["GOOGLE_API_KEY", saved.b], ["GOOGLE_GENAI_USE_VERTEXAI", saved.c]] as const) {
      if (v !== undefined) process.env[k] = v;
    }
  }
});

test.each([false, true])("RNNoise assets and aligned original evidence are explicitly gated: enabled=%s", async enabled => {
  const host = await serve(createApp({ cfg: defaultConfig({ denoisingCandidateEnabled: enabled }),
    bridgeFactory: (_c, _x, _s, toClient) => new FakeBridge(toClient), secondListener: null, conn: connect(":memory:") }));
  expect((await fetch(`http://${host}/audio/rnnoise-worklet.js`)).status).toBe(enabled ? 200 : 404);
  expect((await fetch(`http://${host}/audio/rnnoise-sync.js`)).status).toBe(enabled ? 200 : 404);
  expect((await fetch(`http://${host}/audio/rnnoise-license`)).status).toBe(enabled ? 200 : 404);
  expect((await fetch(`http://${host}/audio/package.json`)).status).toBe(404);
  const { ws, next } = await wsClient(`ws://${host}/ws`);
  await next();
  ws.send(JSON.stringify({ type: "audio_frame", selected: "AQIDBA==", raw: "BQYHCA==" }));
  const response = await next();
  if (enabled) {
    expect(response.binary).toBe(true);
    expect(FakeBridge.last.received).toEqual([{ pcm: Buffer.from([1, 2, 3, 4]), raw: Buffer.from([5, 6, 7, 8]) }]);
  } else expect(JSON.parse(String(response.data))).toMatchObject({ type: "error" });
  const before = FakeBridge.last.received.length;
  for (const invalid of ["null", "[]", "{invalid"]) {
    ws.send(invalid);
    expect(JSON.parse(String((await next()).data)).type).toBe("error");
  }
  for (const selected of ["AQID", "!invalid!", "AQIDBA==".repeat(2000)]) {
    ws.send(JSON.stringify({ type: "audio_frame", selected, raw: "BQYHCA==" }));
    expect(JSON.parse(String((await next()).data)).type).toBe("error");
  }
  ws.send(Buffer.from([1]));
  expect(JSON.parse(String((await next()).data)).type).toBe("error");
  expect(FakeBridge.last.received).toHaveLength(before);
  ws.send(Buffer.from([9, 10]));
  expect([...(await next()).data]).toEqual([10, 9]);
  expect(FakeBridge.last.received.at(-1)).toEqual({ pcm: Buffer.from([9, 10]), raw: undefined });
  ws.close();
});

test("the default bridge refuses to start without a key and says how to fix it", async () => {
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  try {
    const host = await serve(createApp({ cfg: defaultConfig({ dbPath: ":memory:" }), secondListener: null }));
    const { next } = await wsClient(`ws://${host}/ws`);
    const m = JSON.parse(String((await next()).data));
    expect(m).toMatchObject({ type: "error" });
    expect(m.message).toContain("secrets.env");
  } finally {
    if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
  }
});
