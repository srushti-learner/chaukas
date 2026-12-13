import { expect, test } from "vitest";
import { dialogueVoiceTurn, parseDialoguePlan, routeDialogue } from "../src/dialogueAct.js";
import { TOOLS } from "../src/liveBridge.js";
import { quotedEntity } from "../src/voiceIntent.js";

const context = { requestPending: false, clarificationPending: false, previewPending: false };
const plan = (act: string, extra: Record<string, unknown> = {}) => ({ act, confidence: .9,
  purpose: "information", reply_language: "hi", observations: {}, slots: {}, ...extra });

test("a question with an omitted operation still reaches the guarded answer router", () => {
  const actual = "बेयरिंग क्या है?";
  const question = parseDialoguePlan(plan("ask_info", { slots: { question: actual } }), actual, TOOLS);
  expect(routeDialogue(question, { ...context, emergencyActive: true }, actual)).toMatchObject({
    name: "ask_general_question", args: { question: actual, turn: { kind: "question", purpose: "information" } },
  });
});

test("a missing equipment operation retains its semantic read intent and current question", () => {
  const actual = "कौन-कौन सी मशीन दर्ज है?";
  const request = parseDialoguePlan(plan("ask_info", { slots: { question: actual, intent: "list" } }), actual, TOOLS);
  expect(routeDialogue(request, { ...context, faultPhase: "machine" }, actual)).toMatchObject({
    name: "query_assets", args: { question: actual, intent: "list" },
  });
});

test("incident reporting is distinct from equipment work during an emergency", () => {
  const text = "अनुरोध जमा करिए।";
  const request = parseDialoguePlan(plan("ask_info", { slots: { question: text } }), text, TOOLS);
  expect(routeDialogue(request, { ...context, emergencyActive: true }, text)).toMatchObject({
    name: "report_breakdown", args: { turn: { kind: "create_request", reference: "fault" } },
  });
  const work = "Request a lockout for Hydraulic Press 4.";
  const lockout = parseDialoguePlan(plan("request_action", { tool: "request_lockout", request_quote: work,
    slots: { machine: "Hydraulic Press 4" } }), work, TOOLS);
  expect(routeDialogue(lockout, { ...context, emergencyActive: true }, work).name).toBe("dialogue_emergency");
  const confirm = parseDialoguePlan(plan("confirm"), "Yes, submit it.", TOOLS);
  expect(routeDialogue(confirm, { ...context, emergencyActive: true, requestPending: true }, "Yes, submit it.").name)
    .toBe("user_reply");
  expect(routeDialogue({ ...confirm, confidence: .2 }, { ...context, emergencyActive: true, requestPending: true },
    "Yes, submit it.").name).toBe("dialogue_unclear");
});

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
    const actual = "Pump 3 makes noise; don't make a ticket.";
    const supplied = plan(act, { tool: "report_breakdown", slots: { machine: "Pump 3", issue: "noise" } });
    if (["ask_info", "smalltalk"].includes(act)) {
      // Without a quoted fault there is nothing to keep, so the contradiction goes back for one repair.
      expect(() => parseDialoguePlan(supplied, actual, TOOLS)).toThrow("request_action");
      // With one, the turn is the worker describing a fault: a read-only discussion, never the write.
      const fault = parseDialoguePlan({ ...supplied, observations: { description: "Pump 3 makes noise" } }, actual, TOOLS);
      expect(fault).toMatchObject({ act: "discuss_fault", tool: undefined, rereadFrom: act, requestQuote: undefined });
      expect(fault.slots).toEqual({ machine: "Pump 3" });
      expect(routeDialogue(fault, context, actual).name).toBe("discuss_fault");
      return;
    }
    // A contextual act is routed by the conversation, so its write operation is discarded instead of failing the turn.
    const parsed = parseDialoguePlan(supplied, actual, TOOLS);
    expect(parsed.tool).toBeUndefined();
    expect(parsed.normalized).toContain("tool");
    for (const pending of [false, true])
      expect(["report_breakdown", "request_part", "request_lockout", "manage_cmms"])
        .not.toContain(routeDialogue(parsed, { ...context, requestPending: pending }, actual).name);
  });

test("a fault description labelled request_action is discussed, but any request wording keeps the request", () => {
  const report = (actual: string, description: string, machine: string) => parseDialoguePlan(plan("request_action", {
    purpose: "physical_work", reference: "machine", tool: "report_breakdown", request_quote: actual,
    observations: { description }, slots: { machine, issue: description },
  }), actual, TOOLS);
  const issue = "khatkhat ki awaaz aa rahi hai aur oil bhi tapak raha hai";
  // Live 00:27 turn: nothing but the machine and the symptom, yet the model proposed a ticket.
  const spoken = `Line press 2 mein ${issue}.`;
  const described = report(spoken, issue, "Line press 2");
  expect(described).toMatchObject({ act: "discuss_fault", tool: undefined, rereadFrom: "request_action", requestQuote: undefined });
  expect(described.slots).toEqual({ machine: "Line press 2" });
  expect(routeDialogue(described, context, spoken).name).toBe("discuss_fault");
  for (const asked of [`Line press 2 mein ${issue}, report karo.`, `Press 4 ki complaint likh do, ${issue}`,
    `प्रेस 4 का टिकट बना दीजिए, ${issue}`, `Please log this for Press 4: ${issue}`]) {
    const machine = asked.includes("Line") ? "Line press 2" : asked.includes("प्रेस") ? "प्रेस 4" : "Press 4";
    expect(report(asked, issue, machine)).toMatchObject({ act: "request_action", tool: "report_breakdown" });
  }
});

test("a fault description is discussed when the model names the registered machine instead of the spoken words", () => {
  const report = (actual: string, description: string, machine: string) => parseDialoguePlan(plan("request_action", {
    purpose: "physical_work", tool: "report_breakdown", observations: { description }, slots: { machine, issue: description },
  }), actual, TOOLS);
  const issue = "जोर से खटखट की आवाज आ रही है और नीचे ऑयल टपक रहा है";
  // Live 17:36 turn: the machine slot was the registry label ("Hydraulic Press four"), not the worker's "Hydraulic press 4".
  for (const [spoken, machine] of [[`Hydraulic press 4 में ${issue}।`, "Hydraulic Press four"],
    [`हाइड्रोलिक प्रेस 4 में ${issue}।`, "Hydraulic Press 4"], [`हाइड्रोलिक प्रेस चार में ${issue}।`, "Hydraulic Press four"],
    [`प्रेस 4 में ${issue}।`, "Hydraulic Press 4"]])
    expect(report(spoken, issue, machine), spoken).toMatchObject({ act: "discuss_fault", tool: undefined, rereadFrom: "request_action" });
  for (const asked of [`Hydraulic press 4 में ${issue}, टिकट बना दो।`, `हाइड्रोलिक प्रेस 4 की रिक्वेस्ट बना दो, ${issue}`])
    expect(report(asked, issue, "Hydraulic Press four"), asked).toMatchObject({ act: "request_action", tool: "report_breakdown" });
  // Live 13:54 turn: ASR heard "4" as "force" and the model named only "Hydraulic press"; still just a description.
  const heard = "khatkhat ki awaaz aa rahi hai aur oil bhi tapak raha hai";
  expect(report(`Hydraulic press force se ${heard}.`, heard, "Hydraulic press"))
    .toMatchObject({ act: "discuss_fault", tool: undefined, rereadFrom: "request_action" });
  expect(report(`Hydraulic press force se ${heard}, request bana do.`, heard, "Hydraulic press"))
    .toMatchObject({ act: "request_action", tool: "report_breakdown" });
  // Only a mention carrying the machine's number counts as naming it; "a" is not "Conveyor A".
  expect(report(`Conveyor A belt slipping, raise a request.`, "belt slipping", "Conveyor A"))
    .toMatchObject({ act: "request_action", tool: "report_breakdown" });
});

test("a fault description is still discussed when the model's description quote was dropped as ungrounded", () => {
  // Live 19:42 turn: the description observation was a paraphrase (dropped); only the issue slot quoted the turn.
  const issue = "khat khat ki awaaz aa rahi hai aur oil bhi tapak raha hai";
  const report = (actual: string, slotIssue: string) => parseDialoguePlan(plan("request_action", {
    purpose: "physical_work", reference: "machine", tool: "report_breakdown", request_quote: actual,
    observations: { description: "press is knocking and leaking" }, slots: { machine: "Press", issue: slotIssue },
  }), actual, TOOLS);
  const spoken = `Press se ${issue}.`;
  expect(report(spoken, issue)).toMatchObject({ act: "discuss_fault", tool: undefined, rereadFrom: "request_action" });
  expect(report(`Press se ${issue}, ticket bana do.`, issue)).toMatchObject({ act: "request_action", tool: "report_breakdown" });
  // A paraphrased issue is not evidence that the worker requested a ticket.
  expect(report(spoken, "press knocking with oil leak")).toMatchObject({ act: "discuss_fault", tool: undefined });
});

test.each(["Pump 3 makes a loud noise.", "Pump 3 makes noise; don't make a ticket.",
  "If Pump 3 makes noise, should I create a ticket?"])(
  "a model's action label cannot turn an observation or question into a ticket: %s", actual => {
    const parsed = parseDialoguePlan(plan("request_action", { tool: "report_breakdown", request_quote: actual,
      slots: { machine: "Pump 3", issue: "noisy pump" } }), actual, TOOLS);
    expect(parsed).toMatchObject({ act: "discuss_fault", tool: undefined, requestQuote: undefined });
  });

test("an information question referring to the last answer reaches Q&A as a follow-up", () => {
  const parsed = parseDialoguePlan(plan("ask_info", { reference: "answer", tool: "ask_general_question",
    slots: { question: "Explain that more simply." } }), "Explain that more simply.", TOOLS);
  expect(dialogueVoiceTurn(parsed)).toMatchObject({ kind: "follow_up", reference: "answer" });
  expect(routeDialogue(parsed, context, "Explain that more simply.")).toMatchObject({
    name: "ask_general_question", args: { turn: { kind: "follow_up" } },
  });
});

test("uncertain requests clarify instead of proposing an action; source quotes cannot drop negation", () => {
  const actual = "Don't submit a request for Pump 3.";
  expect(() => parseDialoguePlan(plan("request_action", { tool: "report_breakdown",
    request_quote: "Submit a request for Pump 3.", slots: { machine: "Pump 3", issue: "" } }), actual, TOOLS)).toThrow("entire");
  const request = parseDialoguePlan(plan("request_action", { confidence: .3, tool: "report_breakdown",
    slots: { machine: "Pump 3", issue: "noise" } }), "Create a request for Pump 3 noise.", TOOLS);
  expect(routeDialogue(request, context, "Create a request for Pump 3 noise.").name).toBe("dialogue_unclear");
});

test("a re-worded request quote fails only a write; numerals spoken as words still match the whole turn", () => {
  // Recorded on live voice: the self-correction failed twice because the echo spelled the numbers out.
  const actual = "प्रेस 14 नहीं, नहीं, प्रेस 4 लाइन 1 वाली।";
  const correction = parseDialoguePlan(plan("correction", { request_quote: "प्रेस चौदह नहीं नहीं प्रेस चार लाइन एक वाली",
    slots: { machine: "प्रेस 4 लाइन 1 वाली" } }), actual, TOOLS);
  expect(correction).toMatchObject({ act: "correction", slots: { machine: "प्रेस 4 लाइन 1 वाली" } });
  expect(correction.normalized).toEqual([]);
  const paraphrase = parseDialoguePlan(plan("correction", { request_quote: "Press 4 on line 1", slots: {} }), actual, TOOLS);
  expect(paraphrase.normalized).toEqual(["request_quote"]);
  const request = "Hydraulic Press 14 का वर्क ऑर्डर बना दो।";
  expect(parseDialoguePlan(plan("request_action", { tool: "report_breakdown", request_quote: "Hydraulic Press fourteen का वर्क ऑर्डर बना दो",
    slots: { machine: "Hydraulic Press 14", issue: "" } }), request, TOOLS)).toMatchObject({ tool: "report_breakdown", requestQuote: request });
  expect(() => parseDialoguePlan(plan("request_action", { tool: "report_breakdown", request_quote: "Hydraulic Press 4 का वर्क ऑर्डर बना दो",
    slots: { machine: "Hydraulic Press 14", issue: "" } }), request, TOOLS)).toThrow("entire");
});

test("after the one repair, a fault report with a mis-echoed quote is discussed read-only; other writes still fail", () => {
  const heard = "Hydraulic press 4 mein khatkhat ki awaaz aa rahi hai aur oil tapak raha is. Request bana do.";
  const report = plan("request_action", { tool: "report_breakdown", request_quote: heard.replace(" is.", " hai."),
    slots: { machine: "Hydraulic press 4", issue: "khatkhat aur oil leak" } });
  expect(() => parseDialoguePlan(report, heard, TOOLS)).toThrow("entire");
  const discussed = parseDialoguePlan(report, heard, TOOLS, { afterRepair: true });
  expect(discussed).toMatchObject({ act: "discuss_fault", rereadFrom: "request_action", tool: undefined,
    requestQuote: undefined, slots: { machine: "Hydraulic press 4" } });
  expect(routeDialogue(discussed, context, heard).name).toBe("discuss_fault");
  // A negation the quote dropped still cannot write: it, too, is only discussed.
  expect(parseDialoguePlan(plan("request_action", { tool: "report_breakdown", request_quote: "Submit a request for Pump 3.",
    slots: { machine: "Pump 3", issue: "noise" } }), "Don't submit a request for Pump 3.", TOOLS, { afterRepair: true }))
    .toMatchObject({ act: "discuss_fault", tool: undefined });
  expect(() => parseDialoguePlan(plan("request_action", { tool: "request_part", request_quote: "belt mangwa do",
    slots: { part: "belt", quantity: 1 } }), "belt mat mangwao", TOOLS, { afterRepair: true })).toThrow("entire");
});

test("invented observations and unsupported operation slots repair rather than becoming facts", () => {
  const invented = parseDialoguePlan(plan("discuss_fault", { observations: { description: "bearing failure", onset: "noise" } }),
    "There is noise.", TOOLS);
  expect(invented.observations).toEqual({ onset: "noise" });
  expect(invented.normalized).toEqual(["observations.description"]);
  expect(() => parseDialoguePlan(plan("ask_info", { tool: "read_cmms",
    slots: { operation: "delete_work_order", ticket_id: "14" } }), "Read ticket 14.", TOOLS)).toThrow("slots");
});

test("live-model slot noise is normalised instead of failing the worker's turn", () => {
  // Recorded from real Gemini Live: converse without its topic on a contextual confirmation.
  const confirm = parseDialoguePlan(plan("confirm", { tool: "converse", slots: { text: "हाँ, ठीक है" } }), "हाँ, ठीक है", TOOLS);
  expect(confirm).toMatchObject({ act: "confirm", tool: undefined, slots: { text: "हाँ, ठीक है" } });
  expect(routeDialogue(confirm, { ...context, requestPending: true }, "हाँ, ठीक है").name).toBe("user_reply");
  // Recorded: clarify_request with another operation's quantity slot and a punctuation-only request quote difference.
  const actual = "नहीं रुको, दो पीस चाहिए।";
  const correction = parseDialoguePlan(plan("correction", { tool: "clarify_request", request_quote: "नहीं रुको, दो पीस चाहिए",
    slots: { quantity: 2, text: actual, priority: null } }), actual, TOOLS);
  expect(correction).toMatchObject({ tool: "clarify_request", slots: { text: actual } });
  expect(correction.normalized).toEqual(["slots.quantity", "slots.priority"]);
  // Recorded: a paraphrased (not quoted) observation is dropped; the write keeps its strict request gates.
  const request = "सर इसका नया वर्क ऑर्डर बना दो, और साथ में बेल्ट ए चालीस भी मंगवा दो, एक पीस।";
  const write = parseDialoguePlan(plan("request_action", { purpose: "physical_work", tool: "report_breakdown",
    request_quote: request, observations: { description: "बेल्ट फिसल रही है" },
    slots: { machine: "कन्वेयर ए", issue: "बेल्ट फिसल रही है", parts: [{ part: "बेल्ट ए चालीस", quantity: 1, note: null }] } }), request, TOOLS);
  expect(write).toMatchObject({ tool: "report_breakdown", observations: {}, requestQuote: request,
    slots: { parts: [{ part: "बेल्ट ए चालीस", quantity: 1 }] } });
  expect(write.normalized).toEqual(["observations.description", "slots.parts[0].note"]);
});

test("a tool-routed act with missing required slots repairs with the exact missing slot names", () => {
  expect(() => parseDialoguePlan(plan("ask_info", { tool: "converse", slots: { text: "आप कौन हो" } }), "आप कौन हो", TOOLS))
    .toThrow('Dialogue slots do not match the selected operation. converse requires slots ["topic","text"]; missing ["topic"].');
  expect(() => parseDialoguePlan(plan("request_action", { tool: "report_breakdown", request_quote: "ticket banao",
    slots: { machine: "Pump 3" } }), "ticket banao", TOOLS)).toThrow('missing ["issue"]');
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

test.each(["बताइए।", "बताईए", "बतायें", "बताइए मैं क्या करूँ?", "what should I do now"])(
  "asking %s during an open fault asks for first steps instead of being unclear or recorded as an answer", actual => {
    for (const act of ["unclear", "provide_entity", "dont_know"]) {
      const parsed = parseDialoguePlan(plan(act, { slots: { text: actual } }), actual, TOOLS);
      expect(routeDialogue(parsed, { ...context, faultPhase: "sound" }, actual)).toMatchObject({
        name: "discuss_fault", args: { action: "advice", turn: { observations: {} } },
      });
    }
  });

test("asking what to do while restating the open fault stays on that fault instead of a document question", () => {
    const actual = "बताइए मैं क्या करूं? Compressor two में से घरघराहट की आवाज आ रही है।";
    const parsed = parseDialoguePlan(plan("ask_info", { slots: { question: actual } }), actual, TOOLS);
    expect(routeDialogue(parsed, { ...context, faultPhase: "onset" }, actual)).toMatchObject({
      name: "discuss_fault", args: { action: "advice" },
    });
    expect(routeDialogue(parsed, context, actual).name).not.toBe("discuss_fault");
});

test.each(["आप अभी बनाइए।", "बना दीजिए", "create it now"])("%s during an open fault creates that fault's ticket", actual => {
    const parsed = parseDialoguePlan(plan("request_action", { tool: "converse", slots: { topic: "capabilities", text: actual } }), actual, TOOLS);
    expect(routeDialogue(parsed, { ...context, faultPhase: "history" }, actual)).toMatchObject({
      name: "report_breakdown", args: { turn: { kind: "create_request", reference: "fault" } },
    });
    expect(routeDialogue(parsed, context, actual).name).not.toBe("report_breakdown");
});

test("a restated fault answers a request waiting for its fault instead of going silent", () => {
  const actual = "Compressor 2 से घरघराहट की आवाज आ रही है।";
  const restated = parseDialoguePlan(plan("discuss_fault", { slots: { machine: "Compressor 2" } }), actual, TOOLS);
  expect(routeDialogue(restated, { ...context, clarificationPending: true, faultPhase: "onset" }, actual))
    .toMatchObject({ name: "clarify_request", args: { text: actual } });
});
