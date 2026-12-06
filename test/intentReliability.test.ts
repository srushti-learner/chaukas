/**
 * Intent reliability: Chaukas acts on what a turn means, not on which words it happens to contain.
 * The Live model is replaced by a fake that supplies the dialogue act, so these tests pin down how the
 * deterministic layer responds once a turn has been classified.
 */
import type { LiveServerMessage } from "@google/genai";
import { describe, expect, it } from "vitest";
import { classifyReply, confirmationCore } from "../src/confirm.js";
import { count } from "../src/db.js";
import { routeDialogue, type DialoguePlan } from "../src/dialogueAct.js";
import { emergencyReply, recoveryReply, recoveryStep } from "../src/intentRecovery.js";
import { Knowledge } from "../src/knowledge.js";
import { LiveBridge, type LiveLike } from "../src/liveBridge.js";
import { Chaukas } from "../src/pipeline.js";
import { DemoKnowledgeProvider, demoEngineer, demoReader } from "../scripts/ragFixtures.js";
import { setup } from "./helpers.js";

type ToolResponse = { id?: string; name?: string; response: Record<string, unknown> };

class FakeLive implements LiveLike {
  toolResponses: ToolResponse[] = [];
  sendClientContent() {}
  sendToolResponse(payload: { functionResponses: ToolResponse[] }) { this.toolResponses.push(...payload.functionResponses); }
  sendRealtimeInput() {}
  close() {}
}

const call = (id: string, args: Record<string, unknown>) =>
  ({ toolCall: { functionCalls: [{ id, name: "dialogue_turn", args }] } }) as unknown as LiveServerMessage;

/**
 * A bridge on the seeded registry with typed turns, no second listen and an identity translator. With a knowledge
 * store the plant-document lookup runs for real instead of reporting that retrieval is not set up.
 */
function conversation(env = setup(), knowledge?: Knowledge) {
  const { c: base, s } = env.make(null);
  const c = knowledge ? new Chaukas(base.cfg, env.conn, env.index, base.sl, base.stats, knowledge) : base;
  c.cfg.secondListenEnabled = false;
  s.utterance = null;
  const bridge = new LiveBridge(c.cfg, c, s, () => {}, null, async (text: string) => text);
  const live = new FakeLive();
  bridge.live = live;
  bridge.liveConfig();
  let turns = 0;
  const turn = async (text: string, act: string, extra: Record<string, unknown> = {}, language = "en") => {
    bridge.sendText(text);
    await bridge.onMessage(call(`t${++turns}`, { act, confidence: 0.9, reply_language: language, purpose: "information",
      observations: {}, slots: {}, ...extra }));
    await Promise.all([...bridge.calls.values()].map(pending => pending.done));
    return live.toolResponses.at(-1)!.response as { status: string; say: string };
  };
  /** The model's automatic retry after `repair_required`: a new plan for the SAME worker turn, with no new input. */
  const repair = async (act: string, extra: Record<string, unknown> = {}, language = "en") => {
    await bridge.onMessage(call(`t${++turns}`, { act, confidence: 0.8, reply_language: language, purpose: "information",
      observations: {}, slots: {}, ...extra }));
    await Promise.all([...bridge.calls.values()].map(pending => pending.done));
    return live.toolResponses.at(-1)!.response as { status: string; say: string };
  };
  const audit = async (kind: string) => {
    await c.flushAudit();
    return env.conn.prepare("SELECT payload FROM audit WHERE kind=? ORDER BY id").all(kind)
      .map(row => JSON.parse(String((row as { payload: unknown }).payload)) as Record<string, unknown>);
  };
  const close = () => { bridge.close(); env.conn.close(); };
  return { session: s, conn: env.conn, turn, repair, audit, close };
}

const workOrder = (machine: string, issue = "air leak") =>
  ["request_action", { tool: "report_breakdown", slots: { machine, issue } }] as const;

describe("confirmationCore", () => {
  it("drops request framing but keeps names, numbers and negation", () => {
    expect(confirmationCore("Yes, confirm the work order for Compressor 12")).toBe("Yes confirm Compressor 12");
    expect(confirmationCore("हाँ, प्रेस 4 के लिए कन्फर्म करो")).toBe("हाँ प्रेस 4 confirm");
    expect(confirmationCore("Haan, Lathe 13 ke liye confirm")).toBe("Haan Lathe 13 confirm");
    expect(confirmationCore("no, not for Press 4")).toBe("no not Press 4");
  });

  it("keeps words that can be spoken numbers", () => {
    expect(confirmationCore("Press do confirm")).toBe("Press do confirm");
    expect(confirmationCore("प्रेस दो के लिए कन्फर्म करो")).toBe("प्रेस दो confirm");
    expect(classifyReply(confirmationCore("नहीं, कन्फर्म मत करो"))).not.toBe("confirm");
  });

  it("drops दो/do only as the light verb of a compound (\"भेज दो\" = send it), never as a spoken two", () => {
    expect(confirmationCore("हाँ, सही है, भेज दो")).toBe("हाँ सही है");
    expect(confirmationCore("confirm कर दो")).toBe("confirm");
    expect(confirmationCore("haan bhej do")).toBe("haan");
  });
});

describe("confirming a readback by meaning", () => {
  const cases = [
    ["Compressor 12", "Yes, confirm the work order for Compressor 12", "en"],
    ["Press 4", "हाँ, प्रेस 4 के लिए कन्फर्म करो", "hi"],
    ["Lathe 13", "Haan, Lathe 13 ke liye confirm", "hi"],
  ] as const;
  for (const [machine, reply, language] of cases) {
    it(`a framed confirmation "${reply}" submits exactly once`, async () => {
      const chat = conversation();
      try {
        expect((await chat.turn(`Create a work order for ${machine}, air leak`, ...workOrder(machine))).status).toBe("readback");
        chat.session.readbackPlayed = true;
        expect((await chat.turn(reply, "confirm", {}, language)).status).toBe("executed");
        expect(count(chat.conn, "work_orders")).toBe(1);
        expect(chat.session.pending).toBeNull();
      } finally { chat.close(); }
    });
  }

  it("a framed confirmation naming another machine neither writes nor silently drops the request", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Compressor 12, air leak", ...workOrder("Compressor 12"));
      chat.session.readbackPlayed = true;
      const out = await chat.turn("Yes, confirm the work order for Press 4", "confirm");
      expect(out).toMatchObject({ status: "unclear" });
      expect(out.say).toMatch(/does not match this request for Air Compressor 12\. No request was submitted/);
      expect(count(chat.conn, "work_orders")).toBe(0);
      expect(count(chat.conn, "approvals")).toBe(0);
      expect(chat.session.pending).not.toBeNull();
      expect((await chat.turn("Compressor 12", "confirm")).status).toBe("executed");
      expect(count(chat.conn, "work_orders")).toBe(1);
    } finally { chat.close(); }
  });

  it("\"हाँ, सही है, भेज दो\" is a confirmation without the machine, not a different machine", async () => {
    const chat = conversation();
    try {
      await chat.turn("प्रेस 4 का वर्क ऑर्डर बनाओ, तेल लीक", ...workOrder("Press 4", "तेल लीक"), "hi");
      expect(chat.session.pending).not.toBeNull();
      chat.session.readbackPlayed = true;
      const out = await chat.turn("हाँ, सही है, भेज दो", "confirm", {}, "hi");
      expect(out.status).not.toBe("executed");
      expect(out.say).not.toMatch(/does not match|match नहीं/);
      expect(chat.session.pending).not.toBeNull();
      expect(count(chat.conn, "work_orders")).toBe(0);
      chat.session.readbackPlayed = true;
      expect((await chat.turn("प्रेस 4", "confirm", {}, "hi")).status).toBe("executed");
      expect(count(chat.conn, "work_orders")).toBe(1);
    } finally { chat.close(); }
  });

  it("a confirmation with the wrong number of the same machine type does not write", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Press 4, oil leak", ...workOrder("Press 4", "oil leak"));
      chat.session.readbackPlayed = true;
      expect((await chat.turn("Yes, confirm for Press 14", "confirm")).status).not.toBe("executed");
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("records what the model understood for every classified turn", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Compressor 12, air leak", ...workOrder("Compressor 12"));
      const [record] = await chat.audit("dialogue_act");
      expect(record).toMatchObject({ act: "request_action", confidence: 0.9, route: "report_breakdown", tool: "report_breakdown" });
    } finally { chat.close(); }
  });
});

describe("fault discussion", () => {
  it("treats a form of address as framing, so \"सर 12\" offers Air Compressor 12 without selecting it", async () => {
    const chat = conversation();
    try {
      await chat.turn("कंप्रेसर से आवाज़ आ रही है", "discuss_fault", { observations: { description: "आवाज़ आ रही है" } }, "hi");
      const out = await chat.turn("सर 12 है क्या?", "provide_entity", { slots: { machine: "सर 12" } }, "hi");
      expect(out.status).toBe("clarify");
      expect(out.say).toMatch(/क्या Air Compressor twelve की बात/u);
      expect(chat.session.symptom?.machine).toBeUndefined();
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("acknowledges a newly named machine and does not ask the onset question a third time", async () => {
    const chat = conversation();
    try {
      const first = await chat.turn("मशीन से आवाज़ आ रही है", "discuss_fault", { observations: { description: "आवाज़ आ रही है" } }, "hi");
      expect(first.say).toMatch(/कब/u);
      const second = await chat.turn("कंप्रेसर 12 है", "provide_entity", { slots: { machine: "कंप्रेसर 12" } }, "hi");
      expect(second.say).toContain("Air Compressor");
      expect(second.say).toMatch(/कब/u);
      const third = await chat.turn("हाँ, वही", "confirm", {}, "hi");
      expect(third.say).not.toMatch(/कब से|पहली बार कब/u);
      expect(await chat.audit("fault_question_skipped")).toEqual([{ field: "onset", asks: 2 }]);
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });
});

describe("recovery ladder", () => {
  it("climbs rephrase, choices, handoff and stays on handoff", () => {
    expect([1, 2, 3, 4, 9].map(recoveryStep)).toEqual(["rephrase", "choices", "handoff", "handoff", "handoff"]);
  });

  it("keeps the status-check wording when a submission may be in flight, and translates other languages", () => {
    expect(recoveryReply("en", 1, false).say).not.toMatch(/No request was submitted/);
    expect(recoveryReply("ta", 2, true)).toMatchObject({ step: "choices", localized: false });
    expect(recoveryReply("hi", 3, true)).toMatchObject({ step: "handoff", localized: true });
  });

  it("escalates on consecutive unclear turns, never repeats one sentence, and resets after an understood turn", async () => {
    const chat = conversation();
    try {
      const replies = [];
      for (let i = 0; i < 3; i++) replies.push((await chat.turn("umm the thing", "unclear")).say);
      expect(new Set(replies).size).toBe(3);
      expect(replies[0]).toMatch(/machine and what is wrong/);
      expect(replies[1]).toMatch(/report a fault/);
      expect(replies[2]).toMatch(/supervisor/);
      for (const say of replies) expect(say).toMatch(/No request was submitted/);
      expect((await chat.audit("intent_recovery")).map(row => row.step)).toEqual(["rephrase", "choices", "handoff"]);

      expect((await chat.turn("Hello", "smalltalk", { slots: { topic: "greeting" } })).status).toBe("conversation");
      expect((await chat.turn("umm", "unclear")).say).toMatch(/machine and what is wrong/);
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("re-asks the missing field instead of a generic failure while a request waits for details", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order, air leak", ...workOrder(""));
      const out = await chat.turn("umm", "unclear");
      expect(out.say).toMatch(/still need the machine/);
      expect(chat.session.clarification?.field).toBe("machine");
    } finally { chat.close(); }
  });
});

describe("machine clarification", () => {
  it("repeated don't-know advances: nearest alternatives, then the list, then a graceful close; never the same question", async () => {
    const chat = conversation();
    try {
      expect((await chat.turn("मोटर पांच से बहुत आवाजें आ रही है, वर्क ऑर्डर बनाओ", ...workOrder("मोटर पांच", "noise"))).status).toBe("clarify");
      const first = await chat.turn("नहीं पता", "dont_know", {}, "hi");
      expect(first.status).toBe("clarify");
      expect(first.say).toMatch(/ग्राइंडर|Grinder/);
      expect(chat.session.clarification?.field).toBe("machine");
      const second = await chat.turn("नहीं पता", "dont_know", {}, "hi");
      expect(second.say).not.toBe(first.say);
      expect(second.say).toMatch(/Boiler one, Air Compressor two/);
      const third = await chat.turn("नहीं पता", "dont_know", {}, "hi");
      expect(third.status).toBe("cancelled");
      expect(new Set([first.say, second.say, third.say]).size).toBe(3);
      expect(chat.session.clarification).toBeNull();
      expect(count(chat.conn, "work_orders")).toBe(0);
      expect(await chat.audit("clarification_unknown_machine")).toHaveLength(3);
    } finally { chat.close(); }
  });

  for (const [said, language] of [
    ["Press 14... no no, Press 4, the Line 1 one", "en"],
    ["प्रेस चौदह… नहीं नहीं, प्रेस चार, लाइन एक वाली", "hi"],
  ] as const) {
    it(`a self-correction "${said}" fills the corrected machine, read back for confirmation`, async () => {
      const chat = conversation();
      try {
        await chat.turn("Create a work order, oil leak", ...workOrder("", "oil leak"));
        const out = await chat.turn(said, "provide_entity", {}, language);
        expect(out.status).toBe("readback");
        expect(chat.session.pending?.action.machineId).toBe("MCH-004");
        expect(count(chat.conn, "work_orders")).toBe(0);
      } finally { chat.close(); }
    });
  }

  for (const [said, slot] of [
    ["प्रेस 14 नहीं-नहीं प्रेस चार लाइन एक वाली", undefined],
    ["प्रेस चार लाइन एक वाली", undefined],
    ["प्रेस 14 नहीं-नहीं प्रेस चार लाइन एक वाली", "प्रेस 14 नहीं-नहीं प्रेस चार लाइन एक वाली"],
  ] as const) {
    it(`finds the machine in an unpunctuated reply "${said}"${slot ? " even when the model copies it into the slot" : ""}`, async () => {
      const chat = conversation();
      try {
        await chat.turn("Create a work order, oil leak", ...workOrder("", "oil leak"));
        const out = await chat.turn(said, "provide_entity", slot ? { slots: { machine: slot } } : {}, "hi");
        expect(out.status).toBe("readback");
        expect(chat.session.pending?.action.machineId).toBe("MCH-004");
      } finally { chat.close(); }
    });
  }

  it("a bare हाँ to the machine question accepts its offer to read the registered machines, keeping the request", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order, oil leak", ...workOrder("", "oil leak"));
      const out = await chat.turn("हाँ।", "confirm", {}, "hi");
      expect(out.say).toMatch(/Hydraulic Press four/);
      expect(chat.session.clarification).toMatchObject({ field: "machine", args: { issue: "oil leak" } });
      expect(chat.session.pending).toBeNull();
    } finally { chat.close(); }
  });

  it("a bare हाँ with no candidate on offer re-asks the field instead of becoming the fault or the machine", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Press 4", ...workOrder("Press 4", ""));
      expect(chat.session.clarification?.field).toBe("issue");
      const out = await chat.turn("हाँ।", "confirm", {}, "hi");
      expect(out.status).toBe("clarify");
      expect(chat.session.clarification?.field).toBe("issue");
      expect(chat.session.pending).toBeNull();
      expect(await chat.audit("clarification_affirmation_only")).toHaveLength(1);
    } finally { chat.close(); }
  });

  it("leaves a reply naming two different machines whole, so it asks instead of guessing", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order, oil leak", ...workOrder("", "oil leak"));
      const out = await chat.turn("Press 4, Press 14", "provide_entity");
      expect(out.status).not.toBe("readback");
      expect(chat.session.pending).toBeNull();
    } finally { chat.close(); }
  });

  // Live trace: the worker repeated the fault, the plan failed validation, and the automatic repair re-read the same
  // statement as a question, reading out the whole registry the worker never asked for.
  it("an automatic repair cannot turn the worker's statement into an unrequested machine list", async () => {
    const chat = conversation();
    const said = "Line 2 pe ek press se zor se khatkhat ki aawaz aa rahi hai aur niche oil tapak raha hai.";
    try {
      expect((await chat.turn(said, ...workOrder("", "khatkhat ki aawaz"), "hi")).status).toBe("clarify");
      expect((await chat.turn(said, "provide_entity", { slots: { machine: "Line 2 press" } }, "hi")).status).toBe("repair_required");
      const out = await chat.repair("ask_info", { tool: "browse_machines", slots: { action: "list" } }, "hi");
      expect(out.say).not.toMatch(/Boiler one|Forklift two/);
      expect(out.say).toMatch(/machine/i);
      expect(chat.session.clarification).toMatchObject({ field: "machine" });
      expect(chat.session.machineBrowse).toBeUndefined();
      expect(await chat.audit("voice_plan_repair_drift")).toEqual([{ from: "provide_entity", to: "ask_info", route: "browse_machines" }]);
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("a repair that keeps the worker's act corrects the machine span: \"ek press\" offers the registered presses", async () => {
    const chat = conversation();
    const said = "Line 2 pe ek press se zor se khatkhat ki aawaz aa rahi hai aur niche oil tapak raha hai.";
    try {
      await chat.turn(said, ...workOrder("", "khatkhat ki aawaz"), "hi");
      expect((await chat.turn(said, "provide_entity", { slots: { machine: "Line 2 press" } }, "hi")).status).toBe("repair_required");
      const out = await chat.repair("provide_entity", { slots: { machine: "press" } }, "hi");
      expect(out.status).toBe("clarify");
      expect(out.say).toMatch(/Hydraulic Press four/);
      expect(out.say).toMatch(/Hydraulic Press fourteen/);
      expect(out.say).not.toMatch(/नहीं मिली|not found/);
      expect(chat.session.pending).toBeNull();
      expect((await chat.turn("प्रेस चौदह", "provide_entity", { slots: { machine: "प्रेस चौदह" } }, "hi")).status).toBe("readback");
      expect(chat.session.pending?.action.machineId).toBe("MCH-014");
      expect(await chat.audit("voice_plan_repair_drift")).toEqual([]);
    } finally { chat.close(); }
  });

  it("a machine list read to a Hindi speaker is framed in Hindi, not a bare run of English names", async () => {
    const chat = conversation();
    try {
      const out = await chat.turn("मशीनों की लिस्ट सुनाओ", "ask_info", { tool: "browse_machines", slots: { action: "list" } }, "hi");
      expect(out.say).toMatch(/^दर्ज मशीनें: Boiler one, Air Compressor two/);
    } finally { chat.close(); }
  });
});

describe("machine identity during a fault discussion", () => {
  const fault = ["discuss_fault", { slots: { action: "observe", symptom_type: "sound" } }] as const;

  // Recorded live failure (d65b4d9): the act was right both times, but the model wrote "Line 2 press" for
  // "Line 2 pe ek press se ...". Rejecting the whole turn for that slot answered a clear fault with "I didn't understand".
  const said = "Line 2 pe ek press se zor ki khatkhat aawaz aa rahi hai aur niche oil bhi tapak raha is.";
  const invented = ["discuss_fault", { slots: { action: "observe", symptom_type: "sound", machine: "Line 2 press" } }] as const;

  it("a machine name the worker did not say word for word is grounded to the words they did say", async () => {
    const chat = conversation();
    try {
      const out = await chat.turn(said, ...invented, "hi");
      expect(out.status).not.toMatch(/repair_required|error|failed/);
      expect(out.say).not.toMatch(/समझ नहीं पाई|did not understand|Boiler one/i);
      expect(chat.session.symptom?.machine).toBeUndefined();
      expect(chat.session.symptom?.machineChoices).toEqual(["Drill Press 9", "Drill Press 19", "Hydraulic Press 4", "Hydraulic Press 14"]);
      expect(out.say).toMatch(/Hydraulic Press four.*Hydraulic Press fourteen — किसमें आवाज आ रही है\?/);
      expect(out.say).not.toMatch(/नहीं मिला/);
      expect(await chat.audit("voice_slot_grounded")).toEqual([{ field: "machine", grounded: "press" }]);
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  // Recorded live failure (354b1b4): the same sentence classified as a breakdown report. The model's machine
  // ("Line 2 ki press") was not the worker's words, so it was blanked and the worker heard "which machine?"; repeating
  // the sentence was then routed to browse_machines and the whole registry was read out.
  it("a reported breakdown keeps the equipment the worker named, and repeating it does not read the whole registry", async () => {
    const chat = conversation();
    try {
      const first = await chat.turn(said, "request_action",
        { tool: "report_breakdown", slots: { machine: "Line 2 ki press", issue: "press se tez khatkhat aur oil leak" } }, "hi");
      expect(first.status).toBe("clarify");
      expect(first.say).toMatch(/Hydraulic Press four/);
      expect(first.say).not.toMatch(/Boiler/);
      const own = "zor ki khatkhat aawaz aa rahi hai aur niche oil bhi tapak raha is";
      expect(chat.session.clarification).toMatchObject({ field: "machine", args: { machine: "press", issue: own } });
      expect(await chat.audit("voice_slot_grounded")).toEqual([{ field: "machine", grounded: "press" }, { field: "issue", grounded: own }]);

      const again = await chat.turn(said.replace(" is.", " hai."), "ask_info", { tool: "browse_machines", slots: { action: "list" } }, "hi");
      expect(again.status).toBe("clarify");
      expect(again.say).toMatch(/Hydraulic Press four/);
      expect(again.say).not.toMatch(/Boiler|दर्ज मशीनें/);
      expect(chat.session.clarification?.field).toBe("machine");
      expect(chat.session.pending).toBeNull();
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  // Recorded live failure (29418f1): "लाइन टू की प्रेस में खटखट … ऑयल भी लीक" was paraphrased by the model, the paraphrase
  // was dropped as not the worker's words, and after "हाइड्रोलिक प्रेस 14" Chaukas asked "मशीन में क्या दिक्कत?" again.
  it("the fault the worker already described is kept in their own words while the machine is asked", async () => {
    const chat = conversation();
    try {
      const first = await chat.turn("लाइन टू की प्रेस में खटखट आवाज आ रही है। और ऑयल भी लीक हो रहा है।", "request_action",
        { tool: "report_breakdown", slots: { machine: "Line 2 press", issue: "knocking noise and oil leak" } }, "hi");
      expect(first.status).toBe("clarify");
      expect(chat.session.clarification).toMatchObject({ field: "machine",
        args: { machine: "प्रेस", issue: "खटखट आवाज आ रही है। और ऑयल भी लीक हो रहा है" } });
      const second = await chat.turn("हाइड्रोलिक प्रेस 14", "provide_entity", { slots: { machine: "हाइड्रोलिक प्रेस 14" } }, "hi");
      expect(second.status).toBe("readback");
      expect(chat.session.pending?.action).toMatchObject({ machineId: "MCH-014", issue: "खटखट आवाज आ रही है। और ऑयल भी लीक हो रहा है" });
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("a bare machine answer or a vague remark never becomes the fault", async () => {
    const chat = conversation();
    try {
      await chat.turn("हाइड्रोलिक प्रेस 14", "request_action",
        { tool: "report_breakdown", slots: { machine: "Hydraulic Press 14", issue: "oil leak" } }, "hi");
      expect(chat.session.clarification).toMatchObject({ field: "issue" });
      await chat.turn("यह समस्या है", "request_action",
        { tool: "report_breakdown", slots: { machine: "Hydraulic Press 14", issue: "oil leak" } }, "hi");
      expect(chat.session.pending).toBeNull();
      expect(chat.session.clarification).toMatchObject({ field: "issue" });
    } finally { chat.close(); }
  });

  // Recorded live failure (29418f1): machine asked, then fault asked, then the fault re-asked once. Every step counted
  // as a failed attempt, so the third blocked the request and dropped its machine: "मशीन का पूरा दर्ज नाम बताइए" looped.
  it("answering one missing field and moving to the next is progress, not a failed attempt", async () => {
    const env = setup();
    const { c, s } = env.make(null, { cmmsProvider: "maintainx" });
    c.cfg.secondListenEnabled = false;
    try {
      expect(await c.propose(s, "report_breakdown", { machine: "", issue: "" })).toMatchObject({ status: "clarify" });
      expect(await c.propose(s, "report_breakdown", { machine: "Hydraulic Press 14", issue: "" })).toMatchObject({ status: "clarify", field: "issue" });
      expect(await c.propose(s, "report_breakdown", { machine: "", issue: "14" })).toMatchObject({ status: "clarify", field: "issue" });
      const out = await c.propose(s, "report_breakdown", { machine: "", issue: "खटखट की आवाज और ऑयल टपक रहा है" });
      expect(out.status).toBe("readback");
      expect(s.pending?.action).toMatchObject({ machineId: "MCH-014", issue: "खटखट की आवाज और ऑयल टपक रहा है" });
    } finally { env.conn.close(); }
  });

  it("a request that keeps failing the same question still stops", async () => {
    const env = setup();
    const { c, s } = env.make(null, { cmmsProvider: "maintainx" });
    c.cfg.secondListenEnabled = false;
    try {
      await c.propose(s, "report_breakdown", { machine: "Hydraulic Press 14", issue: "" });
      await c.propose(s, "report_breakdown", { machine: "", issue: "14" });
      expect(await c.propose(s, "report_breakdown", { machine: "", issue: "14" })).toMatchObject({ status: "blocked" });
    } finally { env.conn.close(); }
  });

  // Recorded live failure (2f63bbd): "Line press 2 mein khatkhat…" was offered only "Air Compressor two" — the letters
  // "press" sit inside "compressor" and the 2 agreed — instead of the registered presses.
  it("an equipment type the worker names is never traded for another type that contains its letters", async () => {
    const env = setup();
    const { c, s } = env.make(null, { cmmsProvider: "maintainx" });
    c.cfg.secondListenEnabled = false;
    try {
      const out = await c.propose(s, "report_breakdown", { machine: "Line press 2", issue: "khatkhat ki awaaz aa rahi hai" });
      expect(out).toMatchObject({ status: "clarify", field: "machine" });
      expect(out.say).not.toContain("Compressor");
      for (const press of ["Hydraulic Press 4", "Hydraulic Press 14", "Drill Press 9", "Drill Press 19"]) expect(out.say).toContain(press);
      s.clarification = null;
      expect(await c.propose(s, "report_breakdown", { machine: "compressor 2", issue: "oil leak" })).toMatchObject({ status: "readback" });
      expect(s.pending?.action.machineId).toBe("MCH-002");
    } finally { env.conn.close(); }
  });

  it("asking for the machine list while a machine question waits still reads the list", async () => {
    const chat = conversation();
    try {
      await chat.turn(said, "request_action",
        { tool: "report_breakdown", slots: { machine: "Line 2 ki press", issue: "oil leak" } }, "hi");
      const out = await chat.turn("मशीनों की लिस्ट सुनाओ", "ask_info", { tool: "browse_machines", slots: { action: "list" } }, "hi");
      expect(out.say).toMatch(/Boiler one/);
      expect(chat.session.clarification?.field).toBe("machine");
    } finally { chat.close(); }
  });

  // Workers rarely say the exact CMMS name, and ASR misspells it. The nearest registered machine to the worker's own
  // phrase is offered as a question (or, for a type word, its registered members); it is never selected or rejected.
  it.each([
    ["compresar 12 se awaaz aa rahi hai", "Air Compressor 12", "compresar 12", "Air Compressor 12"],
    ["kompressor 12 me khatkhat hai", "Air Compressor 12", "kompressor 12", "Air Compressor 12"],
    ["lath teen me vibration hai", "Lathe 3", "lath teen", "Lathe 3"],
    ["conveyer b ruk ruk ke chal raha hai", "Conveyor B", "conveyer b", "Conveyor B"],
  ])("a loosely spoken name (%s) is offered as the nearest registered machine", async (spoken, model, phrase, nearest) => {
    const chat = conversation();
    try {
      const out = await chat.turn(spoken, "discuss_fault", { slots: { action: "observe", symptom_type: "sound", machine: model } }, "hi");
      expect(out.status).toBe("clarify");
      expect(chat.session.symptom?.machine).toBeUndefined();
      expect(chat.session.symptom?.machineCandidate).toBe(nearest);
      expect(out.say).toMatch(/^क्या .+ की बात कर रहे हैं\?$/);
      expect(out.say).not.toMatch(/नहीं मिला|समझ नहीं पाई/);
      expect(await chat.audit("voice_slot_grounded")).toEqual([{ field: "machine", grounded: phrase }]);
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("a registered type word the worker said offers that type's machines", async () => {
    const chat = conversation();
    try {
      const out = await chat.turn("drill wali machine me awaaz hai", "discuss_fault",
        { slots: { action: "observe", symptom_type: "sound", machine: "Drill Press 9" } }, "hi");
      expect(chat.session.symptom?.machine).toBeUndefined();
      expect(chat.session.symptom?.machineChoices).toEqual(["Drill Press 9", "Drill Press 19"]);
      expect(out.say).toMatch(/Drill Press nine या Drill Press nineteen/);
    } finally { chat.close(); }
  });

  it("an invented machine name with nothing the worker said behind it is dropped on the retry, not answered with a failure", async () => {
    const chat = conversation();
    const plain = "zor ki khatkhat aawaz aa rahi hai aur niche oil tapak raha hai";
    const made = ["discuss_fault", { slots: { action: "observe", symptom_type: "sound", machine: "Hydraulic Press 14" } }] as const;
    try {
      expect((await chat.turn(plain, ...made, "hi")).status).toBe("repair_required");
      const out = await chat.repair(...made, "hi");
      expect(out.say).not.toMatch(/समझ नहीं पाई|did not understand/i);
      expect(chat.session.symptom?.machine).toBeUndefined();
      expect(chat.session.symptom?.machineChoices).toBeUndefined();
      expect(await chat.audit("voice_slot_grounded")).toEqual([{ field: "machine", grounded: null }]);
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  for (const spoken of ["प्रेस चार लाइन एक", "प्रेस 14 नहीं-नहीं प्रेस चार लाइन एक"]) {
    it(`narrows "${spoken}" to the one registered machine it names`, async () => {
      const chat = conversation();
      try {
        await chat.turn("एक प्रेस से तेज खटखट की आवाज आ रही है और नीचे तेल टपक रहा है।", ...fault, "hi");
        await chat.turn(`${spoken} वाली।`, "provide_entity", { slots: { machine: spoken } }, "hi");
        expect(chat.session.symptom?.machine).toBe("Hydraulic Press 4");
        expect(count(chat.conn, "work_orders")).toBe(0);
      } finally { chat.close(); }
    });
  }

  it("a self-correction whose echo spells the numbers out still narrows to the machine (recorded live failure)", async () => {
    const chat = conversation();
    try {
      await chat.turn("एक प्रेस से तेज खटखट की आवाज आ रही है और नीचे तेल टपक रहा है।", ...fault, "hi");
      const reply = await chat.turn("प्रेस 14 नहीं, नहीं, प्रेस 4 लाइन 1 वाली।", "correction",
        { request_quote: "प्रेस चौदह नहीं नहीं प्रेस चार लाइन एक वाली", slots: { machine: "प्रेस 4 लाइन 1" } }, "hi");
      expect(reply.status).not.toBe("error");
      expect(chat.session.symptom?.machine).toBe("Hydraulic Press 4");
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("\"what were we talking about?\" recaps the open fault instead of introducing Chaukas", async () => {
    const chat = conversation();
    try {
      await chat.turn("एक प्रेस से तेज खटखट की आवाज आ रही है और नीचे तेल टपक रहा है।", ...fault, "hi");
      const question = "हम किस विषय में बात कर रहे थे?";
      const reply = await chat.turn(question, "ask_info", { tool: "converse", slots: { topic: "recap", text: question } }, "hi");
      expect(reply.say).toContain("खटखट");
      expect(reply.say).not.toContain("मैं चौकस हूँ");
      expect(chat.session.symptom?.description).toBeTruthy();
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  for (const act of ["ask_info", "smalltalk"]) {
    it(`a fault the model labelled ${act} with a write operation continues the discussion, writing nothing`, async () => {
      const chat = conversation();
      try {
        const said = "प्रेस वाली लाइन पर बहुत गड़बड़ है। एक प्रेस से तेज खटखट की आवाज आ रही है और नीचे तेल टपक रहा है।";
        const out = await chat.turn(said, act, { tool: "report_breakdown", slots: { machine: "", issue: "तेज खटखट" },
          observations: { description: "तेज खटखट की आवाज आ रही है और नीचे तेल टपक रहा है" } }, "hi");
        expect(out.status).not.toBe("error");
        expect(chat.session.symptom?.description).toMatch(/तेज खटखट/);
        expect(chat.session.pending).toBeNull();
        expect(count(chat.conn, "work_orders")).toBe(0);
        expect((await chat.audit("dialogue_act")).at(-1)).toMatchObject({ act: "discuss_fault", route: "discuss_fault", reread_from: act });
      } finally { chat.close(); }
    });
  }

  it("the model's purpose label on a machine answer does not turn the symptom lookup into a repair refusal", async () => {
    const env = setup();
    const knowledge = new Knowledge(env.conn, env.index, new DemoKnowledgeProvider());
    await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
    const chat = conversation(env, knowledge);
    chat.session.identity = demoReader;
    try {
      await chat.turn("एक प्रेस से तेज खटखट की आवाज आ रही है और नीचे तेल टपक रहा है।", ...fault, "hi");
      await chat.turn("प्रेस चार लाइन एक वाली।", "provide_entity", { slots: { machine: "प्रेस चार लाइन एक" } }, "hi");
      const out = await chat.turn("प्रेस 14 नहीं-नहीं प्रेस चार लाइन एक वाली।", "provide_entity",
        { purpose: "physical_work", reference: "fault", slots: { machine: "प्रेस चार लाइन एक" } }, "hi");
      expect(chat.session.symptom?.machine).toBe("Hydraulic Press 4");
      // No approved document applies here, so the discussion moves on to its next question instead of refusing.
      expect(out.say).not.toMatch(/repair या safety/);
      expect(out.say).toMatch(/लगातार था या रुक-रुककर/);
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("keeps a sound the worker plainly described even when the model extracted no observation", async () => {
    const chat = conversation();
    try {
      const out = await chat.turn("एक प्रेस से तेज खटखट की आवाज आ रही है और नीचे तेल टपक रहा है।", ...fault, "hi");
      expect(chat.session.symptom?.description).toMatch(/तेज खटखट/);
      expect(chat.session.symptom?.phase).not.toBe("sound");
      expect(out.say).not.toMatch(/आवाज़ कैसी थी/);
    } finally { chat.close(); }
  });

  it("a bare हाँ after the offer to read the registered machines reads them and keeps the fault", async () => {
    const chat = conversation();
    try {
      await chat.turn("मशीन से तेज खटखट की आवाज आ रही है", ...fault, "hi");
      await chat.turn("कल से", "provide_entity", {}, "hi");
      expect((await chat.turn("लगातार", "provide_entity", {}, "hi")).say).toMatch(/लिस्ट सुना सकती हूँ/);
      expect(chat.session.symptom?.machineChoices).toBeUndefined();
      const out = await chat.turn("हाँ।", "ask_info", {}, "hi");
      expect(out.status).toBe("answer");
      expect(out.say).toMatch(/Hydraulic Press four/);
      expect(chat.session.symptom?.machineChoices).toBeUndefined();
      expect(chat.session.symptom?.machine).toBeUndefined();
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });
});

describe("a spoken machine correction", () => {
  const correction = "प्रेस 14 नहीं-नहीं प्रेस चार लाइन एक वाली।";
  // Real Live sent both: no slots at all, and the trailing span with its line qualifier as the machine.
  for (const [label, extra] of [
    ["without slots", {}],
    ["with the qualified span as its machine slot", { slots: { machine: "प्रेस चार लाइन एक वाली" } }],
  ] as const) {
    it(`${label}: naming the machine already read back keeps the request and replays the read-back`, async () => {
      const chat = conversation();
      try {
        await chat.turn("Hydraulic Press 4 तेल लीक, टिकट बना दो", ...workOrder("Hydraulic Press 4", "तेल लीक"), "hi");
        const before = chat.session.pending;
        expect(before?.action.machineId).toBe("MCH-004");
        const out = await chat.turn(correction, "correction", extra, "hi");
        expect(out.status).toBe("readback_again");
        expect(chat.session.pending).toBe(before);
        expect(count(chat.conn, "work_orders")).toBe(0);
      } finally { chat.close(); }
    });

    it(`${label}: naming a different registered machine re-proposes the same issue for it`, async () => {
      const chat = conversation();
      try {
        await chat.turn("Hydraulic Press 14 तेल लीक, टिकट बना दो", ...workOrder("Hydraulic Press 14", "तेल लीक"), "hi");
        expect(chat.session.pending?.action.machineId).toBe("MCH-014");
        const out = await chat.turn(correction, "correction", extra, "hi");
        expect(out.status).toBe("readback");
        expect(chat.session.pending?.action).toMatchObject({ machineId: "MCH-004", issue: "तेल लीक" });
        expect(count(chat.conn, "work_orders")).toBe(0);
      } finally { chat.close(); }
    });
  }
});

describe("a bare affirmation while a read-back waits", () => {
  for (const [said, act, language] of [
    ["हाँ।", "request_action", "hi"],
    ["yes, go ahead", "request_action", "en"],
    ["हाँ जी", "provide_entity", "hi"],
  ] as const) {
    it(`"${said}" classified ${act} answers the read-back instead of starting a new empty request`, async () => {
      const chat = conversation();
      try {
        await chat.turn("Create a work order for Compressor 12, air leak", ...workOrder("Compressor 12"));
        const before = chat.session.pending;
        expect(before).not.toBeNull();
        chat.session.readbackPlayed = true;
        const out = await chat.turn(said, act, act === "request_action" ? { tool: "report_breakdown", slots: { machine: "", issue: "" } } : {}, language);
        expect(out.status).not.toBe("clarify");
        expect(chat.session.clarification).toBeNull();
        expect(await chat.audit("pending_dropped")).toHaveLength(0);
        expect((await chat.audit("dialogue_act")).at(-1)).toMatchObject({ act: "confirm", settled_from: act });
        // The trust layer still decides: here the read-back challenge needs the machine before anything is written.
        expect(chat.session.pending?.action.machineId).toBe("MCH-012");
        expect(count(chat.conn, "work_orders")).toBe(0);
        chat.session.readbackPlayed = true;
        expect((await chat.turn("Compressor 12", "confirm")).status).toBe("executed");
      } finally { chat.close(); }
    });
  }

  it("a new request with its own details still replaces the waiting one", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Compressor 12, air leak", ...workOrder("Compressor 12"));
      chat.session.readbackPlayed = true;
      await chat.turn("Create a work order for Press 4, oil leak", ...workOrder("Press 4", "oil leak"));
      expect(chat.session.pending?.action.machineId).toBe("MCH-004");
      expect((await chat.audit("dialogue_act")).at(-1)).not.toHaveProperty("settled_from");
    } finally { chat.close(); }
  });

  it("a yes the model heard as information is still not consent", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Compressor 12, air leak", ...workOrder("Compressor 12"));
      chat.session.readbackPlayed = true;
      await chat.turn("yes", "ask_info", { tool: "user_reply", slots: { text: "yes" } });
      expect((await chat.audit("dialogue_act")).at(-1)).toMatchObject({ act: "ask_info" });
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });
});

describe("the conversation's working focus", () => {
  const unnamed = workOrder("", "oil leak");

  it("a new request without a machine offers the machine already being discussed, and हाँ proposes it", async () => {
    const chat = conversation();
    try {
      await chat.turn("Hydraulic Press 4 तेल लीक, टिकट बना दो", ...workOrder("Hydraulic Press 4", "तेल लीक"), "hi");
      const asked = await chat.turn("Create a work order, oil leak", ...unnamed);
      expect(asked.status).toBe("clarify");
      expect(asked.say).toMatch(/Hydraulic Press four/);
      expect(chat.session.pending).toBeNull();
      const out = await chat.turn("हाँ।", "confirm", {}, "hi");
      expect(out.status).toBe("readback");
      expect(chat.session.pending?.action).toMatchObject({ machineId: "MCH-004", issue: "oil leak" });
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });

  it("नहीं to the offered machine forgets it and asks for the machine", async () => {
    const chat = conversation();
    try {
      await chat.turn("Hydraulic Press 4 तेल लीक, टिकट बना दो", ...workOrder("Hydraulic Press 4", "तेल लीक"), "hi");
      await chat.turn("Create a work order, oil leak", ...unnamed);
      const out = await chat.turn("नहीं।", "deny", {}, "hi");
      expect(out.say).not.toMatch(/Hydraulic Press four/);
      expect(chat.session.focus).toBeUndefined();
      expect(chat.session.clarification).toMatchObject({ field: "machine", args: { issue: "oil leak" } });
      expect(chat.session.clarification?.candidate).toBeUndefined();
      expect(chat.session.pending).toBeNull();
    } finally { chat.close(); }
  });

  it("cancel forgets it", async () => {
    const chat = conversation();
    try {
      await chat.turn("Hydraulic Press 4 तेल लीक, टिकट बना दो", ...workOrder("Hydraulic Press 4", "तेल लीक"), "hi");
      await chat.turn("रहने दो", "cancel", {}, "hi");
      expect(chat.session.focus).toBeUndefined();
      const out = await chat.turn("Create a work order, oil leak", ...unnamed);
      expect(out.say).not.toMatch(/Hydraulic Press four/);
      expect(chat.session.clarification?.candidate).toBeUndefined();
    } finally { chat.close(); }
  });

  it("a later fault discussion offers the same machine as a question and selects it only on हाँ", async () => {
    const chat = conversation();
    const fault = ["discuss_fault", { slots: { action: "observe", symptom_type: "sound" } }] as const;
    try {
      await chat.turn("Hydraulic Press 4 तेल लीक, टिकट बना दो", ...workOrder("Hydraulic Press 4", "तेल लीक"), "hi");
      chat.session.readbackPlayed = true;
      expect((await chat.turn("Hydraulic Press 4", "confirm", {}, "hi")).status).toBe("executed");
      await chat.turn("मशीन से तेज खटखट की आवाज आ रही है", ...fault, "hi");
      const asked = await chat.turn("कल से", "provide_entity", {}, "hi");
      expect(asked.say).toMatch(/Hydraulic Press (?:4|four)/);
      expect(chat.session.symptom).toMatchObject({ phase: "machine", machineCandidate: "Hydraulic Press 4" });
      expect(chat.session.symptom?.machine).toBeUndefined();
      await chat.turn("हाँ।", "confirm", {}, "hi");
      expect(chat.session.symptom?.machine).toBe("Hydraulic Press 4");
      expect(count(chat.conn, "work_orders")).toBe(1);
    } finally { chat.close(); }
  });
});

describe("cancel", () => {
  it("cancelling after the readback was heard means a later confirmation cannot submit it", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Compressor 12, air leak", ...workOrder("Compressor 12"));
      chat.session.readbackPlayed = true;
      expect((await chat.turn("cancel it", "cancel")).status).toBe("cancelled");
      expect(chat.session.pending).toBeNull();
      expect((await chat.turn("Compressor 12", "confirm")).status).not.toBe("executed");
      expect(count(chat.conn, "work_orders")).toBe(0);
    } finally { chat.close(); }
  });
});

describe("emergency act", () => {
  const plan = (confidence: number): DialoguePlan => ({ act: "emergency", confidence, replyLanguage: "hi", purpose: "information",
    observations: {}, slots: {} } as unknown as DialoguePlan);

  it("routes to safety even at low confidence", () => {
    expect(routeDialogue(plan(0.3), { requestPending: true, clarificationPending: false, previewPending: false }, "आग लग गई").name)
      .toBe("dialogue_emergency");
  });

  it("gives a fixed safety reply, cancels the pending request and writes nothing", async () => {
    const chat = conversation();
    try {
      await chat.turn("Create a work order for Compressor 12, air leak", ...workOrder("Compressor 12"));
      chat.session.readbackPlayed = true;
      const out = await chat.turn("कंप्रेसर में आग लग गई है, एक आदमी को चोट लगी है", "emergency", {}, "hi");
      expect(out).toMatchObject({ status: "safety", say: emergencyReply("hi", false).say });
      expect(chat.session.pending).toBeNull();
      expect(await chat.audit("safety_emergency")).toHaveLength(1);
      await chat.turn("Yes, confirm Compressor 12", "confirm");
      expect(count(chat.conn, "work_orders")).toBe(0);
      expect(count(chat.conn, "approvals")).toBe(0);
    } finally { chat.close(); }
  });
});
