import { expect, test, vi } from "vitest";
import { GoogleGenAI, LiveServerMessage } from "@google/genai";
import { defaultConfig } from "../src/config.js";
import { WorkStatus, receipt } from "../src/workStatus.js";
import { acousticEvidence, seededNoise } from "../src/acoustic.js";
import { GeminiSecondListener, MockSecondListener, parseAnswer, result } from "../src/secondListen.js";
import { vote } from "../src/vote.js";
import { newAction } from "../src/actions.js";
import { LiveBridge, type LiveLike } from "../src/liveBridge.js";
import { setup, pcm } from "./helpers.js";
import type { RoutedAnswer } from "../src/answers.js";
import type { Out } from "../src/pipeline.js";

test("superseded status cannot overwrite current work, dispatch stays pinned and unknown is not cancellation", () => {
  const events: { stage: string; sequence: number }[] = [];
  const work = new WorkStatus("session", event => events.push(event));
  const old = work.begin("old", "check_stock")!;
  const current = work.begin("new", "report_breakdown")!;
  expect(work.update(old, "success")).toBe(false);
  work.update(current, "submitting");
  expect(work.begin("other", "check_stock")).toBeUndefined();
  work.cancel();
  expect(events.at(-1)?.stage).toBe("unknown");
  expect(work.active).toBe(current);
  work.end(current, "success");
  expect(events.map(e => e.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
});

test("confirmation keeps the request identity; query IDs never pretend to be vendor tickets", () => {
  const work = new WorkStatus("s", () => {});
  const proposal = work.begin("a", "report_breakdown")!;
  work.update(proposal, "awaiting_confirmation");
  const confirm = work.begin("b", "user_reply")!;
  expect(confirm.requestId).toBe(proposal.requestId);
  expect(confirm.turnId).toBe("b");
  const query = work.begin("q", "check_stock")!;
  expect(receipt(query, { status: "answer", say: "Stock" })).toMatchObject({ kind: "query", state: "answered", provider: "Chaukas" });
  const unknown = receipt(confirm, { status: "submission_unknown", say: "", operation: { kind: "outcome",
    machine: "Compressor 12", partCount: 0, result: { ok: false, kind: "unknown", id: null, created: false, say: "", externalId: "correlation" } } });
  expect(unknown).toMatchObject({ state: "unknown", kind: "request", correlation_id: "correlation" });
  expect(unknown).not.toHaveProperty("record_id");
  expect(receipt(confirm, { status: "executed", say: "", operation: { kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: true, created: true, kind: "work_order", id: 123, say: "", externalId: "verified", externalStatus: "OPEN" } } }))
    .toMatchObject({ kind: "work_order", provider: "MaintainX", state: "confirmed", record_id: 123, machine: "Compressor 12" });
});

test.each([true, false])("an internal request receipt records review submission without claiming current approval/vendor status (created=%s)", created => {
  const work = new WorkStatus("s", () => {}), item = work.begin("confirmed", "user_reply")!;
  const out: Out = { status: "approval_requested", internalRequest: true, say: "Recorded for review.",
    operation: { kind: "outcome", machine: "Compressor 12", partCount: 0,
      result: { ok: true, created, kind: "approval", id: 21, say: "Internal only." } } };
  const message = receipt(item, out);
  expect(message).toMatchObject({ kind: "internal_request", provider: "Chaukas", state: "recorded_for_review", internal_request_id: 21 });
  expect(message).not.toHaveProperty("record_id"); expect(message).not.toHaveProperty("vendor_status");
  expect(work.end(item, "recorded_for_review")).toBe(true);
  expect(work.active).toBeUndefined();
});

test("missing/invalid internal receipts and an unexpected vendor-shaped internal result cannot become recorded or vendor-confirmed", () => {
  const work = new WorkStatus("s", () => {}), item = work.begin("confirmed", "user_reply")!;
  const out: Out = { status: "approval_requested", internalRequest: true, say: "Not verified." };
  expect(receipt(item, out).state).not.toBe("recorded_for_review");
  for (const id of [null, 0, -1, 1.5, [21]]) {
    out.operation = { kind: "outcome", machine: "Compressor 12", partCount: 0,
      result: { ok: true, created: true, kind: "approval", id, say: "Not verified." } };
    expect(receipt(item, out).state).not.toBe("recorded_for_review");
    expect(receipt(item, out)).not.toHaveProperty("internal_request_id");
  }
  out.status = "error";
  out.operation = { kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: true, created: true, kind: "work_order", id: 123, externalId: "unexpected", externalStatus: "OPEN", say: "Unexpected result." } };
  expect(receipt(item, out)).toMatchObject({ provider: "Chaukas", state: "error", kind: "request" });
  expect(receipt(item, out)).not.toHaveProperty("record_id");
});
test("acoustic vetoes detect short, silence and clipping without claiming noise classification", () => {
  expect(acousticEvidence(pcm(0.1, 0.3)).usable).toBe(false);
  expect(acousticEvidence(Buffer.alloc(16000)).usable).toBe(false);
  const clipped = Buffer.alloc(16000); for (let i = 0; i < clipped.length; i += 2) clipped.writeInt16LE(32767, i);
  expect(acousticEvidence(clipped).usable).toBe(false);
  expect(acousticEvidence(pcm(0.5, 0.3)).usable).toBe(true);
});

test("seeded synthetic noise is reproducible, and fractional first-pass quantities are rejected", async () => {
  const clean = pcm(0.5, 0.1);
  expect(seededNoise(clean, 10, 42)).toEqual(seededNoise(clean, 10, 42));
  expect(seededNoise(clean, 10, 43)).not.toEqual(seededNoise(clean, 10, 42));
  const { make } = setup(); const { c, s } = make();
  expect((await c.propose(s, "request_part", { part: "Bearing 6205", quantity: 2.5 })).status).toBe("clarify");
});

test("intent mismatch, missing intent, low confidence and dropped IDs cannot become agreement", () => {
  const action = newAction("report_breakdown", { machineId: "M", machineLabel: "Compressor 12", issue: "Fault" });
  expect(vote(action, [result({ machineId: "M", intent: "check_stock", confidence: 0.99 })]).decision).toBe("split");
  for (const evidence of [
    result({ machineId: "M", intent: null }), result({ machineId: "M", confidence: 0.2 }),
    result({ machineId: "M", intent: "report_breakdown", confidence: null }),
    result({ machineId: "M", dropped: ["invented"] }), result({ machineId: "M", error: "timeout" }),
  ]) expect(vote(action, [evidence]).decision).toBe("unverified");
  const parsed = parseAnswer('{"machine_id":"M","parts":[{"part_id":"P","quantity":2.5}]}', [["M", "Compressor 12"]], [["P", "Bearing"]]);
  expect(parsed).toMatchObject({ intent: null, parts: [["P", null]] });
});

test("second-listener requests carry a finite abort budget and never retry after budget cancellation", async () => {
  const client = new GoogleGenAI({ apiKey: "test-placeholder" }), abort = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
  const generate = vi.spyOn(client.models, "generateContent").mockImplementation(async options => {
    const signal = options.config?.abortSignal;
    if (!signal) throw new Error("Missing abort budget.");
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))));
    throw new Error("Unexpected completion.");
  });
  try {
    const listener = new GeminiSecondListener(defaultConfig(), client);
    const pending = listener.listen(pcm(.5, .3), [["M", "Compressor 12"]], []);
    abort.abort();
    expect((await pending).error).toContain("cancelled");
    expect(timeout).toHaveBeenCalledWith(15000);
    expect(generate).toHaveBeenCalledTimes(1);
  } finally { timeout.mockRestore(); generate.mockRestore(); }
});

test("measured unusable request audio skips the second-listener cloud call and requires a challenge", async () => {
  const listener = new MockSecondListener();
  const { c, s } = setup().make(listener);
  s.addUtterance(pcm(.1, .3));
  expect((await c.propose(s, "report_breakdown", { machine: "press 14", issue: "hydraulic leak" })).status).toBe("readback");
  expect(listener.calls).toBe(0);
  expect(s.pending?.steps[0].challenge).not.toBeNull();
});

test("extra numbers, another equipment family and background sentences cannot satisfy a challenge", () => {
  const { make } = setup(); const { c } = make();
  const ch = { kind: "machine" as const, expect: "MCH-014", prompt: "machine number", step: 0 };
  expect(c.checkChallenge(ch, "14 or 4")).toBe("mismatch");
  expect(c.checkChallenge(ch, "Pump 14")).not.toBe("match");
  expect(c.checkChallenge(ch, "we have 14 boxes")).not.toBe("match");
  expect(c.checkChallenge(ch, "-14")).not.toBe("match");
  expect(c.checkChallenge(ch, "-१४")).not.toBe("match");
  expect(c.checkChallenge(ch, "−১৪")).not.toBe("match");
  expect(c.checkChallenge(ch, "press fourteen")).toBe("match");
});

test("MaintainX-mode casual/short confirmations hit the retry cap; a fresh full readback can recover", async () => {
  const env = setup(); const { c, s } = env.make(new MockSecondListener({ fn: () =>
    result({ machineId: "MCH-014", transcript: "press 14", confidence: .99 }) }), { cmmsProvider: "maintainx" });
  const args = { machine: "press 14", issue: "hydraulic leak" };
  await c.propose(s, "report_breakdown", args); c.onPlaybackDone(s);
  expect((await c.handleReply(s, "yes")).status).toBe("unclear");
  s.requireAudioEvidence = true;
  expect((await c.handleReply(s, "14")).status).toBe("unclear");
  s.addUtterance(pcm(0.1, 0.3));
  expect((await c.handleReply(s, "14")).status).toBe("cancelled");
  expect(s.pending).toBeNull();
  expect(env.conn.prepare("SELECT COUNT(*) n FROM work_orders").get()?.n).toBe(0);
  s.requireAudioEvidence = false;
  await c.propose(s, "report_breakdown", args);
  c.onPlaybackDone(s);
  s.requireAudioEvidence = true;
  const clip = s.addUtterance(pcm(0.5, 0.3));
  if (clip.lastSeq === undefined) throw new Error("Missing synthetic clip sequence.");
  expect((await c.handleReply(s, "press 14", undefined,
    { clipSeq: clip.lastSeq, text: "press 14", isCurrent: () => s.utterance === clip })).status).toBe("executed");
});

test("slow progress audio uses its own channel, never counts as playback and is cancelled before final audio", async () => {
  vi.useFakeTimers();
  const env = setup(); const { c, s } = env.make();
  const sent: Record<string, unknown>[] = [];
  let finish!: (value: RoutedAnswer) => void;
  const answer = new Promise<RoutedAnswer>(resolve => { finish = resolve; });
  const speaker = vi.fn(async () => pcm(0.5, 0.3));
  const b = new LiveBridge(c.cfg, c, s, (kind, payload) => { if (kind === "event" && !Buffer.isBuffer(payload)) sent.push(payload); },
    null, undefined, async () => await answer, speaker);
  const replies: unknown[] = [], microphone: unknown[] = [];
  b.live = { sendClientContent() {}, sendToolResponse(value) { replies.push(value); },
    sendRealtimeInput(value) { microphone.push(value); }, close() {} } satisfies LiveLike;
  try {
    const call = new LiveServerMessage();
    call.toolCall = { functionCalls: [{ id: "q", name: "ask_general_question", args: { question: "What is a bearing?" } }] };
    await b.onMessage(call);
    await vi.advanceTimersByTimeAsync(5999); expect(speaker).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(speaker).toHaveBeenCalledTimes(1);
    expect(sent.filter(e => e.type === "progress_audio")).toHaveLength(1);
    b.onPlaybackDone(); expect(s.readbackPlayed).toBe(false);
    b.sendAudio(pcm(0.1, 0.3)); expect(microphone).toHaveLength(0);
    finish({ status: "answer", say: "A bearing supports a shaft.", answerSource: { workflow: "general", status: "answer", text: "General knowledge" } });
    await Promise.all([...b.calls.values()].map(call => call.done));
    expect(sent.some(e => e.type === "progress_cancel")).toBe(true);
    expect(sent.some(e => e.type === "receipt")).toBe(true);
    expect(replies).toHaveLength(1);
  } finally { b.close(); vi.useRealTimers(); }
});

test.each([false, true])("automatic progress interruption uses an exact playback handshake and never confirms/replays an action: executing=%s", async executing => {
  vi.useFakeTimers();
  const env = setup(), { c, s } = env.make(null, { automaticProgressInterruptionEnabled: true });
  const events: Record<string, unknown>[] = [], microphone: unknown[] = [], replies: unknown[] = [];
  let finish!: (value: RoutedAnswer) => void;
  const answer = new Promise<RoutedAnswer>(resolve => { finish = resolve; });
  const b = new LiveBridge(c.cfg, c, s, (kind, value) => {
    if (kind === "event" && !Buffer.isBuffer(value)) events.push(value);
  }, null, undefined, async () => answer, async () => pcm(1, .2));
  b.live = { sendRealtimeInput(value) { microphone.push(value); }, sendToolResponse(value) { replies.push(value); }, close() {} };
  try {
    const call = new LiveServerMessage();
    call.toolCall = { functionCalls: [{ id: "q", name: "ask_general_question", args: { question: "What is a bearing?" } }] };
    await b.onMessage(call); await vi.advanceTimersByTimeAsync(6000);
    const progress = events.find(event => event.type === "progress_audio")!;
    const requestId = String(progress.request_id), playbackId = String(progress.playback_id);
    b.onProgressInterrupt(requestId, "stale");
    expect(events.at(-1)).toMatchObject({ type: "progress_interrupted", accepted: false });
    b.sendAudio(pcm(.1, .1)); expect(microphone).toHaveLength(0);
    await c.propose(s, "report_breakdown", { machine: "press 14", issue: "hydraulic leak" });
    c.onPlaybackDone(s);
    s.executing = executing;
    b.onProgressInterrupt(requestId, playbackId);
    expect(events.at(-1)).toMatchObject({ type: "progress_interrupted", accepted: true, request_id: requestId, playback_id: playbackId });
    expect(s.executing).toBe(executing);
    if (!executing) {
      expect(s.readbackPlayed).toBe(false); expect(s.pending).toBeNull();
      await c.handleReply(s, "yes");
    }
    b.onPlaybackDone();
    expect(env.conn.prepare("SELECT COUNT(*) n FROM work_orders").get()?.n).toBe(0);
    b.sendAudio(pcm(.1, .2), pcm(.1, .3));
    expect(microphone).toHaveLength(1);
    b.onProgressInterrupt(requestId, playbackId);
    expect(events.at(-1)).toMatchObject({ accepted: false });
    finish({ status: "answer", say: "A bearing supports a shaft.", answerSource: { workflow: "general", status: "answer", text: "Fixture" } });
    await Promise.all([...b.calls.values()].map(call => call.done));
    expect(replies).toHaveLength(0); // the newer pending action superseded the old query
  } finally { s.executing = false; b.close(); vi.useRealTimers(); }
});

test.each([0, 1501])("progress-to-primary race resolves only the same recent playback and never suppresses a new turn: delay=%s", async delay => {
  vi.useFakeTimers();
  const { c, s } = setup().make(null, { automaticProgressInterruptionEnabled: true });
  const events: Record<string, unknown>[] = [], audio: unknown[] = [];
  let finish!: (value: RoutedAnswer) => void;
  const answer = new Promise<RoutedAnswer>(resolve => { finish = resolve; });
  const b = new LiveBridge(c.cfg, c, s, (kind, value) => {
    if (kind === "event" && !Buffer.isBuffer(value)) events.push(value); else if (kind === "audio") audio.push(value);
  }, null, undefined, async () => answer, async () => pcm(1, .2));
  b.live = { sendRealtimeInput() {}, sendToolResponse() {}, close() {} };
  const output = () => b.onMessage(Object.assign(new LiveServerMessage(), { serverContent: {
    modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
    outputTranscription: { text: "A bearing supports a shaft." }, turnComplete: true,
  } }));
  try {
    const call = () => Object.assign(new LiveServerMessage(), { toolCall: { functionCalls: [
      { id: String(events.length), name: "ask_general_question", args: { question: "What is a bearing?" } },
    ] } });
    await b.onMessage(call()); await vi.advanceTimersByTimeAsync(6000);
    const progress = events.find(event => event.type === "progress_audio")!;
    finish({ status: "answer", say: "A bearing supports a shaft.", answerSource: { workflow: "general", status: "answer", text: "Fixture" } });
    await Promise.all([...b.calls.values()].map(call => call.done));
    await output(); expect(audio).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(delay);
    b.onProgressInterrupt(String(progress.request_id), String(progress.playback_id));
    expect(events.at(-1)).toMatchObject({ type: "progress_interrupted", accepted: delay === 0 });
    await output();
    expect(audio).toHaveLength(1); // old completed/invalidated output never regains authority
    await b.onMessage(call()); await Promise.all([...b.calls.values()].map(call => call.done));
    await output(); expect(audio).toHaveLength(2);
  } finally { b.close(); vi.useRealTimers(); }
});

test("warmed fixed Hindi audio starts at six seconds for an eight-second operation, with no second generation or final wait", async () => {
  vi.useFakeTimers();
  const { c, s } = setup().make();
  const events: Record<string, unknown>[] = [], replies: unknown[] = [];
  const speaker = vi.fn(async (_text: string, _signal: AbortSignal) => pcm(.5, .3));
  const b = new LiveBridge(c.cfg, c, s, (kind, value) => { if (kind === "event" && !Buffer.isBuffer(value)) events.push(value); },
    null, undefined, async () => {
      await new Promise(resolve => setTimeout(resolve, 8000));
      return { status: "answer", say: "जाँच पूरी हुई।", localized: true,
        answerSource: { workflow: "general", status: "answer", text: "Local test fixture" } };
    }, speaker);
  b.live = { sendClientContent() {}, sendToolResponse(value) { replies.push(value); }, sendRealtimeInput() {}, close() {} };
  const call = async (id: string) => {
    const msg = new LiveServerMessage();
    msg.toolCall = { functionCalls: [{ id, name: "ask_general_question", args: { question: "Fixture only", reply_language: "hi" } }] };
    await b.onMessage(msg);
  };
  try {
    await call("first");
    await vi.advanceTimersByTimeAsync(5999);
    expect(speaker).toHaveBeenCalledTimes(1);
    expect(events.filter(e => e.type === "progress_audio")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter(e => e.type === "progress_audio")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(replies).toHaveLength(1);
    expect(events.some(e => e.type === "progress_cancel")).toBe(true);
    await vi.advanceTimersByTimeAsync(30000);
    b.sendText("New fixture question");
    await call("second");
    await vi.advanceTimersByTimeAsync(6000);
    expect(events.filter(e => e.type === "progress_audio")).toHaveLength(2);
    expect(speaker).toHaveBeenCalledTimes(1);
    expect(speaker.mock.calls[0][0]).toBe("बस एक पल, जवाब आने में थोड़ा समय लग रहा है।");
    await vi.advanceTimersByTimeAsync(2000);
    expect(replies).toHaveLength(2);
  } finally { b.close(); vi.useRealTimers(); }
});

test("failed native prewarm is explicit and never delays or fails a successful primary query", async () => {
  const { c, s } = setup().make();
  const events: Record<string, unknown>[] = [], replies: unknown[] = [];
  const b = new LiveBridge(c.cfg, c, s, (kind, value) => { if (kind === "event" && !Buffer.isBuffer(value)) events.push(value); },
    null, undefined, async () => ({ status: "answer", say: "जाँच पूरी हुई।", localized: true,
      answerSource: { workflow: "general", status: "answer", text: "Local fixture" } }),
    async () => { throw new Error("Fixture warmup unavailable"); });
  b.live = { sendToolResponse(value) { replies.push(value); }, sendRealtimeInput() {}, close() {} };
  try {
    const msg = new LiveServerMessage();
    msg.toolCall = { functionCalls: [{ id: "q", name: "ask_general_question", args: { reply_language: "hi" } }] };
    await b.onMessage(msg);
    await Promise.all([...b.calls.values()].map(call => call.done));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replies).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ type: "progress_availability", status: "error", language: "hi" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "receipt", kind: "query", state: "answered" }));
    expect(events.some(e => e.type === "progress_audio")).toBe(false);
  } finally { b.close(); }
});

test.each(["final response", "disconnect"])("queued progress is aborted on %s and never played late", async reason => {
  vi.useFakeTimers();
  const env = setup(); const { c, s } = env.make();
  const events: Record<string, unknown>[] = [];
  let finish!: (value: RoutedAnswer) => void, audio!: (value: Buffer) => void;
  let cancelled = false;
  const pendingAnswer = new Promise<RoutedAnswer>(resolve => { finish = resolve; });
  const b = new LiveBridge(c.cfg, c, s, (kind, value) => { if (kind === "event" && !Buffer.isBuffer(value)) events.push(value); }, null, undefined,
    async () => pendingAnswer, async (_text, signal) => {
      signal.addEventListener("abort", () => { cancelled = true; });
      return new Promise<Buffer>(resolve => { audio = resolve; });
    });
  b.live = { sendToolResponse() {}, sendRealtimeInput() {}, close() {} };
  try {
    const msg = new LiveServerMessage(); msg.toolCall = { functionCalls: [{ id: "q", name: "ask_general_question", args: {} }] };
    await b.onMessage(msg); await vi.advanceTimersByTimeAsync(6000);
    if (reason === "disconnect") b.close();
    finish({ status: "answer", say: "Done.", answerSource: { workflow: "general", status: "answer", text: "General knowledge" } });
    await Promise.all([...b.calls.values()].map(call => call.done));
    expect(cancelled).toBe(true);
    audio(pcm(0.5, 0.3)); await vi.advanceTimersByTimeAsync(0);
    expect(events.some(e => e.type === "progress_audio")).toBe(false);
    b.close();
  } finally { b.close(); vi.useRealTimers(); }
});

test.each(["generating", "playing"] as const)("barge-in with progress %s tells the client first, cancels the clip, invalidates the readback and leaves the next turn usable", async phase => {
  vi.useFakeTimers();
  const env = setup(); const { c, s } = env.make();
  const events: Record<string, unknown>[] = [], replies: unknown[] = [];
  let finish!: (value: RoutedAnswer) => void, audio!: (value: Buffer) => void, cancelled = false;
  const answer = new Promise<RoutedAnswer>(resolve => { finish = resolve; });
  const b = new LiveBridge(c.cfg, c, s, (kind, value) => { if (kind === "event" && !Buffer.isBuffer(value)) events.push(value); }, null, undefined,
    async () => answer, async (_text, signal) => {
      signal.addEventListener("abort", () => { cancelled = true; });
      return new Promise<Buffer>(resolve => { audio = resolve; });
    });
  b.live = { sendToolResponse(value) { replies.push(value); }, sendRealtimeInput() {}, close() {} };
  try {
    const call = new LiveServerMessage();
    call.toolCall = { functionCalls: [{ id: "q", name: "ask_general_question", args: { question: "What is a bearing?" } }] };
    await b.onMessage(call); await vi.advanceTimersByTimeAsync(6000);
    if (phase === "playing") { audio(pcm(0.5, 0.3)); await vi.advanceTimersByTimeAsync(0); }
    expect(events.filter(e => e.type === "progress_audio")).toHaveLength(phase === "playing" ? 1 : 0);
    await c.propose(s, "report_breakdown", { machine: "press 14", issue: "hydraulic leak" });
    expect(s.pending).not.toBeNull(); expect(s.readbackPlayed).toBe(false);
    const before = events.length;
    const interrupt = new LiveServerMessage(); interrupt.serverContent = { interrupted: true };
    await b.onMessage(interrupt);
    expect(events[before]).toEqual({ type: "interrupted" });
    expect(events.slice(before).some(e => e.type === "progress_cancel")).toBe(phase === "playing");
    expect(cancelled).toBe(true);
    expect(s.pending).toBeNull();
    await c.handleReply(s, "yes");
    expect(env.conn.prepare("SELECT COUNT(*) n FROM work_orders").get()?.n).toBe(0);
    audio(pcm(0.5, 0.3)); await vi.advanceTimersByTimeAsync(20000);
    expect(events.filter(e => e.type === "progress_audio")).toHaveLength(phase === "playing" ? 1 : 0);
    finish({ status: "answer", say: "A bearing supports a shaft.", answerSource: { workflow: "general", status: "answer", text: "General knowledge" } });
    await Promise.all([...b.calls.values()].map(pending => pending.done));
    const next = new LiveServerMessage();
    next.toolCall = { functionCalls: [{ id: "q2", name: "ask_general_question", args: { question: "What is a gearbox?" } }] };
    const replyCount = replies.length;
    const nextAnswer = new LiveBridge(c.cfg, c, s, () => {}, null, undefined, async () => ({ status: "answer", say: "It changes speed.",
      answerSource: { workflow: "general", status: "answer", text: "General knowledge" } }));
    nextAnswer.live = { sendToolResponse(value) { replies.push(value); }, sendRealtimeInput() {}, close() {} };
    await nextAnswer.onMessage(next);
    await Promise.all([...nextAnswer.calls.values()].map(pending => pending.done));
    expect(replies.length).toBe(replyCount + 1);
    nextAnswer.close();
  } finally { b.close(); vi.useRealTimers(); }
});

test("the default bridge has one voice: no separate progress Live session is opened during slow work", async () => {
  vi.useFakeTimers();
  const { c, s } = setup().make();
  const client = new GoogleGenAI({ apiKey: "test-placeholder" });
  const connect = vi.spyOn(client.live, "connect").mockImplementation(() => new Promise(() => {}));
  const events: Record<string, unknown>[] = [];
  let finish!: (value: RoutedAnswer) => void;
  const answer = new Promise<RoutedAnswer>(resolve => { finish = resolve; });
  const b = new LiveBridge(c.cfg, c, s, (kind, value) => { if (kind === "event" && !Buffer.isBuffer(value)) events.push(value); },
    client, undefined, async () => answer);
  b.live = { sendToolResponse() {}, sendRealtimeInput() {}, close() {} };
  try {
    const call = new LiveServerMessage();
    call.toolCall = { functionCalls: [{ id: "q", name: "ask_general_question", args: { question: "What is a bearing?" } }] };
    await b.onMessage(call); await vi.advanceTimersByTimeAsync(20000);
    expect(connect).not.toHaveBeenCalled();
    expect(events.some(e => e.type === "progress_audio" || e.type === "progress_availability" && e.status === "ready")).toBe(false);
    expect(events.some(e => e.type === "work_status")).toBe(true);
    finish({ status: "answer", say: "A bearing supports a shaft.", answerSource: { workflow: "general", status: "answer", text: "General knowledge" } });
    await Promise.all([...b.calls.values()].map(pending => pending.done));
  } finally { connect.mockRestore(); b.close(); vi.useRealTimers(); }
});
