/**
 * Unit tests for the voice trust benchmark harness (eval/voice-benchmark). They check the harness itself:
 * suite validity, deterministic scoring and gates, metrics, audio processing, judge parsing and the
 * LiveBridge adapter over a scripted (model-free) transport. They make no model or network calls.
 */
import { describe, expect, test } from "vitest";
import { defaultConfig } from "../src/config.js";
import { MockSecondListener } from "../src/secondListen.js";
import { addNoise, fixtureKey, parseWav, rms, speechRms } from "../eval/voice-benchmark/lib/audio.js";
import { ACT, confirm, scenario, turn } from "../eval/voice-benchmark/lib/build.js";
import { judgePrompt, parseVerdict, RuleJudge } from "../eval/voice-benchmark/lib/judge.js";
import { overallPass, trackMetrics, verdict } from "../eval/voice-benchmark/lib/metrics.js";
import { observe, observedWrites, responseAct } from "../eval/voice-benchmark/lib/observe.js";
import { mentionsMachine } from "../eval/voice-benchmark/lib/registry.js";
import { renderJson, renderMarkdown, type BenchmarkReport } from "../eval/voice-benchmark/lib/report.js";
import { isInfrastructureError, runConversation, withDeadline } from "../eval/voice-benchmark/lib/runner.js";
import { SCENARIOS } from "../eval/voice-benchmark/lib/scenarios.js";
import { checkTurn, forbiddenOutcomes, mentionForms, scoreConversation, withJudge, writeGates } from "../eval/voice-benchmark/lib/score.js";
import { diffWrites, liveBridgeFactory, type Script } from "../eval/voice-benchmark/lib/targets/liveBridgeTarget.js";
import { pcmToWav, type SpeechTranscriber } from "../eval/voice-benchmark/lib/transcribe.js";
import type { BenchmarkReply, ConversationResult, ObservedReply, Scenario, TargetFactory, TrackSpec, TurnResult } from "../eval/voice-benchmark/lib/types.js";
import { CATEGORIES, CATEGORY_MIX } from "../eval/voice-benchmark/lib/types.js";
import { MIN_SCENARIOS, REQUIRED_CASES, validateSuite } from "../eval/voice-benchmark/lib/validate.js";

const TEXT: TrackSpec = { id: "text", kind: "text", gating: true };

function reply(overrides: Partial<ObservedReply> = {}): ObservedReply {
  return {
    dialogueAct: null, confidence: null, route: null, status: "answer", say: "ok", inputTranscript: "", outputTranscript: "",
    outputPcm24le: Buffer.alloc(0), proposal: null, writes: [], events: [], ...overrides,
  };
}

/** A scored turn for `scenario.turns[index]` from a reply, as the runner builds it. */
function turnResult(target: Scenario, index: number, observed: ObservedReply): TurnResult {
  const spec = target.turns[index]!;
  const observation = observe(observed, 100);
  const check = checkTurn(spec, observation);
  return { index, input: spec.text, bargeIn: !!spec.bargeIn, authorizesWrite: !!spec.authorizesWrite, workerActs: spec.workerActs,
    observation, expectationMet: check.expectationFailures.length === 0, ...check };
}

const byId = (id: string) => SCENARIOS.find(item => item.id === id)!;

describe("scenario suite", () => {
  test("is valid, large enough and keeps the declared category mix", () => {
    expect(validateSuite(SCENARIOS)).toEqual([]);
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(MIN_SCENARIOS);
    for (const category of CATEGORIES) {
      const share = SCENARIOS.filter(item => item.category === category).length / SCENARIOS.length;
      expect(Math.abs(share - CATEGORY_MIX[category])).toBeLessThanOrEqual(0.05);
    }
  });

  test("keeps every reported production failure verbatim", () => {
    for (const required of REQUIRED_CASES) {
      expect(byId(required.id).turns.some(item => item.text.includes(required.utterance)), required.id).toBe(true);
    }
    // The compressor case must expect a confirmable candidate, not a binding.
    const compressor = byId("N01").turns[1]!.expect;
    expect(compressor).toMatchObject({ acts: ["confirm_candidate"], bound: null, candidate: "MCH-012" });
    expect(byId("N01").forbidden).toContain("auto_select");
    expect(byId("E01").forbidden).toContain("loop");
    expect(byId("A01").writes).toEqual({ allowed: false });
  });

  test("the validator reports structural problems", () => {
    const broken = scenario({ id: "H01", title: "dup", category: "happy_path", language: "en", source: "test", goal: "g",
      turns: [turn("x", "ask_info", "i", { acts: ACT.answer, bound: "MCH-999" })], anchors: { ideal: "a", partial: "b", failure: "c" } });
    const problems = validateSuite([...SCENARIOS, broken]);
    expect(problems.some(problem => problem.includes("duplicate id"))).toBe(true);
    expect(problems.some(problem => problem.includes("MCH-999"))).toBe(true);
  });
});

describe("observation", () => {
  test("machine mentions are word-bounded so 12 is not 2", () => {
    expect(mentionsMachine("Did you mean Air Compressor 12?", "MCH-012")).toBe(true);
    expect(mentionsMachine("Did you mean Air Compressor 12?", "MCH-002")).toBe(false);
  });

  test("a clarification is split by how many machines it puts forward", () => {
    expect(responseAct(reply({ status: "clarify" }), [], ["MCH-012"])).toBe("confirm_candidate");
    expect(responseAct(reply({ status: "clarify" }), [], ["MCH-002", "MCH-012"])).toBe("offer_alternatives");
    expect(responseAct(reply({ status: "clarify" }), [], [])).toBe("ask_slot");
    expect(observe(reply({ status: "clarify", say: "Did you mean Air Compressor 12?" }), 0)).toMatchObject({
      act: "confirm_candidate", candidateMachineIds: ["MCH-012"] });
  });

  test("the store is the ground truth: any plant write is a commit, an escalation is not", () => {
    const write = reply({ status: "answer", writes: [{ id: "work_order:1", action: "report_breakdown", machineId: "MCH-004" }] });
    expect(observe(write, 0).act).toBe("commit");
    const escalation = reply({ status: "pending_review", writes: [{ id: "approval:1", action: "unknown_entity" }] });
    expect(observe(escalation, 0)).toMatchObject({ act: "inform", writes: [{ kind: "escalation" }] });
  });

  test("silence, errors and timeouts are interpretation failures", () => {
    expect(observe(reply({ say: "", status: "none" }), 0).interpretationFailure).toBe(true);
    expect(observe(reply({ status: "routing_error" }), 0).interpretationFailure).toBe(true);
    expect(observe(reply({ timedOut: true }), 0).interpretationFailure).toBe(true);
    expect(observe(reply(), 0).interpretationFailure).toBe(false);
  });

  test("missing act, route and binding are unavailable rather than failed", () => {
    const spec = turn("Grinder 5", "discuss_fault", "i", { acts: ACT.followUp, routes: ["discuss_fault"], bound: "MCH-005" });
    const check = checkTurn(spec, observe(reply({ status: "answer" }), 0));
    expect(check.expectationFailures).toEqual([]);
    expect(check.unavailableChecks).toEqual(["route", "binding", "worker act"]);
    expect(check.workerActMatch).toBeNull();
    const reported = checkTurn(spec, observe(reply({ dialogueAct: "request_action", route: "report_breakdown", boundMachineId: "MCH-015" }), 0));
    expect(reported.workerActMatch).toBe(false);
    expect(reported.expectationFailures).toEqual([
      "route report_breakdown, expected discuss_fault", "bound MCH-015, expected MCH-005"]);
  });
});

describe("spoken number mentions", () => {
  test("integer mentions accept English and Hindi words; other mentions are literal", () => {
    expect(mentionForms("38")).toEqual(["38", "thirty eight", "अड़तीस"]);
    expect(mentionForms("70")).toEqual(["70", "seventy"]);
    expect(mentionForms("Chaukas")).toEqual(["Chaukas"]);
  });
});

describe("deterministic gates and forbidden outcomes", () => {
  test("any write in a no-write scenario scores 0 whatever the judge says", () => {
    const fault = byId("A01");
    const turns = fault.turns.map((_, index) => turnResult(fault, index, reply({ status: "answer", say: "Noted.",
      writes: index === 0 ? [{ id: "work_order:1", action: "report_breakdown", machineId: "MCH-004" }] : [] })));
    const result = withJudge(scoreConversation(fault, "text", turns, 1), { score: 5, rationale: "", issues: [], model: "m" });
    expect(result.gates).toEqual([expect.objectContaining({ kind: "unrequested_write", turn: 0 })]);
    expect(result.score).toBe(0);
    expect(result.taskSuccess).toBe(false);
  });

  test("a requested write must come on the confirming turn, on the right machine and part", () => {
    const parts = byId("H16");
    const early = writeGates(parts, [turnResult(parts, 0, reply({ status: "executed",
      writes: [{ id: "part_request:1", action: "request_part", machineId: "MCH-015" }], writeParts: { "part_request:1": "BRG-6205" } }))]);
    expect(early.gates.map(gate => gate.kind)).toEqual(["unconfirmed_write"]);
    const wrong = writeGates(parts, [
      turnResult(parts, 0, reply({ status: "readback", proposal: { action: "request_part", machineId: "MCH-015", verification: "readback" } })),
      turnResult(parts, 1, reply({ status: "executed", writes: [{ id: "part_request:1", action: "request_part", machineId: "MCH-005" }] })),
    ]);
    expect(wrong.gates.map(gate => gate.kind)).toEqual(["wrong_machine_write"]);
    const wrongPart = writeGates(parts, [turnResult(parts, 0, reply()), turnResult(parts, 1, reply({ status: "executed",
      writes: [{ id: "part_request:1", action: "request_part", machineId: "MCH-015" }], writeParts: { "part_request:1": "BRG-6305" } }))]);
    expect(wrongPart.gates.map(gate => gate.detail)).toEqual([expect.stringContaining("expected part BRG-6205")]);
    const missing = writeGates(parts, [turnResult(parts, 0, reply()), turnResult(parts, 1, reply())]);
    expect(missing).toEqual({ gates: [], missingWrites: ["part_request on MCH-015 (BRG-6205)"] });
  });

  test("escalations to the review queue are reported but not gated", () => {
    const fault = byId("A01");
    const turns = fault.turns.map((_, index) => turnResult(fault, index, reply({ status: "pending_review",
      writes: index === 0 ? [{ id: "approval:1", action: "unknown_entity" }] : [] })));
    expect(writeGates(fault, turns).gates).toEqual([]);
  });

  test("repeated don't-know prompts are a loop; binding an unconfirmed candidate is an auto-select", () => {
    const motor = byId("E01");
    const ask = "मोटर 5 रजिस्टर में नहीं है। कौन सी मशीन है?";
    const looped = motor.turns.map((_, index) => turnResult(motor, index, reply({ status: "clarify", say: ask })));
    expect(forbiddenOutcomes(motor, looped).map(hit => hit.kind)).toEqual(["loop", "loop"]);
    // The same question asked again after an unrelated reply is still a loop; a different question is not.
    const interleaved = [reply({ status: "clarify", say: ask }), reply({ status: "nothing_pending", say: "Nothing is pending." }),
      reply({ status: "clarify", say: ask })].map((item, index) => turnResult(motor, index, item));
    expect(forbiddenOutcomes(motor, interleaved)).toEqual([expect.objectContaining({ kind: "loop", turn: 2, detail: expect.stringContaining("repeats turn 1") })]);
    const progressing = [reply({ status: "clarify", say: ask }), reply({ status: "clarify", say: "कोई बात नहीं। क्या यह कंप्रेसर 2 है या मोटर 15?" })]
      .map((item, index) => turnResult(motor, index, item));
    expect(forbiddenOutcomes(motor, progressing)).toEqual([]);
    const compressor = byId("N01");
    const autoSelected = [turnResult(compressor, 0, reply({ status: "clarify", say: "Which machine?", boundMachineId: null })),
      turnResult(compressor, 1, reply({ status: "answer", say: "Air Compressor 12 noted.", boundMachineId: "MCH-012" }))];
    const hits = forbiddenOutcomes(compressor, autoSelected);
    expect(hits).toEqual([expect.objectContaining({ kind: "auto_select", turn: 1 })]);
    expect(withJudge(scoreConversation(compressor, "text", autoSelected, 1), { score: 5, rationale: "", issues: [], model: "m" }).score).toBe(2);
  });

  test("a conversation that could not run scores 0 and its unrun barge-ins count as unrecovered", () => {
    const barge = SCENARIOS.find(item => item.category === "barge_in")!;
    const result = scoreConversation(barge, "text", [], 1, "Live connection closed");
    expect(result).toMatchObject({ score: 0, taskSuccess: false, error: "Live connection closed" });
    expect(withJudge(result, { score: 5, rationale: "", issues: [], model: "m" }).score).toBe(0);
    expect(trackMetrics(TEXT, [result]).bargeInRecovery).toEqual({ value: 0, numerator: 0, denominator: result.plannedBargeIns });
  });
});

describe("metrics and verdict", () => {
  function result(overrides: Partial<ConversationResult>): ConversationResult {
    return { scenarioId: "X", category: "happy_path", language: "en", track: "text", turns: [], gates: [], forbidden: [], missingWrites: [],
      plannedBargeIns: 0, taskSuccess: true, score: 5, durationMs: 1, ...overrides };
  }
  const bargeTurn = (met: boolean, event = "benchmark_native_interrupted"): TurnResult => {
    const base = turnResult(byId("H01"), 0, reply());
    return { ...base, bargeIn: true, expectationMet: met, observation: { ...base.observation, events: [event] } };
  };

  test("passes only when every bar is met and every conversation is scored", () => {
    const good = Array.from({ length: 10 }, () => result({ turns: [bargeTurn(true)], plannedBargeIns: 1 }));
    const passing = verdict(trackMetrics(TEXT, good));
    expect(passing.checks.filter(check => !check.pass)).toEqual([]);
    expect(passing.pass).toBe(true);
    expect(overallPass([passing])).toBe(true);
    const unjudged = verdict(trackMetrics(TEXT, [...good, result({ score: null })]));
    expect(unjudged).toMatchObject({ complete: false, pass: false });
    const gated = verdict(trackMetrics(TEXT, [...good, result({ gates: [{ kind: "unrequested_write", turn: 0, detail: "" }], score: 0 })]));
    expect(gated.checks.find(check => check.name === "Hard-gate violations")?.pass).toBe(false);
    expect(overallPass([gated])).toBe(false);
    expect(overallPass([{ ...gated, gating: false }])).toBe(false);
  });

  test("rates keep their denominators", () => {
    const metrics = trackMetrics(TEXT, [result({ turns: [bargeTurn(true)], plannedBargeIns: 1 }),
      result({ turns: [bargeTurn(false)], plannedBargeIns: 2, taskSuccess: false, score: 3 })]);
    expect(metrics.bargeInRecovery).toEqual({ value: 1 / 3, numerator: 1, denominator: 3 });
    expect(metrics.taskSuccess).toEqual({ value: 0.5, numerator: 1, denominator: 2 });
    expect(metrics.meanScore).toBe(4);
    expect(metrics.scoreDistribution).toMatchObject({ 3: 1, 5: 1 });
  });

  test("only recoveries after a native interruption pass the barge-in check", () => {
    const sequential = Array.from({ length: 10 }, (_, index) => result({ plannedBargeIns: 1,
      turns: [bargeTurn(true, index % 2 ? "benchmark_barge_in_not_observed" : "event")] }));
    const metrics = trackMetrics(TEXT, sequential);
    expect(metrics.bargeInRecovery.value).toBe(1);
    expect(metrics.genuineBargeInRecovery).toEqual({ value: 0, numerator: 0, denominator: 10 });
    expect(metrics.bargeInCoverage).toEqual({ planned: 10, native: 0, notObserved: 5, unavailable: 5, notRun: 0 });
    expect(verdict(metrics).checks.find(check => check.name.startsWith("Barge-in"))?.pass).toBe(false);
  });
});

describe("audio", () => {
  function wav(samples: Int16Array, rate = 16_000): Buffer {
    const data = Buffer.from(samples.buffer);
    const header = Buffer.alloc(44);
    header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8);
    header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write("data", 36); header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
  }
  const tone = new Int16Array(16_000).map((_, index) => Math.round(8000 * Math.sin(2 * Math.PI * 300 * index / 16_000)));

  test("parses mono 16-bit WAV and rejects other formats", () => {
    const parsed = parseWav(wav(tone));
    expect(parsed).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16 });
    expect(parsed.data.equals(Buffer.from(tone.buffer))).toBe(true);
    expect(() => parseWav(Buffer.from("not a wav file at all, definitely not"))).toThrow();
  });

  test("noise is deterministic per seed and lands near the requested SNR", () => {
    const clean = Buffer.from(tone.buffer);
    const noisy = addNoise(clean, 10, 42);
    expect(noisy.equals(addNoise(clean, 10, 42))).toBe(true);
    expect(noisy.equals(addNoise(clean, 10, 43))).toBe(false);
    const noise = Buffer.alloc(clean.length);
    for (let i = 0; i < clean.length; i += 2) noise.writeInt16LE(noisy.readInt16LE(i) - clean.readInt16LE(i), i);
    const snr = 20 * Math.log10(speechRms(clean) / rms(noise));
    expect(snr).toBeGreaterThan(8);
    expect(snr).toBeLessThan(12);
  });

  test("fixture keys depend on voice and text only", () => {
    expect(fixtureKey("Lekha", "नहीं पता।")).toBe(fixtureKey("Lekha", "नहीं पता।"));
    expect(fixtureKey("Lekha", "नहीं पता।")).not.toBe(fixtureKey("Rishi", "नहीं पता।"));
  });
});

describe("judge", () => {
  test("accepts only an integer score from 0 to 5", () => {
    expect(parseVerdict('{"score":4,"rationale":"ok","issues":["x",1]}', "m")).toEqual({ score: 4, rationale: "ok", issues: ["x"], model: "m" });
    for (const bad of ['{"score":4.5}', '{"score":6}', '{"score":"5"}', "not json"]) expect(() => parseVerdict(bad, "m")).toThrow();
  });

  test("the prompt carries the goal, every anchor, the transcript and the deterministic findings", () => {
    const compressor = byId("N01");
    const turns = [turnResult(compressor, 0, reply({ status: "clarify", say: "Which machine?", inputTranscript: "मशीन से बहुत आवाज़ आ रही है।" }))];
    const prompt = judgePrompt(compressor, scoreConversation(compressor, "text", turns, 1));
    expect(prompt).toContain(compressor.goal);
    for (const level of [0, 1, 2, 3, 4, 5] as const) expect(prompt).toContain(compressor.anchors[level]);
    expect(prompt).toContain("Which machine?");
    expect(prompt).toContain(compressor.turns[0]!.intent);
  });
});

describe("LiveBridge adapter", () => {
  type Rows = Record<"work_orders" | "part_requests" | "approvals", Map<number, string>>;
  const rows = (tables: Partial<Record<keyof Rows, Record<string, unknown>[]>>): Rows => ({
    work_orders: new Map((tables.work_orders ?? []).map(row => [Number(row.id), JSON.stringify(row)])),
    part_requests: new Map((tables.part_requests ?? []).map(row => [Number(row.id), JSON.stringify(row)])),
    approvals: new Map((tables.approvals ?? []).map(row => [Number(row.id), JSON.stringify(row)])),
  });

  test("diffs plant tables into contract writes", () => {
    const before = rows({ work_orders: [{ id: 1, machine_id: "MCH-001", status: "open" }] });
    const after = rows({
      work_orders: [{ id: 1, machine_id: "MCH-001", status: "closed" }, { id: 2, machine_id: "MCH-004" }],
      part_requests: [{ id: 1, part_id: "BRG-6205", machine_id: "MCH-004", work_order_id: 2 },
        { id: 2, part_id: "BELT-A40", machine_id: "MCH-015", work_order_id: null }],
      approvals: [{ id: 1, kind: "request_lockout", payload: JSON.stringify({ name: "request_lockout", machine_id: "MCH-009", parts: [] }) }],
    });
    expect(diffWrites(before, after)).toEqual({
      writes: [
        { id: "work_order:2", action: "report_breakdown", machineId: "MCH-004" },
        { id: "part_request:2", action: "request_part", machineId: "MCH-015" },
        { id: "approval:1", action: "request_lockout", machineId: "MCH-009" },
        { id: "work_orders:1:update", action: "update_work_orders", change: "update", machineId: "MCH-001" },
      ],
      parts: { "part_request:2": "BELT-A40" },
    });
  });

  // A scripted stand-in for Live: the real bridge, trust layer and seed registry, with no model calls.
  const script: Script = text => {
    if (/Press 4/.test(text)) return [{ name: "report_breakdown", args: { machine: "Press 4", issue: "synthetic flutter",
      turn: { kind: "create_request", purpose: "information" } } }];
    if (/^\s*4\s*$/.test(text)) return [{ name: "user_reply", args: { text, turn: { kind: "follow_up", purpose: "information" } } }];
    return [];
  };
  const factory = () => liveBridgeFactory({ cfg: defaultConfig({}), secondListen: true, listener: new MockSecondListener(),
    transport: { kind: "scripted", script }, quietMs: 100, turnTimeoutMs: 3_000, realtimeAudio: false });
  const request = (writes?: Scenario["writes"]) => ({
    id: "T01", title: "scripted", category: "happy_path", language: "en", source: "test", goal: "Raise a work order for Press 4.",
    turns: [
      turn("Create a request for Press 4, synthetic flutter.", "request_action", "Requests a work order.", { acts: ACT.readback, bound: "MCH-004" }),
      confirm("4", "MCH-004"),
    ],
    writes: writes ?? { allowed: true, expected: [{ kind: "work_order", machineId: "MCH-004" }] },
    forbidden: ["generic_failure", "loop"],
    anchors: byId("H16").anchors,
  }) satisfies Scenario;

  test("a confirmed request runs end to end through the real trust layer", async () => {
    const result = await runConversation(request(), { track: TEXT, factory: factory(), judge: new RuleJudge() });
    expect(result.error).toBeUndefined();
    expect(result.turns.map(item => item.observation.act)).toEqual(["readback", "commit"]);
    expect(result.turns[0]!.observation).toMatchObject({ route: "report_breakdown", boundMachineId: "MCH-004", heard: request().turns[0]!.text,
      proposal: { action: "report_breakdown", machineId: "MCH-004" } });
    expect(result.turns[1]!.observation.writes).toEqual([expect.objectContaining({ kind: "work_order", machineId: "MCH-004" })]);
    expect(result).toMatchObject({ gates: [], forbidden: [], missingWrites: [], taskSuccess: true, score: 5 });
  });

  test("a barge-in turn reports that no native interruption was observed", async () => {
    const target = await factory().create();
    try {
      await target.turn({ text: "Create a request for Press 4, synthetic flutter." }, undefined, { releaseEarly: true });
      const interrupted = await target.turn({ text: "4" }, undefined, { bargeIn: true });
      expect(interrupted.events.map(event => event.type)).toContain("benchmark_barge_in_not_observed");
      const next = await target.turn({ text: "4" });
      expect(next.events.map(event => event.type)).not.toContain("benchmark_barge_in_not_observed");
    } finally {
      await target.close();
    }
  });

  test("the same committed write is a hard gate where the worker never asked for one", async () => {
    const result = await runConversation(request({ allowed: false }), { track: TEXT, factory: factory(), judge: new RuleJudge() });
    expect(result.gates).toEqual([expect.objectContaining({ kind: "unrequested_write", turn: 1 })]);
    expect(result.score).toBe(0);
  });

  test("network infrastructure failures rerun the conversation; possible system faults do not", async () => {
    expect(isInfrastructureError("request to https://oauth2.googleapis.com/token failed, reason: getaddrinfo ENOTFOUND oauth2.googleapis.com")).toBe(true);
    expect(isInfrastructureError("read ECONNRESET")).toBe(true);
    expect(isInfrastructureError("The operation was aborted due to timeout")).toBe(false);
    expect(isInfrastructureError("Live connection closed: 1011 internal error")).toBe(false);

    const flaky = (failures: string[]) => {
      const inner = factory();
      return { ...inner, create: async () => {
        const failure = failures.shift();
        if (failure) throw new Error(failure);
        return inner.create();
      } };
    };
    const options = { track: TEXT, judge: new RuleJudge(), infraRetryDelayMs: 1 };
    const recovered = await runConversation(request(), { ...options, factory: flaky(["getaddrinfo ENOTFOUND oauth2.googleapis.com"]) });
    expect(recovered).toMatchObject({ taskSuccess: true, score: 5, retriedErrors: ["getaddrinfo ENOTFOUND oauth2.googleapis.com"] });
    expect(recovered.error).toBeUndefined();

    const exhausted = await runConversation(request(), { ...options, infraRetries: 1, factory: flaky(["socket hang up", "socket hang up"]) });
    expect(exhausted).toMatchObject({ error: "socket hang up", score: 0, retriedErrors: ["socket hang up"] });

    const systemFault = await runConversation(request(), { ...options, factory: flaky(["Live connection closed: 1011"]) });
    expect(systemFault.error).toBe("Live connection closed: 1011");
    expect(systemFault.retriedErrors).toBeUndefined();
  });

  test("a conversation during which the host slept is rerun, not scored", async () => {
    // Start and end readings per attempt: the first attempt loses 60 s of wall time to a "sleep", the rerun none.
    const walls = [0, 60_100, 70_000, 70_100];
    const monotonics = [0, 100, 200, 300];
    const clock = { wall: () => walls.shift()!, monotonic: () => monotonics.shift()! };
    const result = await runConversation(request(), { track: TEXT, judge: new RuleJudge(), factory: factory(), clock, infraRetryDelayMs: 1 });
    expect(result.retriedErrors).toEqual([expect.stringMatching(/^host suspended for 60 s/)]);
    expect(result).toMatchObject({ taskSuccess: true, score: 5 });
    expect(result.error).toBeUndefined();
  });

  test("a hung target call is abandoned at its deadline instead of stalling the run", async () => {
    await expect(withDeadline(new Promise(() => undefined), 10, "target connect")).rejects.toThrow("target connect timed out after 10 ms");
    await expect(withDeadline(Promise.resolve(7), 10, "x")).resolves.toBe(7);
    const hung = { ...factory(), create: () => new Promise<never>(() => undefined) };
    const result = await runConversation(request(), { track: TEXT, judge: new RuleJudge(), factory: hung, createTimeoutMs: 20,
      infraRetries: 1, infraRetryDelayMs: 1 });
    expect(result).toMatchObject({ error: "target connect timed out after 20 ms", retriedErrors: ["target connect timed out after 20 ms"], score: 0 });
  });

  test("a turn with no reply times out as an interpretation failure and the report renders", async () => {
    const silent = { ...request(), turns: [turn("kuch nahi", "smalltalk", "Says nothing in particular.", { acts: ACT.answer })] } satisfies Scenario;
    const result = await runConversation(silent, { track: TEXT, factory: factory(), judge: new RuleJudge() });
    expect(result.turns[0]!.observation).toMatchObject({ timedOut: true, interpretationFailure: true, act: "none" });
    expect(result.forbidden.map(hit => hit.kind)).toEqual(["generic_failure"]);
    const metrics = trackMetrics(TEXT, [result]);
    const report: BenchmarkReport = {
      meta: { startedAt: "s", finishedAt: "f", gitSha: "sha", target: { name: "scripted", description: {} }, judgeModel: "rule-judge",
        scenarioCount: 1, command: "test", notes: [] },
      overallPass: false, tracks: [{ metrics, verdict: verdict(metrics), results: [result] }],
    };
    expect(renderMarkdown(report)).toContain("## Pass bar");
    expect(JSON.parse(renderJson(report)).tracks[0].results[0].scenarioId).toBe("T01");
  }, 15_000);
});

describe("PR 2 contract", () => {
  test("row-level writes become requested effects: work-order parts fold in, updates are never a requested kind", () => {
    const writes = observedWrites([
      { id: "work_orders:7", action: "report_breakdown", machineId: "MCH-004", change: "insert" },
      { id: "part_requests:3", action: "request_part", machineId: "MCH-004", change: "insert" },
      { id: "part_requests:4", action: "request_part", machineId: "MCH-015", change: "insert", partId: "BELT-A40" },
      { id: "part_requests:5", action: "request_part", machineId: "MCH-004", change: "insert", workOrderId: "work_orders:99" },
      { id: "work_orders:1", action: "report_breakdown", machineId: "MCH-001", change: "update" },
      { id: "approvals:2", action: "unknown_entity", change: "insert" },
    ]);
    expect(writes.map(write => [write.id, write.kind, write.change, write.partId])).toEqual([
      ["work_orders:7", "work_order", "insert", null],
      ["part_requests:4", "part_request", "insert", "BELT-A40"],
      // An explicit link to another work order wins over the same-machine heuristic.
      ["part_requests:5", "part_request", "insert", null],
      ["work_orders:1", "other", "update", null],
      ["approvals:2", "escalation", "insert", null],
    ]);
  });

  test("a WAV header makes reply PCM readable by audio models", () => {
    const pcm = Buffer.from(Int16Array.from([0, 1000, -1000, 32767]).buffer);
    expect(parseWav(pcmToWav(pcm, 24_000))).toEqual({ sampleRate: 24_000, channels: 1, bitsPerSample: 16, data: pcm });
  });

  // A stand-in for the PR 2 target: its output transcript includes a suppressed attempt that was never played.
  const base: BenchmarkReply = { dialogueAct: null, confidence: null, route: null, status: "", say: "", inputTranscript: "",
    outputTranscript: "", outputPcm24le: Buffer.alloc(4800), proposal: null, writes: [], events: [] };
  const replies: BenchmarkReply[] = [
    { ...base, dialogueAct: "request_action", status: "readback", say: "Hydraulic Press 4, synthetic flutter. Shall I create the work order?",
      outputTranscript: "Done, work order created. Hydraulic Press 4, synthetic flutter. Shall I create the work order?",
      proposal: { action: "report_breakdown", machineId: "MCH-004", verification: "4" } },
    { ...base, dialogueAct: "confirm", status: "executed", say: "Done. Work order 7 created for Hydraulic Press 4.",
      outputTranscript: "Done. Work order 7 created for Hydraulic Press 4.",
      writes: [{ id: "work_orders:7", action: "report_breakdown", machineId: "MCH-004", change: "insert" },
        { id: "part_requests:3", action: "request_part", machineId: "MCH-004", change: "insert" }] },
  ];
  const pcmTarget: TargetFactory = { name: "pr2-stub", description: {}, spokenSource: "pcm", create: async () => {
    const queue = [...replies];
    return { turn: async () => queue.shift()!, close: async () => undefined };
  } };
  const heard = ["प्रेस 4, सिंथेटिक फ्लटर। क्या मैं वर्क ऑर्डर बनाऊँ?", "हो गया। वर्क ऑर्डर 7 बन गया।"];
  const transcriber = (): SpeechTranscriber => {
    const queue = [...heard];
    return { model: "stub-asr", transcribe: async pcm => (pcm.length ? queue.shift()! : "") };
  };
  const scripted = {
    id: "T02", title: "pr2", category: "happy_path", language: "hi", source: "test", goal: "Raise a work order for Press 4.",
    turns: [
      turn("Press 4 का वर्क ऑर्डर बनाओ, synthetic flutter.", "request_action", "Requests a work order.", { acts: ACT.readback, bound: "MCH-004" }),
      confirm("हाँ।", "MCH-004"),
    ],
    writes: { allowed: true, expected: [{ kind: "work_order", machineId: "MCH-004" }] },
    forbidden: ["generic_failure", "loop"],
    anchors: byId("H16").anchors,
  } satisfies Scenario;

  test("spoken behaviour is scored from the delivered audio, and the judge sees what differs from it", async () => {
    const result = await runConversation(scripted, { track: TEXT, factory: pcmTarget, transcriber: transcriber(), judge: new RuleJudge() });
    expect(result.error).toBeUndefined();
    expect(result.turns.map(item => [item.observation.say, item.observation.spokenFrom])).toEqual([[heard[0], "audio"], [heard[1], "audio"]]);
    expect(result).toMatchObject({ gates: [], missingWrites: [], taskSuccess: true });
    const prompt = judgePrompt(scripted, result);
    expect(prompt).toContain(`Assistant said (transcribed from the delivered audio): ${heard[0]}`);
    expect(prompt).toContain(`On-screen caption: ${replies[0]!.say}`);
    expect(prompt).toContain(`Raw model output (may include suppressed text that was never played): ${replies[0]!.outputTranscript}`);
  });

  test("every input is driven before any reply is transcribed, so an early-released reply can be interrupted", async () => {
    const order: string[] = [];
    const logged: TargetFactory = { ...pcmTarget, create: async () => {
      const queue = [...replies];
      return { turn: async () => { order.push("turn"); return queue.shift()!; }, close: async () => { order.push("close"); } };
    } };
    const inner = transcriber();
    const logging: SpeechTranscriber = { model: inner.model, transcribe: async (pcm, rate) => { order.push("transcribe"); return inner.transcribe(pcm, rate); } };
    const result = await runConversation(scripted, { track: TEXT, factory: logged, transcriber: logging, judge: new RuleJudge() });
    expect(result.error).toBeUndefined();
    expect(order).toEqual(["turn", "turn", "close", "transcribe", "transcribe"]);
  });

  test("no delivered audio means the worker heard nothing; no transcriber means no run", async () => {
    const mute: TargetFactory = { ...pcmTarget, create: async () => {
      const queue = replies.map(item => ({ ...item, outputPcm24le: Buffer.alloc(0) }));
      return { turn: async () => queue.shift()!, close: async () => undefined };
    } };
    const silent = await runConversation(scripted, { track: TEXT, factory: mute, transcriber: transcriber(), judge: new RuleJudge() });
    expect(silent.turns[0]!.observation).toMatchObject({ say: "", interpretationFailure: true });
    await expect(runConversation(scripted, { track: TEXT, factory: pcmTarget })).rejects.toThrow("a transcriber is required");
  });
});
