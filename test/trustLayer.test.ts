/**
 * Trust layer step 1 (blueprint, "Making the trust layer stronger"):
 *   #5 the second listen answers only with real IDs
 *   #1 the slot vote decides act / ask which / repeat; a voter that heard nothing is "unverified", not a "no"
 *   #7 read-backs say digits one by one, one order line per step, and risky actions need active confirmation
 * plus the second-listen fixes: all speech since the last request, no speculation on replies or short clips.
 */
import type { LiveServerMessage } from "@google/genai";
import { describe, expect, test, vi } from "vitest";
import { acousticEvidence } from "../src/acoustic.js";
import { type Action, newAction } from "../src/actions.js";
import { defaultConfig } from "../src/config.js";
import * as genai from "../src/genai.js";
import { bumpDataVersion, count } from "../src/db.js";
import { LiveBridge, type LiveLike } from "../src/liveBridge.js";
import { CHALLENGE_INSTRUCTION } from "../src/pipeline.js";
import { challengeFor, readbackSteps, spokenDigits } from "../src/readback.js";
import {
  GeminiSecondListener, type Hint, MockSecondListener, type Options, plausibleTranscript, type SecondListenResult, result,
} from "../src/secondListen.js";
import { vote } from "../src/vote.js";
import { pcm, setup, silence } from "./helpers.js";

const BREAKDOWN = { machine: "press 14", issue: "hydraulic leak", parts: [{ part: "bearing 6205", quantity: 2 }] };

/** Agrees like the default mock, and remembers how much audio it was given each time. */
class Recorder extends MockSecondListener {
  lens: number[] = [];
  override async listen(p: Buffer, m: Options, q: Options, h: Hint): Promise<SecondListenResult> {
    this.lens.push(p.length);
    return super.listen(p, m, q, h);
  }
}

// ------------------------------------------------------------------ #5 real IDs only
test.each(["global", "asia-south1"])("Vertex second listen uses its own %s endpoint without moving Live", location => {
  const cfg = defaultConfig({ useVertex: true, vertexProject: "fixture-project", vertexLocation: "us-central1", secondListenLocation: location });
  const client = vi.spyOn(genai, "makeClient");
  try {
    new GeminiSecondListener(cfg);
    expect(client).toHaveBeenCalledWith(expect.objectContaining({ vertexLocation: location, vertexProject: "fixture-project" }));
    expect(cfg.vertexLocation).toBe("us-central1");
  } finally {
    client.mockRestore();
  }
});

test("the second listen's schema allows only real IDs, and anything else is dropped", async () => {
  const calls: { config: { responseSchema: { properties: Record<string, { enum?: string[]; items?: { properties: Record<string, { enum?: string[] }> } }> } } }[] = [];
  const fake = { models: { generateContent: async (req: (typeof calls)[number]) => {
    calls.push(req);
    return { text: JSON.stringify({ machine_id: "MCH-999", parts: [{ part_id: "BRG-6205", quantity: 2 }, { part_id: "none", quantity: null }], confidence: 0.8 }) };
  } } };
  const g = new GeminiSecondListener(defaultConfig(), fake as never);
  const r = await g.listen(silence(), [["MCH-014", "Hydraulic Press 14"]], [["BRG-6205", "Bearing 6205"]]);
  const props = calls[0].config.responseSchema.properties;
  expect(props.machine_id.enum).toEqual(["MCH-014", "none"]);
  expect(props.parts.items!.properties.part_id.enum).toEqual(["BRG-6205", "none"]);
  expect(r.error).toBeNull();
  expect(r.machineId).toBeNull(); // an invented ID is never a value
  expect(r.dropped).toEqual(["MCH-999"]);
  expect(r.parts).toEqual([["BRG-6205", 2]]); // "none" is an abstention
});

// ------------------------------------------------------------------ #1 the slot vote
const act = (machineId = "MCH-014", parts: [string, number][] = [["BRG-6205", 2]]): Action => newAction("report_breakdown", {
  machineId, machineLabel: machineId, issue: "leak", parts: parts.map(([partId, qty]) => ({ partId, partLabel: partId, qty })),
});
const heard = (machineId: string | null, parts: [string, number | null][] = [["BRG-6205", 2]]) => result({ machineId, parts });

test("vote: agreement, and no usable voter is unverified", () => {
  expect(vote(act(), [heard("MCH-014")]).decision).toBe("agree");
  expect(vote(act(), [null]).decision).toBe("unverified");
  expect(vote(act(), [result({ error: "quota" })]).decision).toBe("unverified");
});

test("vote: a voter that heard nothing abstains; it is not a disagreement", () => {
  const v = vote(act(), [heard(null)]);
  expect(v.decision).toBe("unverified");
  expect(v.deciding!.slot).toBe("machine");
  expect(vote(act(), [heard("MCH-014", [])]).decision).toBe("unverified"); // heard no parts
  expect(vote(act(), [heard("MCH-014", [["BRG-6205", null]])]).decision).toBe("unverified"); // heard no quantity
});

test("vote: two values on one slot is a split, with both options", () => {
  let v = vote(act(), [heard("MCH-004")]);
  expect([v.decision, v.deciding!.slot, v.deciding!.options]).toEqual(["split", "machine", ["MCH-014", "MCH-004"]]);
  v = vote(act(), [heard("MCH-014", [["BRG-6205", 12]])]);
  expect([v.decision, v.deciding!.slot, v.deciding!.options]).toEqual(["split", "qty:0", ["2", "12"]]);
  v = vote(act(), [heard("MCH-014", [["BRG-6305", 2]])]);
  expect([v.decision, v.deciding!.slot, v.deciding!.options]).toEqual(["split", "part:0", ["BRG-6205", "BRG-6305"]]);
});

test("vote: Chaukas never picks the majority; three values means repeat", () => {
  expect(vote(act(), [heard("MCH-004"), heard("MCH-004")]).decision).toBe("split"); // 2-to-1 still asks
  expect(vote(act(), [heard("MCH-004"), heard("MCH-013")]).decision).toBe("repeat");
  expect(vote(act(), [heard("MCH-014", [["BRG-6205", 2], ["SEAL-25", 1]])]).decision).toBe("repeat"); // an extra part
});

// ------------------------------------------------------------------ #7 read-backs
test("numbers are read digit by digit", () => {
  expect(spokenDigits("Hydraulic Press 14")).toBe("Hydraulic Press one four");
  expect(spokenDigits("Hydraulic Seal 25 mm")).toBe("Hydraulic Seal two five mm");
  expect(spokenDigits("Conveyor B")).toBe("Conveyor B");
});

test("one order line per read-back step, and the challenge sits on the step that reads its item", () => {
  const a = act("MCH-014", [["BRG-6205", 2], ["BRG-6305", 30]]);
  a.machineLabel = "Hydraulic Press 14";
  const ch = challengeFor(a, 20)!;
  expect(ch).toMatchObject({ kind: "quantity", expect: "30", step: 1 });
  const steps = readbackSteps(a, { challenge: ch });
  expect(steps.map((s) => s.text)).toEqual([
    "Hydraulic Press fourteen, leak. BRG-six two zero five, quantity two. This raises a maintenance request. Haan?",
    "Also BRG-six three zero five, quantity thirty. To confirm, say the quantity.",
  ]);
  expect(challengeFor(newAction("request_lockout", { machineId: "MCH-022", machineLabel: "Conveyor B" }), 20))
    .toMatchObject({ kind: "machine", prompt: "machine name" });
});

test("a breakdown with two parts is confirmed line by line, each after its own read-back", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  const two = { ...BREAKDOWN, parts: [{ part: "bearing 6205", quantity: 2 }, { part: "bearing 6305", quantity: 1 }] };
  const out = await c.propose(s, "report_breakdown", two);
  expect(out.status).toBe("readback");
  expect(out.steps).toBe(2);
  expect(out.say).not.toContain("six three zero five");
  c.onPlaybackDone(s);
  const next = await c.handleReply(s, "haan");
  expect(next.status).toBe("readback");
  expect(next.say).toBe("Also Bearing six three zero five, quantity one. Haan?");
  expect(count(conn, "work_orders")).toBe(0);
  expect((await c.handleReply(s, "haan")).status).toBe("ignored_early"); // the second line has not played yet
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "haan")).status).toBe("executed");
  expect(count(conn, "work_orders")).toBe(1);
  expect(count(conn, "part_requests")).toBe(2);
});

test("when the second listen heard no machine, the read-back names it and haan confirms", async () => {
  const { conn, make } = setup();
  const deaf = new MockSecondListener({ fn: () => result({ machineId: null, parts: [["BRG-6205", 2]] }) });
  const { c, s } = make(deaf);
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(out.status).toBe("readback"); // was a false "disagreement" before
  expect(out.vote).toBe("unverified");
  expect(out.say).toContain("Hydraulic Press fourteen");
  expect(out.say).not.toMatch(/say the machine number/);
  expect(out.instruction).toBeUndefined();
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "haan")).status).toBe("executed");
  expect(count(conn, "work_orders")).toBe(1);
});

test("measured unusable request audio still needs the machine number, not haan", async () => {
  const { conn, make } = setup();
  const { c, s } = make(new MockSecondListener());
  s.addUtterance(pcm(.1, .3));
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(out.say).toMatch(/To confirm, say the machine number\.$/);
  expect(out.instruction).toBe(CHALLENGE_INSTRUCTION);
  s.addUtterance(pcm(.5, .2));
  c.onPlaybackDone(s);
  const h = await c.handleReply(s, "haan");
  expect([h.status, h.say]).toEqual(["unclear", "Please say the machine number to confirm, or no to cancel."]);
  expect(count(conn, "work_orders")).toBe(0);
  s.addUtterance(pcm(.5, .2));
  expect((await c.handleReply(s, "chaudah")).status).toBe("executed"); // Hindi 14
});

test("a different number in the answer is a correction, never a confirm", async () => {
  const { conn, make } = setup();
  const { c, s } = make(null); // no second listen at all: unverified
  await c.propose(s, "report_breakdown", BREAKDOWN);
  c.onPlaybackDone(s);
  const out = await c.handleReply(s, "press 4");
  expect(out.status).toBe("correction");
  expect(s.pending).toBeNull();
  expect(count(conn, "work_orders")).toBe(0);
});

test("the answer can be spoken digits, a teen word or the full name", () => {
  const { c } = setup().make(null);
  const ch = { kind: "machine" as const, expect: "MCH-014", prompt: "machine number", step: 0 };
  for (const said of ["one four", "fourteen", "14", "press number 14 haan", "chaudah"])
    expect(c.checkChallenge(ch, said), said).toBe("match");
});

test("a machine without a number is confirmed by its name", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  const out = await c.propose(s, "request_lockout", { machine: "conveyor b" });
  expect(out.say).toContain("say the machine name");
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "conveyor a")).status).toBe("correction");
  const again = await c.propose(s, "request_lockout", { machine: "conveyor b" });
  expect(again.status).toBe("readback");
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "conveyor bee")).status).toBe("approval_requested");
  expect(count(conn, "approvals")).toBe(1);
});

test("a large quantity is confirmed by saying the quantity", async () => {
  const { make } = setup();
  const { c, s } = make();
  const out = await c.propose(s, "request_part", { part: "bearing 6205", quantity: 50 });
  expect(out.tier).toBe("safety_critical");
  expect(out.say).toBe("Bearing six two zero five, quantity fifty. To confirm, say the quantity.");
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "paanch")).status).toBe("correction");
  await c.propose(s, "request_part", { part: "bearing 6205", quantity: 50 });
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "fifty")).status).toBe("approval_requested");
});

test("with haan confirming all writes, a critical quantity and unusable request audio end in haan, not a challenge", async () => {
  const { conn, make } = setup();
  const { c, s } = make(new MockSecondListener(), { haanConfirmsAllWrites: true });
  const part = await c.propose(s, "request_part", { part: "bearing 6205", quantity: 50 });
  expect([part.tier, part.say, part.instruction]).toEqual(["safety_critical", "Bearing six two zero five, quantity fifty. Haan?", undefined]);
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "haan")).status).toBe("approval_requested");
  s.addUtterance(pcm(.1, .3));
  const breakdown = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(breakdown.say).not.toContain("say the machine number");
  s.addUtterance(pcm(.5, .2));
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "haan")).status).toBe("executed");
  expect(count(conn, "work_orders")).toBe(1);
});

test("a timed-out second listen still reads back, with active confirmation", async () => {
  const { make } = setup();
  const { c, s } = make(new MockSecondListener({ delayS: 0.5 }), { secondListenTimeoutS: 0.05 });
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect([out.status, out.second_listen]).toEqual(["readback", "timeout"]);
  expect(s.pending?.check).toBe("unverified");
  expect(out.say).not.toContain("say the machine number");
});

// Recorded on live voice: the confirmation second listen timed out (Vertex 14-20 s, 429) on every "हां" and every
// spoken machine number, so a confirmation that the live transcript fully matched could never be accepted.
describe("a confirmation whose second listen is down", () => {
  const capture = () => {
    const buffer = pcm(1, .2);
    return { pcm: buffer, task: null, lastSeq: 7, quality: acousticEvidence(buffer) };
  };
  const confirmWith = async (reply: string, opts: { cfg?: Partial<Parameters<typeof defaultConfig>[0]>; part?: boolean;
    sourceText?: string } = {}) => {
    const { make, conn } = setup();
    const listener = new MockSecondListener();
    const { c, s } = make(listener, { activeConfirmWhenUnverified: false, ...opts.cfg });
    s.requireAudioEvidence = true;
    const proposal = opts.part
      ? await c.propose(s, "request_part", { part: "bearing 6205", quantity: 50 })
      : await c.propose(s, "report_breakdown", BREAKDOWN);
    expect(proposal.status).toBe("readback");
    c.onPlaybackDone(s);
    listener.opts.fn = () => result({ error: "Request timed out" });
    s.utterance = capture();
    const out = await c.handleReply(s, reply, undefined, { text: opts.sourceText ?? reply, clipSeq: 7, isCurrent: () => true });
    await c.flushAudit();
    const native = conn.prepare("SELECT count(*) n FROM audit WHERE kind='confirmation_native_only'").get() as { n: number };
    return { out, native: native.n, committed: out.status === "executed" };
  };

  test("a matching local confirmation proceeds on the live transcript alone, and is audited", async () => {
    const { out, native, committed } = await confirmWith("haan");
    expect(committed, JSON.stringify(out)).toBe(true);
    expect(native).toBe(1);
  });

  test("a mismatched live transcript, a safety-critical step or the switch turned off still deny", async () => {
    expect((await confirmWith("haan", { sourceText: "nahin" })).committed).toBe(false);
    expect((await confirmWith("fifty", { part: true })).committed).toBe(false);
    expect((await confirmWith("haan", { cfg: { nativeConfirmOnSecondListenOutage: false } })).committed).toBe(false);
  });

  test("with haan confirming all writes, a safety-critical haan proceeds on the live transcript, a mismatch still denies", async () => {
    const cfg = { haanConfirmsAllWrites: true };
    const { out, native } = await confirmWith("haan", { part: true, cfg });
    expect([out.status, native]).toEqual(["approval_requested", 1]);
    expect((await confirmWith("haan", { part: true, cfg, sourceText: "nahin" })).out.status).not.toBe("approval_requested");
  });
});

test("a confirmation transcribed before its recording closes waits for the clip instead of failing as unbound", async () => {
  // Recorded on live voice: Live transcribed a short "हां" before the gateway VAD heard the silence that closes the
  // clip, so the reply was denied with native_clip_unbound and the worker was asked to repeat a valid confirmation.
  const { make } = setup();
  const listener = new MockSecondListener();
  const { c, s } = make(listener, { activeConfirmWhenUnverified: false });
  s.requireAudioEvidence = true;
  expect((await c.propose(s, "report_breakdown", BREAKDOWN)).status).toBe("readback");
  c.onPlaybackDone(s);
  listener.opts.fn = () => result({ transcript: "haan", confidence: .99 });
  const buffer = pcm(1, .2);
  const source: { clipSeq: number | undefined; text: string; isCurrent: () => boolean; bound: (ms: number) => Promise<void> } = {
    clipSeq: undefined, text: "haan", isCurrent: () => source.clipSeq !== undefined,
    bound: async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      s.utterance = { pcm: buffer, task: null, lastSeq: 9, quality: acousticEvidence(buffer) };
      source.clipSeq = 9;
    },
  };
  expect((await c.handleReply(s, "haan", undefined, source)).status).toBe("executed");
});

test("a second-listen transcript far longer than its clip is rejected as hallucinated", async () => {
  // Recorded on Vertex: a 0.3 s "हां" came back as a whole part request for Lathe 13.
  expect(plausibleTranscript("हां", .3)).toBe(true);
  expect(plausibleTranscript("Lathe 13 ke liye bearing 6304 do piece chahiye, jaldi bhej do please", .3)).toBe(false);
  expect(plausibleTranscript("Hydraulic press 4 mein zor se khatkhat ki awaaz aa rahi hai", 3.5)).toBe(true);
  const generate = vi.fn().mockResolvedValue({ text: JSON.stringify({
    transcript: "Lathe 13 ke liye bearing 6304 do piece chahiye, jaldi bhej do please", machine_id: "MCH-013", confidence: .9 }) });
  const listener = new GeminiSecondListener(defaultConfig({ useVertex: false }),
    { models: { generateContent: generate } } as unknown as ConstructorParameters<typeof GeminiSecondListener>[1]);
  const heard = await listener.listen(pcm(.3, .2), [["MCH-013", "Lathe 13"]], [["PRT-6304", "Bearing 6304"]], { confirmation: true });
  expect(generate).toHaveBeenCalled();
  expect(heard.error).toBe("implausible_transcript");
  expect(heard.machineId ?? null).toBeNull();
});

test("active confirmation for unverified writes can be switched off", async () => {
  const { make } = setup();
  const { c, s } = make(null, { activeConfirmWhenUnverified: false });
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(out.say).toMatch(/Haan\?$/);
});

test("the order card shows the pending order and clears when it ends", async () => {
  const { make } = setup();
  const { c, s } = make();
  expect(c.card(s)).toBeNull();
  await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(c.card(s)).toEqual({
    title: "Breakdown report", tier: "write_reversible", step: 0, steps: 1, check: "agree", confirm: 'Say "haan" to confirm',
    lines: [
      { label: "Machine", value: "Hydraulic Press 14", step: 0 },
      { label: "Problem", value: "hydraulic leak", step: 0 },
      { label: "Part", value: "Bearing 6205 × 2", step: 0 },
    ],
  });
  c.onPlaybackDone(s);
  await c.handleReply(s, "haan");
  expect(c.card(s)).toBeNull();
});

// ------------------------------------------------------------------ what the second listen hears
test("the clip holds all speech since the last request, and a finished request consumes it", async () => {
  const { make } = setup();
  const rec = new Recorder();
  const { c, s } = make(rec);
  s.utterance = null;
  const a = pcm(0.8, 0.3), b = pcm(0.9, 0.3);
  s.addUtterance(a);
  const clip = s.addUtterance(b); // a pause mid-sentence: two utterances, one request
  expect(clip.pcm.length).toBe(a.length + b.length);
  await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(rec.lens).toEqual([a.length + b.length]);
  expect(s.utterance).toBeNull();
});

test("a correction's speech is kept for the corrected request; a plain answer is consumed", async () => {
  const { make } = setup();
  const rec = new Recorder();
  const { c, s } = make(rec);
  await c.propose(s, "report_breakdown", BREAKDOWN);
  c.onPlaybackDone(s);
  const reply = pcm(1.2, 0.3);
  s.addUtterance(reply); // "nahi, press 4 hai"
  expect((await c.handleReply(s, "nahi press 4 hai")).status).toBe("correction");
  expect(s.utterance!.pcm.length).toBe(reply.length);
  const out = await c.propose(s, "report_breakdown", { ...BREAKDOWN, machine: "press 4" });
  expect(out.status).toBe("readback");
  expect(rec.lens.at(-1)).toBe(reply.length); // the second listen heard the correction, not the old request
  c.onPlaybackDone(s);
  s.addUtterance(pcm(0.4, 0.3)); // "haan"
  await c.handleReply(s, "haan");
  expect(s.utterance).toBeNull();
});

test("old speech beyond the clip limit is dropped", () => {
  const { make } = setup();
  const { s } = make();
  s.addUtterance(pcm(10, 0.3), 15);
  const clip = s.addUtterance(pcm(10, 0.3), 15);
  expect(clip.pcm.length).toBe(pcm(10, 0.3).length);
});

// ------------------------------------------------------------------ the bridge
class FakeLive implements LiveLike {
  toolResponses: { id?: string; name?: string; response: Record<string, unknown> }[] = [];
  sendToolResponse(p: { functionResponses: { id?: string; name?: string; response: Record<string, unknown> }[] }) {
    this.toolResponses.push(...p.functionResponses);
  }
  sendRealtimeInput() {}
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
const AUDIO = { serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } } } as unknown as LiveServerMessage;
const settle = (b: LiveBridge) => Promise.all([...b.calls.values()].map((x) => x.done));
const feed = (b: LiveBridge, audio: Buffer) => {
  for (let i = 0; i < audio.length; i += 640) b.sendAudio(audio.subarray(i, i + 640));
};

test("bridge: a pause mid-sentence gives the second listen both halves", () => {
  const rec = new Recorder();
  const { b, s } = makeBridge(rec);
  s.utterance = null;
  feed(b, Buffer.concat([pcm(0.2, 0), pcm(0.6, 0.3), pcm(0.4, 0), pcm(0.6, 0.3), pcm(0.6, 0)]));
  expect(rec.lens.length).toBe(2); // one speculative start per finished utterance
  expect(rec.lens[1]).toBe(s.utterance!.pcm.length);
  expect(rec.lens[1]).toBeGreaterThan(rec.lens[0] + 16000); // the second clip carries both utterances
});

test("bridge: no speculative second listen on a short clip or while a read-back waits", async () => {
  const rec = new Recorder();
  const { b, s } = makeBridge(rec);
  s.utterance = null;
  feed(b, Buffer.concat([pcm(0.2, 0), pcm(0.3, 0.3), pcm(0.4, 0)])); // ~0.8 s, a "haan"
  expect(rec.lens).toEqual([]);
  expect(s.utterance).not.toBeNull();
  await b.onMessage({ serverContent: { inputTranscription: { text: "Report press 14, hydraulic leak", finished: true } } } as LiveServerMessage);
  await b.onMessage(call("c1", "report_breakdown", BREAKDOWN));
  await settle(b);
  expect(s.pending).not.toBeNull();
  const before = rec.lens.length;
  feed(b, Buffer.concat([pcm(0.2, 0), pcm(0.8, 0.3), pcm(0.4, 0)])); // the worker answers the read-back
  expect(rec.lens.length).toBe(before);
});

test("bridge: after a 'details changed' re-read, the confirm counts once it has played", async () => {
  const { b, s, live, conn } = makeBridge();
  await b.onMessage({ serverContent: { inputTranscription: { text: "Report press 14, hydraulic leak", finished: true } } } as LiveServerMessage);
  await b.onMessage(call("c1", "report_breakdown", BREAKDOWN));
  await settle(b);
  await b.onMessage(AUDIO);
  b.onPlaybackDone();
  bumpDataVersion(conn);
  await b.onMessage(call("c2", "user_reply", { text: "haan" }));
  await settle(b);
  expect(live.toolResponses.at(-1)!.response.status).toBe("readback_again");
  expect(s.readbackPlayed).toBe(false);
  await b.onMessage(AUDIO);
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(true); // before the fix this stayed false and every "haan" was ignored
  await b.onMessage(call("c3", "user_reply", { text: "haan" }));
  await settle(b);
  expect(live.toolResponses.at(-1)!.response.status).toBe("executed");
  expect(count(conn, "work_orders")).toBe(1);
});

test("bridge: the order card follows the pending action, and the challenge instruction reaches Live", async () => {
  const { b, sent, live } = makeBridge(null);
  const cards = () => sent.filter(([k, p]) => k === "event" && (p as { type: string }).type === "order").map(([, p]) => (p as { card: unknown }).card);
  await b.onMessage(call("c1", "request_lockout", { machine: "press 14" }));
  await settle(b);
  expect(live.toolResponses.at(-1)!.response.instruction).toBe(CHALLENGE_INSTRUCTION);
  expect(cards().at(-1)).toMatchObject({ title: "Lockout request", confirm: "Say the machine number to confirm" });
  await b.onMessage({ serverContent: { interrupted: true } } as unknown as LiveServerMessage);
  expect(cards().at(-1)).toBeNull();
});
