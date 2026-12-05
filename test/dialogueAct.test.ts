import { expect, test } from "vitest";
import { parseDialoguePlan, routeDialogue } from "../src/dialogueAct.js";
import { TOOLS } from "../src/liveBridge.js";
import { quotedEntity } from "../src/voiceIntent.js";

const context = { requestPending: false, clarificationPending: false, previewPending: false };
const plan = (act: string, extra: Record<string, unknown> = {}) => ({ act, confidence: .9,
  purpose: "information", reply_language: "hi", observations: {}, slots: {}, ...extra });

test("meaning and context route Hindi entities and unknown answers without lexical classification", () => {
  const entity = parseDialoguePlan(plan("provide_entity", { reference: "machine", slots: { machine: "12" } }), "सर 12 है क्या?", TOOLS);
  expect(routeDialogue(entity, { ...context, faultPhase: "machine" }, "सर 12 है क्या?")).toMatchObject({
    name: "discuss_fault", args: { machine: "12", action: "observe" },
  });
  const unknown = parseDialoguePlan(plan("dont_know", { reference: "machine" }), "नहीं पता मुझे", TOOLS);
  expect(routeDialogue(unknown, { ...context, faultPhase: "machine" }, "नहीं पता मुझे")).toMatchObject({
    name: "discuss_fault", args: { machine_relation: "unknown" },
  });
  expect(routeDialogue(entity, context, "सर 12 है क्या?").name).toBe("dialogue_unclear");
});

test.each(["ask_info", "discuss_fault", "provide_entity", "confirm", "smalltalk", "correction"])(
  "%s cannot propose a write even when supplied write-shaped slots", act => {
    expect(() => parseDialoguePlan(plan(act, { tool: "report_breakdown",
      slots: { machine: "Pump 3", issue: "noise" } }), "Pump 3 makes noise; don't make a ticket.", TOOLS)).toThrow("request_action");
  });

test("uncertain requests clarify instead of proposing an action; source quotes cannot drop negation", () => {
  const actual = "Don't submit a request for Pump 3.";
  expect(() => parseDialoguePlan(plan("request_action", { tool: "report_breakdown",
    request_quote: "Submit a request for Pump 3.", slots: { machine: "Pump 3", issue: "" } }), actual, TOOLS)).toThrow("entire");
  const request = parseDialoguePlan(plan("request_action", { confidence: .3, tool: "report_breakdown",
    slots: { machine: "Pump 3", issue: "noise" } }), "Create a request for Pump 3 noise.", TOOLS);
  expect(routeDialogue(request, context, "Create a request for Pump 3 noise.").name).toBe("dialogue_unclear");
});

test("invented observations and unsupported operation slots repair rather than becoming facts", () => {
  expect(() => parseDialoguePlan(plan("discuss_fault", { observations: { description: "bearing failure" } }),
    "There is noise.", TOOLS)).toThrow("quote");
  expect(() => parseDialoguePlan(plan("ask_info", { tool: "read_cmms",
    slots: { operation: "delete_work_order", ticket_id: "14" } }), "Read ticket 14.", TOOLS)).toThrow("slots");
});

test.each([["sound", "description"], ["onset", "onset"], ["pattern", "pattern"]] as const)(
  "a semantic unknown at %s records uncertainty rather than repeating that field", (phase, field) => {
    const actual = "मुझे याद नहीं है";
    const unknown = parseDialoguePlan(plan("dont_know"), actual, TOOLS);
    expect(routeDialogue(unknown, { ...context, faultPhase: phase }, actual)).toMatchObject({
      name: "discuss_fault", args: { turn: { observations: { [field]: actual } } },
    });
  });

test("a contextual time answer stays exact, and declining history does not request a read", () => {
  const actual = "around eleven-ish";
  const answer = parseDialoguePlan(plan("provide_entity", { slots: { text: actual } }), actual, TOOLS);
  expect(routeDialogue(answer, { ...context, faultPhase: "onset" }, actual)).toMatchObject({
    name: "discuss_fault", args: { turn: { observations: { onset: actual } } },
  });
  const denied = parseDialoguePlan(plan("deny"), "not needed", TOOLS);
  expect(routeDialogue(denied, { ...context, faultPhase: "history" }, "not needed")).toMatchObject({
    name: "discuss_fault", args: { action: "observe", history_consent: false },
  });
});

test("read-only commands remain read-only requested actions, and fault summaries are informational", () => {
    const read = parseDialoguePlan(plan("request_action", { tool: "check_stock", slots: { part: "bearing" } }),
      "Check the bearing stock.", TOOLS);
    expect(routeDialogue(read, context, "Check the bearing stock.")).toMatchObject({
      name: "check_stock", args: { turn: { kind: "question" } },
    });
    const summary = parseDialoguePlan(plan("ask_info", { tool: "discuss_fault",
      slots: { action: "summary", symptom_type: "other", text: "What did I report?" } }), "What did I report?", TOOLS);
    expect(routeDialogue(summary, context, "What did I report?").name).toBe("discuss_fault");
});

test("entity quotation does not accept a shorter machine number inside another identifier", () => {
    expect(quotedEntity("Use Press 40 instead.", "Press 4")).toBe(false);
    expect(quotedEntity("Use Press 14 instead.", "4")).toBe(false);
    expect(quotedEntity("Use Press 4 instead.", "Press 4")).toBe(true);
});

test("thanks is acknowledged without a ticket or a new greeting; unsupported actions are not misreported as unclear", () => {
    const thanks = parseDialoguePlan(plan("smalltalk", { slots: { topic: "gratitude" } }), "शुक्रिया", TOOLS);
    expect(routeDialogue(thanks, context, "शुक्रिया")).toMatchObject({
      name: "converse", args: { topic: "gratitude", text: "शुक्रिया" },
    });
    const unsupported = parseDialoguePlan(plan("request_action"), "Schedule something unsupported.", TOOLS);
    expect(routeDialogue(unsupported, context, "Schedule something unsupported.").name).toBe("dialogue_unsupported");
});
