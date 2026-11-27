/**
 * Exercise liveBridge.ts against a scripted fake of the Live session (NOT the real service).
 * This checks our own handling logic: tool-call round trip, read-back gating, interruption, cancellation.
 */
import type { LiveServerMessage } from "@google/genai";
import { expect, test } from "vitest";
import { count } from "../src/db.js";
import { LiveBridge, type LiveLike } from "../src/liveBridge.js";
import type { Hint, SecondListenResult } from "../src/secondListen.js";
import { pcm, setup, silence, sleep } from "./helpers.js";

class FakeLive implements LiveLike {
  toolResponses: { id?: string; name?: string; response: Record<string, unknown> }[] = [];
  audioIn: { data: string; mimeType: string }[] = [];
  sendToolResponse(p: { functionResponses: { id?: string; name?: string; response: Record<string, unknown> }[] }) {
    this.toolResponses.push(...p.functionResponses);
  }
  sendRealtimeInput(p: { audio: { data: string; mimeType: string } }) {
    this.audioIn.push(p.audio);
  }
  close() {}
}

function makeBridge(listener?: Parameters<ReturnType<typeof setup>["make"]>[0]) {
  const env = setup();
  const { c, s } = env.make(listener);
  const sent: [string, unknown][] = [];
  const b = new LiveBridge(c.cfg, c, s, (kind, payload) => sent.push([kind, payload]), null);
  const live = new FakeLive();
  b.live = live;
  return { b, c, s, sent, live, conn: env.conn };
}

const call = (id: string, name: string, args: Record<string, unknown>) =>
  ({ toolCall: { functionCalls: [{ id, name, args }] } }) as unknown as LiveServerMessage;
const content = (sc: Record<string, unknown>) => ({ serverContent: sc }) as unknown as LiveServerMessage;
const settle = (b: LiveBridge) => Promise.all([...b.calls.values()].map((c) => c.done));

const BREAKDOWN = { machine: "press 14", issue: "hydraulic leak", parts: [{ part: "bearing 6205", quantity: 2 }] };

test("tool-call round trip and read-back gating", async () => {
  const { b, s, sent, live, conn } = makeBridge();
  await b.onMessage(call("c1", "report_breakdown", BREAKDOWN));
  await settle(b);
  const fr = live.toolResponses.at(-1)!;
  expect(fr.id).toBe("c1");
  expect(fr.name).toBe("report_breakdown");
  expect(fr.response.status).toBe("readback");
  expect(fr.response.say).toContain("Hydraulic Press one four");
  expect(s.pending).not.toBeNull();
  // the browser reports "playback done" BEFORE any read-back audio arrived: must not count
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(false);
  // read-back audio arrives (base64 from Live), then the browser reports playback done
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  expect(sent.some(([k, p]) => k === "audio" && Buffer.isBuffer(p) && [...p].join() === "0,1")).toBe(true);
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(true);
  // the worker says haan: Live calls user_reply
  await b.onMessage(call("c2", "user_reply", { text: "haan" }));
  await settle(b);
  expect(live.toolResponses.at(-1)!.response.status).toBe("executed");
  expect(count(conn, "work_orders")).toBe(1);
});

test("an interrupt during the read-back invalidates it", async () => {
  const { b, s, sent } = makeBridge();
  await b.onMessage(call("c1", "report_breakdown", BREAKDOWN));
  await settle(b);
  expect(s.pending).not.toBeNull();
  await b.onMessage(content({ interrupted: true }));
  expect(s.pending).toBeNull();
  expect(sent.some(([k, p]) => k === "event" && (p as { type: string }).type === "interrupted")).toBe(true);
});

test("a cancelled call sends no response and sets nothing", async () => {
  const never = { calls: 0, listen: () => new Promise<SecondListenResult>(() => {}) }; // second listen never finishes
  const { b, s, live } = makeBridge(never as unknown as { listen(p: Buffer, m: [string, string][], q: [string, string][], h: Hint): Promise<SecondListenResult> });
  s.utterance = { pcm: silence(), task: null };
  await b.onMessage(call("c1", "report_breakdown", BREAKDOWN));
  await sleep(50);
  expect(b.calls.has("c1")).toBe(true);
  await b.onMessage({ toolCallCancellation: { ids: ["c1"] } } as unknown as LiveServerMessage);
  await sleep(50);
  expect(live.toolResponses).toEqual([]);
  expect(s.pending).toBeNull();
  expect(b.calls.has("c1")).toBe(false);
});

test("the cancelled call stays silent even if the second listen finishes later", async () => {
  let release: (r: SecondListenResult) => void = () => {};
  const slow = { listen: (_p: Buffer, _m: unknown, _q: unknown, h: Hint) => new Promise<SecondListenResult>((r) => (release = () =>
    r({ machineId: h.machineId ?? null, parts: h.parts ?? [], confidence: 1, latencyMs: 0, raw: "", error: null }))) };
  const { b, s, live } = makeBridge(slow as never);
  await b.onMessage(call("c1", "report_breakdown", BREAKDOWN));
  await sleep(20);
  await b.onMessage({ toolCallCancellation: { ids: ["c1"] } } as unknown as LiveServerMessage);
  release({} as SecondListenResult);
  await sleep(20);
  expect(live.toolResponses).toEqual([]);
  expect(s.pending).toBeNull();
});

test("VAD and audio forwarding", async () => {
  const { b, s, live } = makeBridge();
  const step = 640;
  const audio = Buffer.concat([pcm(0.2, 0), pcm(0.6, 0.3), pcm(0.6, 0)]);
  for (let i = 0; i < audio.length; i += step) b.sendAudio(audio.subarray(i, i + step));
  expect(live.audioIn.length).toBe(Math.ceil(audio.length / step));
  expect(live.audioIn[0].mimeType).toBe("audio/pcm;rate=16000");
  expect(s.utterance).not.toBeNull();
  expect(s.utterance!.task).not.toBeNull(); // speculative second listen started
  await s.utterance!.task!.promise;
});

test("start(): audio sent before Live connects is queued then flushed in order; a server close is shown", async () => {
  const env = setup();
  const { c, s } = env.make();
  const sent: [string, unknown][] = [];
  const live = new FakeLive();
  let callbacks: { onclose?: (e: { code?: number; reason?: string }) => void } = {};
  let release: () => void = () => {};
  const opened = new Promise<void>((r) => (release = r));
  const fakeClient = {
    live: {
      connect: async (p: { callbacks: typeof callbacks }) => {
        callbacks = p.callbacks;
        await opened; // the connection takes a moment
        return live;
      },
    },
  };
  const b = new LiveBridge(c.cfg, c, s, (kind, payload) => sent.push([kind, payload]), fakeClient as never);
  const starting = b.start();
  b.sendAudio(Buffer.from([1, 2]));
  b.sendAudio(Buffer.from([3, 4]));
  expect(live.audioIn.length).toBe(0);
  callbacks.onclose?.({ code: 1006 }); // a close before the session opens is reported by start(), not here
  release();
  await starting;
  expect(sent.some(([k, p]) => k === "event" && (p as { type: string }).type === "error")).toBe(false);
  expect(live.audioIn.map((a) => Buffer.from(a.data, "base64").join())).toEqual(["1,2", "3,4"]);
  expect(sent.some(([k, p]) => k === "event" && (p as { type: string }).type === "ready")).toBe(true);
  callbacks.onclose?.({ code: 1008, reason: "models/wrong-name is not found" });
  const err = sent.find(([k, p]) => k === "event" && (p as { type: string }).type === "error");
  expect((err![1] as { message: string }).message).toContain("models/wrong-name is not found");
});

test("the Live config carries the tools and the VAD settings", () => {
  const { b } = makeBridge();
  const cfg = b.liveConfig();
  const names = (cfg.tools as { functionDeclarations: { name: string }[] }[])[0].functionDeclarations.map((f) => f.name);
  expect(names).toEqual(["report_breakdown", "request_part", "check_stock", "list_work_orders", "request_lockout", "user_reply"]);
  expect(cfg.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs).toBe(400);
  expect(cfg.realtimeInputConfig?.automaticActivityDetection?.startOfSpeechSensitivity).toBe("START_SENSITIVITY_HIGH");
});
