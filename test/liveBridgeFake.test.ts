/**
 * Exercise liveBridge.ts against a scripted fake of the Live session (NOT the real service).
 * This checks our own handling logic: tool-call round trip, read-back gating, interruption, cancellation.
 */
import { LiveServerMessage } from "@google/genai";
import { expect, test, vi } from "vitest";
import { count, bumpDataVersion } from "../src/db.js";
import { LiveBridge, type LiveLike } from "../src/liveBridge.js";
import { Chaukas } from "../src/pipeline.js";
import { MockSecondListener, result, type Hint, type SecondListenResult } from "../src/secondListen.js";
import { freshDb, pcm, setup, silence, sleep } from "./helpers.js";
import { Knowledge, type KnowledgeResult } from "../src/knowledge.js";
import { DemoKnowledgeProvider, demoEngineer, demoReader, demoManifest, demoTroubleshootingDocument, syntheticPdf } from "../scripts/ragFixtures.js";
import { protectReply, type TranslateReply } from "../src/replyTranslation.js";
import { answerer, type Answerer, type WeatherLocation } from "../src/answers.js";
import { AliasIndex } from "../src/resolve.js";
import { hasLanguageScript } from "../src/language.js";
import type { WebProvider } from "../src/sourceAnswers.js";
import { renderOperationalReply } from "../src/operationalReply.js";
import { assetFocus, assetNotice, assetQueryFocus, categoryNameMatches } from "../src/assetQuery.js";
import { equipmentSpan, genericEquipment, joinTranscript, reportBody, symptomObservation, turnSpan, urgentFault } from "../src/faultConversation.js";
import { remember, restore, snapshot } from "../src/conversation.js";
import { Session } from "../src/pipeline.js";
import type { GroundedAnswerer } from "../src/groundedAnswer.js";
import { voiceIntentFailure } from "../src/voiceIntent.js";
import { recoveryReply } from "../src/intentRecovery.js";

class FakeLive implements LiveLike {
  toolResponses: { id?: string; name?: string; response: Record<string, unknown> }[] = [];
  audioIn: { data: string; mimeType: string }[] = [];
  textIn: { turns: { role: string; parts: { text: string }[] }[]; turnComplete: boolean }[] = [];
  sendClientContent(p: { turns: { role: string; parts: { text: string }[] }[]; turnComplete: boolean }) {
    this.textIn.push(p);
  }
  sendToolResponse(p: { functionResponses: { id?: string; name?: string; response: Record<string, unknown> }[] }) {
    this.toolResponses.push(...p.functionResponses);
  }
  sendRealtimeInput(p: { audio: { data: string; mimeType: string } }) {
    this.audioIn.push(p.audio);
  }
  close() {}
}

function makeBridge(listener?: Parameters<ReturnType<typeof setup>["make"]>[0], translate?: TranslateReply, questions?: Answerer, web?: WebProvider,
  documents?: GroundedAnswerer) {
  const env = setup();
  const { c, s } = env.make(listener);
  const sent: [string, unknown][] = [];
  const b = new LiveBridge(c.cfg, c, s, (kind, payload) => sent.push([kind, payload]), null, translate, questions, undefined, web, documents);
  const live = new FakeLive();
  b.live = live;
  return { b, c, s, sent, live, conn: env.conn };
}

async function nativeWorker(b: LiveBridge, text: string) {
  const audio = Buffer.concat([pcm(.5, .2), silence(28800)]);
  for (let offset = 0; offset < audio.length; offset += 640) b.sendAudio(audio.subarray(offset, offset + 640));
  await b.onMessage(content({ inputTranscription: { text, finished: true } }));
}

test("Hindi emergency updates keep the incident without repeating the full warning", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.automaticProgressInterruptionEnabled = true;
  b.liveConfig();
  const speak = async (text: string, act: string, extra: Record<string, unknown> = {}) => {
    b.sendText(text);
    await b.onMessage(call(text, "dialogue_turn", { act, confidence: .9, reply_language: "hi",
      purpose: "information", observations: {}, slots: {}, ...extra }));
    await settle(b);
    return live.toolResponses.at(-1)!.response;
  };
  const played = async (say: unknown) => {
    await b.onMessage(content({ outputTranscription: { text: String(say) },
      modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
    b.onPlaybackDone();
  };
  try {
    const first = await speak("एक मशीन से आग निकल रहा है।", "emergency",
      { observations: { description: "आग निकल रहा है" } });
    expect(first.status).toBe("safety");
    const incident = s.symptom;
    expect(incident).toMatchObject({ urgent: true, description: "आग निकल रहा है" });
    await played(first.say);
    const update = await speak("कूलर पंप 2 में आग लगी है।", "emergency",
      { slots: { machine: "कूलर पंप 2" }, observations: { description: "आग लगी है" } });
    expect(update.status).toBe("safety");
    expect(update.say).not.toBe(first.say);
    expect(String(update.say).length).toBeLessThan(String(first.say).length);
    expect(update.say).not.toContain("रद्द");
    expect(s.symptom).toBe(incident);
    expect(s.symptom?.unresolvedMachine).toBe("कूलर पंप 2");
    const smoke = await speak("मशीन 2 में से धुआं निकल रहा है।", "emergency",
      { observations: { description: "धुआं निकल रहा है" } });
    expect(smoke.status).toBe("safety");
    expect(s.symptom?.description).toBe("धुआं निकल रहा है");
    const recap = await speak("मैंने अब तक क्या बताया?", "ask_info",
      { reference: "fault", slots: { topic: "recap" } });
    expect(recap.say).toContain("धुआं निकल रहा है");
    expect(recap.say).not.toContain("खतरे की स्थिति");
    expect(s.pending).toBeNull();
    expect(s.clarification).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
    expect(count(conn, "approvals")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["emergency", "request_action"])("an explicit incident ticket reaches a readback, not an emergency refusal: %s", async act => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("Hydraulic Press 4 is emitting smoke.");
    await b.onMessage(call("hazard", "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "en",
      purpose: "information", observations: { description: "emitting smoke" }, slots: { machine: "Hydraulic Press 4" } }));
    await settle(b);
    const incident = s.symptom;
    expect(incident?.machine).toBe("Hydraulic Press 4");
    const text = act === "emergency" ? "Hydraulic Press 4 is emitting smoke; create a ticket." : "Create a ticket for the engineer.";
    b.sendText(text);
    await b.onMessage(call("ticket", "dialogue_turn", { act, confidence: .9, reply_language: "en",
      purpose: "information", reference: "fault",
      observations: act === "emergency" ? { description: "emitting smoke" } : {},
      slots: act === "emergency" ? { machine: "Hydraulic Press 4" } : { machine: "", issue: "" },
      ...(act === "request_action" ? { tool: "report_breakdown", request_quote: text } : {}) }));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    expect(reply.status, JSON.stringify(reply)).toBe("readback");
    expect(reply.say).toContain("does not alert responders");
    expect(s.pending?.action).toMatchObject({ name: "report_breakdown", machineLabel: "Hydraulic Press 4", issue: "emitting smoke" });
    expect(s.symptom).toBe(incident);
    expect(count(conn, "work_orders")).toBe(0);
    const confirmationReadback = String(reply.say);
    await b.onMessage(content({ outputTranscription: { text: confirmationReadback },
      modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
    b.onPlaybackDone();
    b.sendText("4");
    await b.onMessage(call("played-confirm", "dialogue_turn", { act: "confirm", confidence: .9, reply_language: "en",
      purpose: "information", reference: "machine", observations: {}, slots: { machine: "4" } }));
    await settle(b);
    expect(count(conn, "work_orders"), JSON.stringify(live.toolResponses.at(-1)!.response)).toBe(1);
  } finally { b.close(); conn.close(); }
});

test.each(["query_assets", "browse_machines"])("an empty equipment registry is explained, not announced as a completed list: %s", async tool => {
  const { b, s, live, conn } = makeBridge();
  conn.prepare("DELETE FROM aliases WHERE kind='machine'").run();
  conn.prepare("DELETE FROM machines").run();
  bumpDataVersion(conn);
  try {
    b.sendText("Which machines are registered?");
    await b.onMessage(call("empty-registry", tool, tool === "query_assets"
      ? { question: "Which machines are registered?", intent: "list", reply_language: "en" }
      : { action: "list", reply_language: "en" }));
    await settle(b);
    expect(live.toolResponses.at(-1)!.response.say).toContain("No machines are registered in this workspace");
    expect(live.toolResponses.at(-1)!.response.say).not.toContain("End of the list");
    expect(s.machineBrowse).toBeUndefined();
  } finally { b.close(); conn.close(); }
});

test("a blocked incident ticket still speaks emergency guidance in the worker's language", async () => {
  const { b, c, live, conn } = makeBridge();
  c.executor.unsupported = () => "MaintainX submissions are disabled.";
  try {
    const text = "Hydraulic Press 4 से धुआं निकल रहा है, टिकट क्रिएट करिए।";
    b.sendText(text);
    await b.onMessage(call("blocked-ticket", "dialogue_turn", { act: "emergency", confidence: .9,
      reply_language: "hi", purpose: "information", observations: { description: "धुआं निकल रहा है" },
      slots: { machine: "Hydraulic Press 4" } }));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    expect(reply.status).toBe("blocked");
    expect(reply.say).toContain("आपातकालीन टीम को बुलाइए");
    expect(reply.say).toContain("अलर्ट नहीं जाता");
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("machine identification help answers the question without losing an active incident", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("मशीन से धुआं निकल रहा है।");
    await b.onMessage(call("smoke", "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "hi",
      purpose: "information", observations: { description: "धुआं निकल रहा है" }, slots: {} }));
    await settle(b);
    const incident = s.symptom;
    const text = "मशीन का नाम कहां से देखूं?";
    b.sendText(text);
    await b.onMessage(call("name-help", "dialogue_turn", { act: "ask_info", confidence: .9, reply_language: "hi",
      purpose: "information", observations: {}, tool: "converse", slots: { topic: "machine_identity", text } }));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    expect(reply.status).toBe("answer");
    expect(reply.say).toContain("मेंटेनेंस रिकॉर्ड");
    expect(reply.say).toContain("खतरे वाली मशीन के पास मत जाइए");
    expect(s.symptom).toBe(incident);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a registry question after identification help does not ask for a plant already in scope", async () => {
  const { b, live, conn } = makeBridge();
  try {
    const question = "मशीन का नाम कहां से देखूं?";
    b.sendText(question);
    await b.onMessage(call("name-help", "dialogue_turn", { act: "ask_info", confidence: .9, reply_language: "hi",
      purpose: "information", observations: {}, slots: { topic: "machine_identity", text: question } }));
    await settle(b);
    const list = "कौन-कौन सी मशीन दर्ज है?";
    b.sendText(list);
    await b.onMessage(call("omitted-registry-tool", "dialogue_turn", { act: "ask_info", confidence: .9,
      reply_language: "hi", purpose: "information", observations: {}, slots: { question: list, intent: "list" } }));
    await settle(b);
    expect(live.toolResponses.at(-1)!.response.status).toBe("answer");
    expect(live.toolResponses.at(-1)!.response.say).toContain("Hydraulic Press");
    expect(live.toolResponses.at(-1)!.response.say).not.toContain("किस प्लांट");
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a new noise fault gets fresh state and a subsequent fire still receives full safety guidance", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    const hazard = async () => {
      b.sendText("Hydraulic Press 4 is emitting smoke.");
      await b.onMessage(call("hazard", "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "en",
        purpose: "information", observations: { description: "emitting smoke" }, slots: { machine: "Hydraulic Press 4" } }));
      await settle(b);
      return live.toolResponses.at(-1)!.response;
    };
    const first = await hazard();
    const incident = s.symptom;
    await b.onMessage(content({ outputTranscription: { text: String(first.say) },
      modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
    b.onPlaybackDone();
    b.sendText("A new problem: Hydraulic Press 4 has a rattling sound.");
    await b.onMessage(call("noise", "dialogue_turn", { act: "discuss_fault", confidence: .9, reply_language: "en",
      purpose: "information", observations: { description: "rattling sound" }, tool: "discuss_fault",
      slots: { machine: "Hydraulic Press 4", action: "observe", symptom_type: "sound", task_relation: "new_fault" } }));
    await settle(b);
    expect(live.toolResponses.at(-1)!.response.status, JSON.stringify(live.toolResponses.at(-1)!.response)).not.toBe("repair_required");
    expect(s.symptom, JSON.stringify(live.toolResponses.at(-1)!.response)).not.toBe(incident);
    expect(s.symptom?.description).toBe("rattling sound");
    expect(s.symptom?.urgent).toBeUndefined();
    expect(live.toolResponses.at(-1)!.response.say).not.toContain("emergency");
    expect((await hazard()).say).toBe(first.say);
  } finally { b.close(); conn.close(); }
});

test.each(["complete", "silent"])("a placeholder instead of unknown-machine speech gets one read-only delivery retry: %s", async outcome => {
  const { b, live, sent, conn } = makeBridge();
  try {
    const text = "Hydraulic press force makes a rattling noise.";
    b.sendText(text);
    await b.onMessage(call("unknown-machine", "dialogue_turn", { act: "discuss_fault", confidence: .9,
      reply_language: "en", purpose: "information", observations: { description: "rattling noise" },
      slots: { machine: "Hydraulic press force", symptom_type: "sound" } }));
    await settle(b);
    const expected = String(live.toolResponses.at(-1)!.response.say);
    expect(expected).toContain("couldn't find");
    await b.onMessage(content({ outputTranscription: { text: "<no speech>{pause}" },
      modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
    expect(sent.map(([, value]) => value)).toContainEqual(expect.objectContaining({ type: "reply_voice_retry", text: expected }));
    expect(live.textIn.at(-1)?.turns[0].parts[0].text).toContain("read-only reply was not spoken completely");
    expect(live.toolResponses).toHaveLength(1);
    await b.onMessage(content({ outputTranscription: { text: outcome === "complete" ? expected : "<no speech>" },
      modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
    expect(sent.filter(([, value]) => (value as { type?: string }).type === "reply_voice_retry")).toHaveLength(1);
    if (outcome === "silent") expect(sent.map(([, value]) => value))
      .toContainEqual(expect.objectContaining({ type: "turn_complete", output: "voice_missing" }));
    else expect(sent.map(([, value]) => value))
      .not.toContainEqual(expect.objectContaining({ type: "turn_complete", output: "voice_missing" }));
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a wordless Live retry resumes an emergency reply that has not yet been spoken", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.secondListenEnabled = false;
  b.liveConfig();
  try {
    await nativeWorker(b, "There is a fire in the machine.");
    const args = { act: "emergency", confidence: .9, reply_language: "en", purpose: "information",
      observations: { description: "fire" }, slots: {} };
    await b.onMessage(call("hazard", "dialogue_turn", args));
    await settle(b);
    const safety = live.toolResponses.at(-1)!.response;
    expect(safety.status).toBe("safety");
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("wordless-retry", "dialogue_turn", args));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "needs_input", say: safety.say });
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["complete", "silent"] as const)("an unspoken safety reply gets one delivery-only retry: %s", async outcome => {
  const { b, c, live, s, sent, conn } = makeBridge();
  c.cfg.automaticProgressInterruptionEnabled = true;
  b.liveConfig();
  const output = (text: string) => b.onMessage(content({ outputTranscription: { text },
    modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
  try {
    b.sendText("There is a fire.");
    await b.onMessage(call("hazard", "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "en",
      purpose: "information", observations: { description: "fire" }, slots: {} }));
    await settle(b);
    const expected = String(live.toolResponses.at(-1)!.response.say);
    await output("<no speech>{pause}");
    expect(live.textIn).toHaveLength(2);
    expect(live.textIn[1].turns[0].parts[0].text).toContain(expected);
    expect(sent.map(([, value]) => value)).toContainEqual(expect.objectContaining({ type: "reply_voice_retry", text: expected }));
    expect(sent.map(([, value]) => value)).not.toContainEqual(expect.objectContaining({ type: "turn_complete" }));
    await output(outcome === "complete" ? expected : "<no speech>{pause}");
    expect(live.textIn).toHaveLength(2);
    if (outcome === "complete") {
      b.onPlaybackDone();
      b.sendText("The machine is still on fire.");
      await b.onMessage(call("update", "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "en",
        purpose: "information", observations: { description: "fire" }, slots: {} }));
      await settle(b);
      expect(live.toolResponses.at(-1)?.response.say).not.toBe(expected);
    } else {
      expect(sent.map(([, value]) => value)).toContainEqual(expect.objectContaining({ type: "error", reply_status: "incomplete" }));
      expect(sent.map(([, value]) => value)).toContainEqual({ type: "turn_complete", final: true, output: "voice_missing" });
    }
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("unplayed emergency guidance is repeated and a reconnect does not assume it was heard", async () => {
  const { b, c, s, live, sent, conn } = makeBridge();
  c.cfg.automaticProgressInterruptionEnabled = true;
  b.liveConfig();
  const speak = async (bridge: LiveBridge, output: FakeLive, text: string) => {
    bridge.sendText(text);
    await bridge.onMessage(call(text, "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "en",
      purpose: "information", observations: { description: "fire" }, slots: {} }));
    await settle(bridge);
    return output.toolResponses.at(-1)!.response;
  };
  let resumed: LiveBridge | undefined;
  try {
    const first = await speak(b, live, "There is a fire.");
    await b.onMessage(content({ turnComplete: true }));
    b.onPlaybackDone();
    expect((await speak(b, live, "There is still a fire.")).say).toBe(first.say);
    await b.onMessage(content({ outputTranscription: { text: String(first.say) },
      modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
    b.onPlaybackDone();
    expect((await speak(b, live, "There is still a fire here.")).say).not.toBe(first.say);
    b.close();
    resumed = new LiveBridge(c.cfg, c, s, (kind, payload) => sent.push([kind, payload]), null);
    const reconnected = new FakeLive();
    resumed.live = reconnected;
    resumed.liveConfig();
    expect((await speak(resumed, reconnected, "There is still a fire.")).say).toBe(first.say);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { resumed?.close(); b.close(); conn.close(); }
});

test("a short answer to a general clarification continues Q&A instead of becoming an unclear turn", async () => {
  const general = vi.fn(async (_question: string, _language: string, _signal: AbortSignal,
    previous?: { question: string; answer: string }) => previous
      ? { kind: "answer" as const, answer: "Electrical resistance opposes the flow of electric current." }
      : { kind: "clarify" as const, answer: "Do you mean electrical resistance or air resistance?" });
  const answerConn = freshDb();
  const route = answerer(AliasIndex.fromDb(answerConn), general);
  const { b, live, s, conn } = makeBridge(undefined, undefined, route);
  try {
    b.liveConfig();
    b.sendText("Explain resistance.");
    await b.onMessage(call("question", "dialogue_turn", { act: "ask_info", confidence: .9,
      purpose: "information", reply_language: "en", observations: {}, tool: "ask_general_question",
      slots: { question: "Explain resistance." } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toBe("Do you mean electrical resistance or air resistance?");
    b.sendText("Electrical.");
    await b.onMessage(call("detail", "dialogue_turn", { act: "provide_entity", confidence: .9,
      purpose: "information", reply_language: "en", observations: {}, slots: {} }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "answer",
      say: "Electrical resistance opposes the flow of electric current." });
    expect(general.mock.calls[1]?.[3]).toMatchObject({ question: "Explain resistance." });
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); answerConn.close(); }
});

test("an omitted answer operation after an emergency does not become a fabricated capability refusal", async () => {
  const questions = vi.fn<Answerer>(async () => ({ status: "answer", say: "A bearing reduces friction.",
    answerSource: { workflow: "general", status: "answer", text: "A bearing reduces friction." } }));
  const { b, live, s, conn } = makeBridge(undefined, undefined, questions);
  b.liveConfig();
  try {
    b.sendText("There is a fire.");
    await b.onMessage(call("hazard", "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "en",
      purpose: "information", observations: { description: "fire" }, slots: {} }));
    await settle(b);
    b.sendText("What is a bearing?");
    await b.onMessage(call("definition", "dialogue_turn", { act: "ask_info", confidence: .8, reply_language: "en",
      purpose: "information", observations: {}, slots: { question: "Explain a bearing." } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "answer", say: "A bearing reduces friction." });
    expect(questions.mock.calls[0]?.[1]).toMatchObject({ question: "What is a bearing?" });
    b.sendText("Give an easy example.");
    await b.onMessage(call("example", "dialogue_turn", { act: "ask_info", confidence: .8, reply_language: "en",
      purpose: "information", reference: "answer", observations: {}, slots: {} }));
    await settle(b);
    expect(questions.mock.calls[1]?.[1]).toMatchObject({ question: "Give an easy example.", turn: { kind: "follow_up" } });
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

function syntheticMotors(conn: ReturnType<typeof freshDb>) {
  for (const number of [3, 8, 13, 18]) {
    const id = `SYN-MOTOR-${number}`, label = `Drive Motor ${number}`;
    conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run(id, label, "motor");
    conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run(id, label);
  }
  bumpDataVersion(conn);
}

test("one advertised dialogue act handles alternatives, unknown answers and a Hindi numbered correction", async () => {
  const { b, s, live, conn } = makeBridge();
  syntheticMotors(conn);
  b.liveConfig();
  const speak = async (text: string, act: string, slots: Record<string, unknown> = {}, observations = {}) => {
    b.sendText(text);
    await b.onMessage(call(text, "dialogue_turn", { act, confidence: .9, reply_language: "hi",
      purpose: "information", reference: "machine", observations, slots }));
    await settle(b);
    return live.toolResponses.at(-1)!;
  };
  try {
    expect((await speak("मोटर पांच से बहुत आवाजें आ रही है।", "discuss_fault", { machine: "मोटर पांच" },
      { description: "बहुत आवाजें आ रही है" })).name).toBe("dialogue_turn");
    expect(s.symptom?.machineChoices).toEqual(["Drive Motor 3", "Drive Motor 8", "Drive Motor 13"]);
    await speak("नहीं पता मुझे।", "dont_know");
    expect(s.symptom?.machineHelp).toBe("list");
    await speak("सर 12 है क्या?", "provide_entity", { machine: "12" });
    expect(s.symptom?.machineCandidate).toBe("Air Compressor 12");
    expect(s.symptom?.machine).toBeUndefined();
    await speak("हाँ", "confirm");
    expect(s.symptom?.machine).toBe("Air Compressor 12");
    expect(s.symptom?.description).toBe("बहुत आवाजें आ रही है");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a dialogue_turn that arrives before Live's transcription of new speech waits for the words", async () => {
  // Recorded on live voice: Live called dialogue_turn on fresh speech before its input transcription arrived; the empty
  // call was answered "Invalid dialogue plan." and the worker heard a generic failure for words that came 0.3 s later.
  const { b, s, live, conn } = makeBridge();
  b.liveConfig();
  const heard = "Hydraulic press 4 mein zor se khatkhat ki awaaz aa rahi hai.";
  try {
    const audio = Buffer.concat([pcm(.5, .2), silence(28800)]);
    for (let offset = 0; offset < audio.length; offset += 640) b.sendAudio(audio.subarray(offset, offset + 640));
    await b.onMessage(call("early", "dialogue_turn", { act: "discuss_fault", confidence: .9, purpose: "information",
      reply_language: "hi", observations: { description: "zor se khatkhat ki awaaz" }, slots: { machine: "Hydraulic press 4" } }));
    await new Promise(resolve => setTimeout(resolve, 200));
    await b.onMessage(content({ inputTranscription: { text: heard, finished: true } }));
    await settle(b);
    const reply = live.toolResponses.at(-1)?.response;
    expect(reply?.status, JSON.stringify(reply)).not.toMatch(/error|repair_required/);
    expect(reply?.say).not.toBe("");
    expect(s.symptom?.machine).toBe("Hydraulic Press 4");
  } finally { b.close(); conn.close(); }
});

test("a mislabelled fault observation becomes a discussion without repair; a no-words re-call waits", async () => {
  // Recorded on live voice: ASR heard "tapak raha is", the model's whole-turn quote said "hai" on both attempts, and a
  // later no-words re-call escalated to "I still didn't understand. No request was submitted…".
  const { b, c, s, live, conn } = makeBridge();
  b.liveConfig();
  const heard = "Hydraulic press 4 mein zor se khatkhat ki awaaz aa rahi hai aur niche oil tapak raha is.";
  const plan = { act: "request_action", confidence: .9, reply_language: "hi", purpose: "physical_work", reference: "machine",
    observations: {}, tool: "report_breakdown",
    request_quote: "Hydraulic press 4 mein zor se khatkhat ki awaaz aa rahi hai aur niche oil tapak raha hai.",
    slots: { machine: "Hydraulic press 4", issue: "zor se khatkhat ki awaaz aur oil tapak raha hai" } };
  try {
    await nativeWorker(b, heard);
    await b.onMessage(call("first", "dialogue_turn", plan));
    await settle(b);
    const discussed = live.toolResponses.at(-1)!.response;
    expect(discussed.status, JSON.stringify(discussed)).not.toMatch(/error|repair_required/);
    expect(String(discussed.say)).not.toMatch(/समझ नहीं|didn't understand/i);
    expect(s.symptom?.machine).toBe("Hydraulic Press 4");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0); expect(count(conn, "approvals")).toBe(0);
    await b.onMessage(content({ outputTranscription: { text: String(discussed.say) },
      modelTurn: { parts: [{ inlineData: { data: pcm(.1, .2).toString("base64") } }] }, turnComplete: true }));
    b.onPlaybackDone();
    const responses = live.toolResponses.length;
    await b.onMessage(call("no-words", "dialogue_turn", { ...plan, act: "discuss_fault", tool: undefined, request_quote: undefined }));
    await settle(b);
    expect(live.toolResponses.length).toBe(responses + 1);
    expect(live.toolResponses.at(-1)?.response, JSON.stringify(live.toolResponses.at(-1)?.response)).toMatchObject({ status: "needs_input", say: "" });
    await c.flushAudit();
    expect(conn.prepare("SELECT count(*) n FROM audit WHERE kind='intent_recovery'").get()).toEqual({ n: 0 });
    expect(conn.prepare("SELECT count(*) n FROM audit WHERE kind='dialogue_without_input'").get()).toEqual({ n: 1 });
    expect(s.symptom?.machine).toBe("Hydraulic Press 4");
  } finally { b.close(); conn.close(); }
});

test("discussion words never become a proposal; a named-tool bypass of the dialogue contract repairs", async () => {
  const { b, s, live, conn } = makeBridge();
  b.liveConfig();
  try {
    b.sendText("Pump 3 makes noise. I am asking, not requesting a ticket.");
    await b.onMessage(call("discussion", "dialogue_turn", { act: "discuss_fault", confidence: .9,
      reply_language: "en", purpose: "information", observations: { description: "makes noise" },
      slots: { machine: "Pump 3" } }));
    await settle(b);
    expect(s.pending).toBeNull();
    b.sendText("Tell me about Pump 3.");
    await b.onMessage(call("bypass", "report_breakdown", { machine: "Pump 3", issue: "noise",
      turn: { kind: "create_request", purpose: "information" } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a dialogue request still waits for complete hearing; an informational yes cannot confirm it", async () => {
  const { b, s, live, conn } = makeBridge();
  b.liveConfig();
  try {
    b.sendText("Create a request for Press 4 noise.");
    await b.onMessage(call("proposal", "dialogue_turn", { act: "request_action", confidence: .9,
      reply_language: "en", purpose: "information", observations: {}, tool: "report_breakdown",
      slots: { machine: "Press 4", issue: "noise" } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status, JSON.stringify(live.toolResponses.at(-1)?.response)).toBe("readback");
    expect(s.pending).not.toBeNull(); expect(s.readbackPlayed).toBe(false);
    s.readbackPlayed = true;
    b.sendText("yes");
    await b.onMessage(call("info-not-consent", "dialogue_turn", { act: "ask_info", confidence: .9,
      reply_language: "und", purpose: "information", observations: {}, tool: "user_reply", slots: { text: "yes" } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("readback_again");
    expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("providing an entity after readback is not submission consent", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.secondListenEnabled = false; s.utterance = null;
  b.liveConfig();
  try {
    b.sendText("Create a request for Press 4 noise.");
    await b.onMessage(dialogueCall("original", "request_action", "report_breakdown",
      { machine: "Press 4", issue: "noise" })); await settle(b);
    s.readbackPlayed = true;
    b.sendText("Press 4");
    await b.onMessage(dialogueCall("entity-not-consent", "provide_entity", undefined,
      { machine: "Press 4" })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("readback_again");
    expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a request carries the discussed machine and facts into a read-back, never a write", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.secondListenEnabled = false; s.utterance = null;
  b.liveConfig();
  try {
    b.sendText("Press 4 makes noise continuously for ten minutes.");
    await b.onMessage(call("discussion", "dialogue_turn", { act: "discuss_fault", confidence: .9,
      purpose: "information", reply_language: "en",
      observations: { description: "makes noise", onset: "ten minutes", pattern: "continuously" },
      slots: { machine: "Press 4" } })); await settle(b);
    expect(s.symptom?.machine).toBe("Hydraulic Press 4");
    b.sendText("Please create a request for that fault.");
    await b.onMessage(call("request", "dialogue_turn", { act: "request_action", confidence: .9,
      purpose: "information", reply_language: "en", reference: "fault", observations: {},
      tool: "report_breakdown", slots: { machine: "", issue: "" } })); await settle(b);
    // The discussed machine is carried, but only into a read-back: nothing is written before the worker confirms it.
    expect(s.clarification).toBeNull();
    expect(s.pending?.action).toMatchObject({ name: "report_breakdown", machineId: "MCH-004" });
    expect(s.pending?.action.issue).toContain("makes noise");
    expect(s.pending?.action.issue).toContain("ten minutes");
    expect(count(conn, "approvals")).toBe(0);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([undefined, "machine"] as const)(
  "a request with no fault reference (%s) after a fault discussion keeps the discussed issue instead of restarting", async reference => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.secondListenEnabled = false; s.utterance = null;
  b.liveConfig();
  try {
    b.sendText("Hydraulic press 4 mein zor se khatkhat ki awaaz aa rahi hai.");
    await b.onMessage(call("discussion", "dialogue_turn", { act: "discuss_fault", confidence: .9,
      purpose: "information", reply_language: "hi",
      observations: { description: "zor se khatkhat ki awaaz", onset: "aaj subah se" },
      slots: { machine: "Hydraulic press 4" } })); await settle(b);
    expect(s.symptom?.machine).toBe("Hydraulic Press 4");
    b.sendText("Thik hai, request bana do.");
    await b.onMessage(call("request", "dialogue_turn", { act: "request_action", confidence: .9,
      purpose: "information", reply_language: "hi", ...(reference ? { reference } : {}), observations: {},
      tool: "report_breakdown", slots: { machine: "", issue: "" } })); await settle(b);
    // Recorded on live voice: "request bana do" after the discussion asked "which machine?" again. The discussed
    // machine and fault go straight to a read-back; the worker's confirmation is still required before any write.
    // (The fake has no Hindi translator, so only the operation is checked here, not the spoken read-back.)
    expect(s.clarification).toBeNull();
    expect(live.toolResponses.at(-1)?.response.operation_status).toBe("readback");
    expect(s.replayable?.action).toMatchObject({ name: "report_breakdown", machineId: "MCH-004" });
    expect(s.replayable?.action.issue).toContain("khatkhat");
    expect(count(conn, "approvals")).toBe(0);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a different requested machine cannot silently inherit the discussed fault", async () => {
  const { b, c, s, conn } = makeBridge();
  c.cfg.secondListenEnabled = false; s.utterance = null;
  b.liveConfig();
  try {
    b.sendText("Press 4 makes noise.");
    await b.onMessage(call("discussion", "dialogue_turn", { act: "discuss_fault", confidence: .9,
      purpose: "information", reply_language: "en", observations: { description: "makes noise" },
      slots: { machine: "Press 4" } })); await settle(b);
    b.sendText("Create a request for Press 14.");
    await b.onMessage(call("request", "dialogue_turn", { act: "request_action", confidence: .9,
      purpose: "information", reply_language: "en", reference: "fault", observations: {},
      tool: "report_breakdown", slots: { machine: "Press 14", issue: "makes noise" } })); await settle(b);
    expect(s.clarification?.field).toBe("issue");
    expect(s.pending).toBeNull(); expect(count(conn, "approvals")).toBe(0);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("duplicate dialogue calls cannot replace a pending proposal for the same worker turn", async () => {
  const { b, s, live, conn } = makeBridge();
  b.liveConfig();
  try {
    b.sendText("Create a request for Press 4 noise.");
    const slots = { machine: "Press 4", issue: "noise" };
    await b.onMessage(dialogueCall("first-act", "request_action", "report_breakdown", slots)); await settle(b);
    const original = s.pending;
    expect(original).not.toBeNull();
    await b.onMessage(dialogueCall("duplicate-act", "request_action", "report_breakdown", slots)); await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "duplicate_turn", say: "" });
    expect(s.pending).toBe(original);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a typed machine correction preserves the original fault and requires a fresh full readback", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.secondListenEnabled = false; s.utterance = null;
  b.liveConfig();
  try {
    b.sendText("Create a request for Press 4 noise.");
    await b.onMessage(dialogueCall("original-request", "request_action", "report_breakdown",
      { machine: "Press 4", issue: "noise" })); await settle(b);
    expect(s.pending?.action.machineId).toBe("MCH-004");
    s.readbackPlayed = true;
    b.sendText("No, use Press 14 instead.");
    await b.onMessage(dialogueCall("correction", "correction", undefined, { machine: "Press 14" })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("readback");
    expect(s.pending?.action).toMatchObject({ machineId: "MCH-014", issue: "noise" });
    expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a forged correction cannot change the target, and a same-turn repair preserves the fault", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.secondListenEnabled = false; s.utterance = null;
  b.liveConfig();
  try {
    b.sendText("Create a request for Press 4 noise.");
    await b.onMessage(dialogueCall("original-request", "request_action", "report_breakdown",
      { machine: "Press 4", issue: "noise" })); await settle(b);
    s.readbackPlayed = true;
    b.sendText("Use Press 14 instead.");
    await b.onMessage(dialogueCall("forged-correction", "correction", undefined, { machine: "Lathe 13" })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    expect(s.pending?.action.machineId).toBe("MCH-004"); expect(s.readbackPlayed).toBe(false);
    await b.onMessage(dialogueCall("repaired-correction", "correction", undefined, { machine: "Press 14" })); await settle(b);
    expect(s.pending?.action).toMatchObject({ machineId: "MCH-014", issue: "noise" });
    expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["hi", "en", "mr"] as const)("unresolved identity advances without repeated prompts or selection (%s)", async language => {
  const { b, s, live, conn } = makeBridge();
  syntheticMotors(conn);
  const speak = async (text: string, args: Record<string, unknown>) => {
    b.sendText(text);
    await b.onMessage(call(text, "discuss_fault", { action: "observe", reply_language: language, ...args,
      turn: { kind: "follow_up", purpose: "information", reference: "machine", observations: {} } }));
    await settle(b);
    return String(live.toolResponses.at(-1)!.response.say);
  };
  try {
    const first = await speak("मोटर पांच से बहुत आवाजें आ रही है।", { machine: "मोटर पांच" });
    expect(s.symptom?.machineChoices).toEqual(["Drive Motor 3", "Drive Motor 8", "Drive Motor 13"]);
    expect(first).toContain("Drive Motor three");
    const second = await speak("नहीं पता।", { machine_relation: "unknown" });
    expect(s.symptom?.machineHelp).toBe("list");
    const third = await speak("नहीं पता मुझे।", { machine_relation: "unknown" });
    expect(s.symptom?.machineHelp).toBe("supervisor");
    const fourth = await speak("नहीं पता मुझे।", {});
    expect(new Set([first, second, third, fourth]).size).toBe(4);
    expect(s.symptom?.machine).toBeUndefined(); expect(s.pending).toBeNull(); expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0);
    expect(snapshot(s).symptom?.machineHelp).toBe(s.symptom?.machineHelp);
  } finally { b.close(); conn.close(); }
});

test("missing registered category is stated rather than inventing alternatives", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("मोटर पांच से बहुत आवाजें आ रही है।");
    await b.onMessage(call("no-motors", "discuss_fault", { machine: "मोटर पांच", reply_language: "hi",
      action: "observe", turn: { kind: "observation", purpose: "information", observations: { description: "बहुत आवाजें आ रही है" } } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toContain("मोटर का कोई दर्ज नाम नहीं मिला");
    expect(s.symptom?.machineChoices).toEqual([]); expect(s.symptom?.machine).toBeUndefined();
    expect(live.toolResponses.at(-1)?.response.say).toContain("लिस्ट");
  } finally { b.close(); conn.close(); }
});

test.each([false, true])("AUDIO a spoken generic motor with an observation asks which motor, never an interpretation failure (second listen %s)", async hinted => {
  const { b, c, s, live, conn } = makeBridge(new MockSecondListener({ fn: () => result({ machineId: "MCH-012", confidence: .9 }) }));
  syntheticMotors(conn);
  c.cfg.secondListenEnabled = hinted; s.requireAudioEvidence = true; s.utterance = null;
  try {
    await nativeWorker(b, "मोटर पार्ट से बहुत आवाज आ रही है।");
    await b.onMessage(call("generic-motor", "discuss_fault", { action: "observe", symptom_type: "sound", machine: "मोटर",
      machine_relation: "confirm", reply_language: "hi",
      turn: { kind: "observation", purpose: "information", observations: { description: "बहुत आवाज आ रही है" } } })); await settle(b);
    const response = live.toolResponses.at(-1)!.response;
    expect(response.status).toBe("clarify");
    expect(String(response.say)).not.toContain(voiceIntentFailure("hi"));
    expect(s.symptom).toMatchObject({ phase: "machine", noise: true, description: "बहुत आवाज आ रही है" });
    expect(s.symptom?.machine).toBeUndefined();
    if (hinted) {
      expect(s.symptom?.machineCandidate).toBe("Air Compressor 12");
      expect(response.say).toContain("Air Compressor twelve");
    } else {
      expect(s.symptom?.machineChoices).toEqual(["Drive Motor 3", "Drive Motor 8", "Drive Motor 13", "Drive Motor 18"]);
      expect(response.say).toContain("Drive Motor");
    }
    expect(s.pending).toBeNull(); expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("AUDIO a rejected first plan leaves no half-created discussion, the retry drops the invented name, and the next greeting is normal", async () => {
  const { b, s, live, conn } = makeBridge();
  s.requireAudioEvidence = true; s.utterance = null;
  const invented = { action: "observe", symptom_type: "sound", machine: "Press 99", reply_language: "hi",
    turn: { kind: "observation", purpose: "information", observations: { description: "बहुत आवाज आ रही है" } } };
  try {
    await nativeWorker(b, "मोटर पार्ट से बहुत आवाज आ रही है।");
    await b.onMessage(call("invented-first", "discuss_fault", invented)); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    expect(s.symptom).toBeUndefined();
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("invented-repair", "discuss_fault", invented)); await settle(b);
    // On the retry the invented name is dropped; the fault the worker described continues without any machine.
    expect(live.toolResponses.at(-1)?.response.status).not.toMatch(/error|repair_required/);
    expect(s.symptom?.machine).toBeUndefined(); expect(s.symptom?.unresolvedMachine).toBeUndefined();
    await b.onMessage(content({ turnComplete: true }));
    await nativeWorker(b, "Hello.");
    await b.onMessage(call("greeting", "converse", { topic: "greeting", reply_language: "en",
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "conversation",
      say: renderOperationalReply({ kind: "greeting" }, "en") });
    // The greeting does not erase the fault already described, and no invented machine ever entered it.
    expect(s.symptom?.machine).toBeUndefined(); expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["unknown", "mention"])("AUDIO the live motor-parts plan with 'unknown' timing placeholders is a fault discussion, not a failure (%s)", async relation => {
  const { b, s, live, conn } = makeBridge();
  s.requireAudioEvidence = true; s.utterance = null;
  try {
    await nativeWorker(b, "मोटर पार्ट से बहुत आवाज आ रही है।");
    await b.onMessage(call("live-plan", "discuss_fault", { action: "observe", symptom_type: "sound", machine: "मोटर पार्ट",
      machine_relation: relation, task_relation: "new_fault", reply_language: "hi", turn: { kind: "observation", purpose: "information",
        observations: { description: "बहुत आवाज आ रही है", onset: "unknown", pattern: "unknown" } } })); await settle(b);
    const response = live.toolResponses.at(-1)!.response;
    expect(response.status).toBe("clarify");
    expect(s.symptom).toMatchObject({ phase: "machine", noise: true, description: "बहुत आवाज आ रही है" });
    expect(s.symptom?.onset).toBeUndefined(); expect(s.symptom?.pattern).toBeUndefined();
    expect(String(response.say)).not.toMatch(/unknown/i);
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([
  ["बहुत आवाज़ आ रही है।", "clarify"],
  ["घरघर आवाज़ आ रही है", "repair_required"],
])("AUDIO observation quote %s tolerates nukta/danda variance only when its words were spoken", async (quote, status) => {
  const { b, s, live, conn } = makeBridge();
  s.requireAudioEvidence = true; s.utterance = null;
  try {
    await nativeWorker(b, "मोटर पार्ट से बहुत आवाज आ रही है");
    await b.onMessage(call("variant-quote", "discuss_fault", { action: "observe", symptom_type: "sound", reply_language: "hi",
      turn: { kind: "observation", purpose: "information", observations: { description: quote } } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe(status);
    expect(s.symptom?.description).toBe(status === "clarify" ? quote : undefined);
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([
  ["hi", "नहीं, मोटर पांच।", { machine: "नहीं, मोटर पांच", machine_relation: "mention" }],
  ["hi", "नहीं, मोटर पांच।", { machine: "मोटर पांच", machine_relation: "reject" }],
  ["hi", "नहीं, मोटर पांच।", { machine: "motor 5", machine_relation: "reject" }],
  ["hi", "नहीं, मोटर पांच।", { machine: "मोटर 5", machine_relation: "not_present" }],
  ["en", "No, motor five.", { machine: "No, motor five", machine_relation: "mention" }],
] as const)("AUDIO (%s) '%s' rejects the offered Grinder 5 and asks which machine the motor belongs to (%o)", async (language, reply, plan) => {
  const { b, c, s, live, conn } = makeBridge(new MockSecondListener({ fn: () => result({ machineId: "MCH-005", confidence: .9 }) }));
  c.cfg.secondListenEnabled = true; s.requireAudioEvidence = true; s.utterance = null;
  try {
    await nativeWorker(b, "मोटर पार्ट से बहुत आवाज आ रही है।");
    await b.onMessage(call("motor-parts", "discuss_fault", { action: "observe", symptom_type: "sound", machine: "motor",
      machine_relation: "mention", reply_language: "hi",
      turn: { kind: "observation", purpose: "information", observations: { description: "बहुत आवाज आ रही है" } } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toContain("क्या Grinder five की बात कर रहे हैं?");
    expect(s.symptom?.machineCandidate).toBe("Grinder 5");
    await b.onMessage(content({ turnComplete: true }));
    await nativeWorker(b, reply);
    await b.onMessage(call("no-motor-five", "discuss_fault", { action: "observe", symptom_type: "sound", reply_language: language, ...plan,
      turn: { kind: "follow_up", purpose: "information", reference: "machine", observations: {} } })); await settle(b);
    const response = live.toolResponses.at(-1)!.response, say = String(response.say);
    expect(response.status).toBe("clarify");
    expect(say).not.toContain(voiceIntentFailure(language));
    expect(say).toMatch(language === "hi" ? /^ठीक है, Grinder five नहीं।/ : /^Okay, not Grinder five\./);
    expect(say).not.toMatch(/नहीं, मोटर|"no,/iu);
    expect(say).toContain(language === "hi" ? "यह मोटर किस मशीन में लगी है?" : "Which machine is this motor part of?");
    expect(say).not.toContain(language === "hi" ? "क्या Grinder five" : "Do you mean Grinder five");
    expect(s.symptom).toMatchObject({ phase: "machine", unresolvedMachine: reply.replace(/^(?:नहीं|No),\s*|[.।]$/gu, ""),
      rejectedMachines: ["Grinder 5"], description: "बहुत आवाज आ रही है" });
    expect(s.symptom?.machineCandidate).toBeUndefined(); expect(s.symptom?.machine).toBeUndefined();
    expect(snapshot(s).symptom?.rejectedMachines).toEqual(["Grinder 5"]);
    expect(s.pending).toBeNull(); expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("equipment spans drop yes/no words and match the worker's words across script and spoken numbers", () => {
  expect(equipmentSpan("नहीं, मोटर पांच।")).toEqual({ span: "मोटर पांच", leadingNegation: true, trailingNegation: false });
  expect(equipmentSpan("No, motor five")).toMatchObject({ span: "motor five", leadingNegation: true });
  expect(turnSpan("नहीं, मोटर पांच।", "motor 5")).toBe("मोटर पांच");
  expect(turnSpan("नहीं, मोटर पाँच", "मोटर paanch")).toBe("मोटर पाँच");
  expect(turnSpan("मोटर पार्ट से बहुत आवाज आ रही है।", "Motor Part")).toBe("मोटर पार्ट");
  expect(turnSpan("मोटर पार्ट से बहुत आवाज आ रही है।", "Grinder 5")).toBeUndefined();
  expect(genericEquipment("मोटर पार्ट")).toBe(true); expect(genericEquipment("मोटर पांच")).toBe(false);
});

test.each(["कंप्रेसर 12 है।", "Compressor 12 hai."])("a named pending-machine answer survives an omitted plan name (%s)", async text => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("Motor 5 makes noise");
    await b.onMessage(call("unknown-first", "discuss_fault", { machine: "Motor 5", action: "observe",
      turn: { kind: "observation", purpose: "information", observations: { description: "noise" } } })); await settle(b);
    b.sendText(text);
    await b.onMessage(call("named-answer", "discuss_fault", { action: "observe", machine_relation: "confirm",
      turn: { kind: "follow_up", purpose: "information", reference: "machine", observations: {} } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(s.symptom).toMatchObject({ machine: "Air Compressor 12", description: "noise", phase: "onset" });
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["confirm", "reject"] as const)("a bare number produces one actual candidate, then explicit %s", async relation => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("Motor 5 makes noise");
    await b.onMessage(call("unknown", "discuss_fault", { machine: "Motor 5", action: "observe",
      turn: { kind: "observation", purpose: "information", observations: { description: "noise" } } })); await settle(b);
    b.sendText("सर 12 है क्या?");
    await b.onMessage(call("number", "discuss_fault", { action: "observe", machine: "12", reply_language: "hi",
      turn: { kind: "question", purpose: "information", reference: "machine", observations: {} } })); await settle(b);
    expect(s.symptom?.machineCandidate).toBe("Air Compressor 12");
    expect(s.symptom?.machine).toBeUndefined();
    expect(live.toolResponses.at(-1)?.response.say).toContain("Air Compressor twelve");
    b.sendText(relation === "confirm" ? "हाँ" : "नहीं");
    await b.onMessage(call("choice", "discuss_fault", { action: "observe", machine_relation: relation,
      turn: { kind: "follow_up", purpose: "information", reference: "machine", observations: {} } })); await settle(b);
    expect(s.symptom?.machine).toBe(relation === "confirm" ? "Air Compressor 12" : undefined);
    expect(s.pending).toBeNull(); expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["candidate", "none", "timeout", "disabled"] as const)("audio second listen is a bounded suggestion only (%s)", async outcome => {
  const listener = new MockSecondListener({ delayS: outcome === "timeout" ? .05 : 0,
    fn: () => result({ machineId: outcome === "none" ? null : "MCH-012", confidence: .9, transcript: "private clip words" }) });
  const { b, c, s, live, conn } = makeBridge(listener);
  c.cfg.secondListenEnabled = outcome !== "disabled"; c.cfg.secondListenTimeoutS = .005;
  c.cfg.secondListenHintDiagnosticsEnabled = true; s.utterance = null;
  try {
    await nativeWorker(b, "Motor 5 makes noise");
    await b.onMessage(call("garbled-audio", "discuss_fault", { action: "observe", machine: "Motor 5",
      turn: { kind: "observation", purpose: "information", observations: { description: "noise" } } })); await settle(b);
    expect(s.symptom?.machine).toBeUndefined();
    expect(s.symptom?.machineCandidate).toBe(outcome === "candidate" ? "Air Compressor 12" : undefined);
    if (outcome === "candidate") expect(live.toolResponses.at(-1)?.response.say).toContain("Do you mean Air Compressor twelve");
    const row = conn.prepare("SELECT payload FROM audit WHERE kind='second_listen_hint' ORDER BY id DESC LIMIT 1").get();
    expect(JSON.parse(String(row?.payload))).toEqual({ status: outcome === "candidate" ? "ok" : outcome === "disabled" ? "not_started" : outcome,
      candidate_offered: outcome === "candidate" });
    expect(JSON.stringify(row)).not.toContain("private clip words");
    expect(s.utterance).toBeNull(); expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a confirmed discussion hint cannot supply the next write's clip or independent vote", async () => {
  const listener = new MockSecondListener({ fn: () => result({ machineId: "MCH-012", confidence: .9 }) });
  const { b, c, s, conn } = makeBridge(listener);
  s.utterance = null;
  try {
    await nativeWorker(b, "Motor 5 makes noise");
    await b.onMessage(call("hint", "discuss_fault", { action: "observe", machine: "Motor 5",
      turn: { kind: "observation", purpose: "information", observations: { description: "noise" } } })); await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    await nativeWorker(b, "हाँ");
    await b.onMessage(call("identify-only", "discuss_fault", { action: "observe", machine_relation: "confirm",
      turn: { kind: "follow_up", purpose: "information", reference: "machine", observations: {} } })); await settle(b);
    expect(s.symptom?.machine).toBe("Air Compressor 12"); expect(s.utterance).toBeNull();
    const noClip = await c.propose(s, "report_breakdown", { machine: "Air Compressor 12", issue: "synthetic rattling" });
    expect(noClip.status).not.toBe("executed"); expect(s.pending?.check).toBe("unverified");
    expect(["unclear", "ignored_early"]).toContain((await c.handleReply(s, "yes")).status);
    expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
    c.invalidate(s, "test_new_proposal");
    const before = listener.calls;
    listener.opts.fn = () => result({ machineId: "MCH-002", confidence: .9 });
    await nativeWorker(b, "Report a synthetic rattling breakdown for Air Compressor 12");
    const split = await c.propose(s, "report_breakdown", { machine: "Air Compressor 12", issue: "synthetic rattling" });
    expect(listener.calls).toBeGreaterThan(before);
    expect(split.status).toBe("clarify"); expect(s.pending).toBeNull(); expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("exhausted semantic repair uses the pending phase and second-listen hint, not a generic dead end", async () => {
  const { b, c, s, live, conn } = makeBridge(new MockSecondListener({ fn: () => result({ machineId: "MCH-012", confidence: .9 }) }));
  s.utterance = null; c.cfg.secondListenEnabled = false;
  try {
    b.sendText("Motor 5 makes noise");
    await b.onMessage(call("start-fault", "discuss_fault", { action: "observe", machine: "Motor 5",
      turn: { kind: "observation", purpose: "information", observations: { description: "noise" } } })); await settle(b);
    c.cfg.secondListenEnabled = true;
    await nativeWorker(b, "सर 12 है क्या?");
    const invalid = { action: "observe", turn: { kind: "follow_up", purpose: "information", observations: { description: "invented" } } };
    await b.onMessage(call("bad-first", "discuss_fault", invalid)); await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("bad-repair", "discuss_fault", invalid)); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("error");
    expect(live.toolResponses.at(-1)?.response.say).toContain("Air Compressor twelve");
    expect(s.symptom?.machine).toBeUndefined(); expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("an unclear read can offer second hearing and read only after explicit candidate confirmation", async () => {
  const { b, c, s, live, conn } = makeBridge(new MockSecondListener({ fn: () => result({ machineId: "MCH-012", confidence: .9 }) }));
  const read = vi.fn(async () => ({ kind: "cmms" as const, title: "asset", subject: "Air Compressor 12", headline: "Recorded label", fields: [], rows: [] }));
  c.executor.cmmsRead = read; s.utterance = null;
  try {
    await nativeWorker(b, "सर 12 है क्या?");
    await b.onMessage(call("unclear-read", "query_assets", { intent: "lookup", name: "Unregistered 12",
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toContain("Air Compressor twelve");
    expect(read).not.toHaveBeenCalled();
    expect(s.clarification?.candidate).toMatchObject({ label: "Air Compressor 12", source: "second_listen" });
    b.sendText("Yes");
    await b.onMessage(call("accept-read-candidate", "clarify_request", { text: "Yes" })); await settle(b);
    expect(read).toHaveBeenCalledExactlyOnceWith({ operation: "asset_details", machineId: "MCH-012", includeRecordId: false });
    expect(s.pending).toBeNull(); expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("unapproved second-listen IDs and disabled hint diagnostics never leak into the reply", async () => {
  const { b, s, conn } = makeBridge(new MockSecondListener({ fn: () => result({ machineId: "FOREIGN-ASSET", confidence: .99 }) }));
  s.utterance = null;
  try {
    await nativeWorker(b, "Motor 5 makes noise");
    await b.onMessage(call("foreign-hint", "discuss_fault", { machine: "Motor 5", action: "observe",
      turn: { kind: "observation", purpose: "information", observations: { description: "noise" } } })); await settle(b);
    expect(s.symptom?.machineCandidate).toBeUndefined(); expect(s.symptom?.machine).toBeUndefined();
    expect(conn.prepare("SELECT count(*) AS n FROM audit WHERE kind='second_listen_hint'").get()?.n).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a wrong recovery transcription discards buffered native audio instead of playing a guessed answer", async () => {
  const { b, s, sent, conn } = makeBridge();
  try {
    b.sendText("noise");
    const invalid = { action: "observe", turn: { kind: "observation", purpose: "information", observations: { description: "invented" } } };
    await b.onMessage(call("bad-one", "discuss_fault", invalid)); await settle(b);
    await b.onMessage(call("bad-two", "discuss_fault", invalid)); await settle(b);
    await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
      outputTranscription: { text: "Invented plant answer and approval." }, turnComplete: true }));
    expect(sent.filter(([kind]) => kind === "audio")).toEqual([]);
    expect(sent).toContainEqual(["event", expect.objectContaining({ type: "turn_complete", final: true, output: "recovery_error" })]);
    b.onPlaybackDone(); expect(s.readbackPlayed).toBe(false); expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test.each([
  ["चार नंबर वाला प्रेस लोड के टाइम खरखर करता है। मुझे नहीं पता क्या हुआ।",
    { description: "खरखर करता है", onset: "लोड के टाइम" }],
  ["अभी 5 मिनट पहले शुरू हुआ। अब आवाज लगातार आ रही है, रुक-रुक कर नहीं।",
    { description: "आवाज लगातार आ रही है", onset: "5 मिनट पहले शुरू हुआ", pattern: "रुक-रुक कर नहीं" }],
])("AUDIO same-input repair retains the verified original spans after Live completion: %s", async (text, observations) => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.voicePlanDiagnosticsEnabled = true; s.utterance = null;
  try {
    await nativeWorker(b, String(text));
    await b.onMessage(call("bad-audio-plan", "discuss_fault", { action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "UNRECORDED_SYNTHETIC_TEXT" } } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("same-audio-repaired", "discuss_fault", { action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(s.symptom).toMatchObject(observations as object);
    const rows = conn.prepare("SELECT payload FROM audit WHERE kind='voice_plan_diagnostics' ORDER BY id").all()
      .map(row => JSON.parse(String(row.payload)));
    expect(rows).toHaveLength(2);
    expect(rows[1].input).toEqual(rows[0].input);
    expect(rows[1].input.length).toBe(String(text).length);
    expect(rows[1].input_context).toMatchObject({ mode: "audio", from_repair_snapshot: true });
    expect(live.textIn).toEqual([]);
    expect(s.pending).toBeNull(); expect(s.utterance).toBeNull(); expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0); expect(count(conn, "approvals")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("both failed AUDIO plans expose redacted diagnostic traces without admitting stale correction observations", async () => {
  const { b, c, s, live, sent, conn } = makeBridge();
  c.cfg.voicePlanDiagnosticsEnabled = true; s.utterance = null;
  const text = "हां, हाइड्रोलिक प्रेस 4 की बात कर रहा हूं, दूसरी मशीन नहीं।";
  const wrong = { action: "observe", symptom_type: "sound", api_key: "never-log-this-key", actor_id: "private-actor",
    turn: { kind: "correction", purpose: "information", observations: { description: "खरखर करता है", onset: "लोड के टाइम" } } };
  try {
    await nativeWorker(b, text);
    await b.onMessage(call("first-stale-quotes", "discuss_fault", wrong)); await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("retry-stale-quotes", "discuss_fault", wrong)); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("error");
    const traces = sent.map(([, value]) => value as Record<string, unknown>).filter(value => value.status === "validation_failed");
    expect(traces).toHaveLength(2);
    for (const trace of traces) expect(trace).toMatchObject({ trace: { notes: {
      voice_plan: { input: { length: text.length } },
      voice_plan_validation: { validation_failure: "Observations must quote this worker turn exactly." },
    } } });
    expect(JSON.stringify(traces)).not.toContain(text);
    expect(JSON.stringify(traces)).not.toMatch(/never-log-this-key|private-actor|खरखर करता है|लोड के टाइम/);
    expect(s.symptom).toBeUndefined(); expect(s.pending).toBeNull();
    expect(live.textIn).toEqual([]);
  } finally { b.close(); conn.close(); }
});

test.each(["audio", "transcription", "text"] as const)("a new %s input invalidates the read-only repair snapshot", async mode => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.voicePlanDiagnosticsEnabled = true; s.utterance = null;
  const wrong = { action: "observe", symptom_type: "sound",
    turn: { kind: "observation", purpose: "information", observations: { description: "UNRECORDED_SYNTHETIC_TEXT" } } };
  try {
    await nativeWorker(b, "Press 4 makes rattling");
    await b.onMessage(call("old-plan", "discuss_fault", wrong)); await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    if (mode === "audio") await nativeWorker(b, "Press 14 has a leak");
    else if (mode === "transcription") await b.onMessage(content({ inputTranscription: { text: "Press 14 has a leak", finished: true } }));
    else b.sendText("Press 14 has a leak");
    await b.onMessage(call("must-not-reuse-old-words", "discuss_fault", { action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "rattling" } } })); await settle(b);
    expect(["repair_required", "error"]).toContain(live.toolResponses.at(-1)?.response.status);
    const row = conn.prepare("SELECT payload FROM audit WHERE kind='voice_plan_validation' ORDER BY id DESC LIMIT 1").get();
    expect(JSON.parse(String(row?.payload)).validation_failure).toBe("Observations must quote this worker turn exactly.");
    expect(s.symptom).toBeUndefined(); expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([[false, "development", "local"], [true, "production", "local"], [true, "development", "cloud-run"]] as const)(
  "failed-plan traces remain disabled outside the local opt-in: %s/%s/%s", async (enabled, environment, deployment) => {
    const { b, c, sent, conn } = makeBridge();
    c.cfg.voicePlanDiagnosticsEnabled = enabled; c.cfg.environment = environment; c.cfg.deploymentMode = deployment;
    try {
      b.sendText("rattling");
      const wrong = { action: "observe", symptom_type: "sound",
        turn: { kind: "observation", purpose: "information", observations: { description: "not heard" } } };
      await b.onMessage(call("off-first", "discuss_fault", wrong)); await settle(b);
      await b.onMessage(call("off-second", "discuss_fault", wrong)); await settle(b);
      expect(sent.map(([, value]) => value)).not.toContainEqual(expect.objectContaining({ status: "validation_failed" }));
      expect(conn.prepare("SELECT count(*) n FROM audit WHERE kind IN ('voice_plan_diagnostics','voice_plan_validation')").get()?.n).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test.each(["success", "exhausted", "cancel", "interrupted"] as const)(
  "the AUDIO repair snapshot ends after %s without restoring old speech authority", async outcome => {
    const { b, c, s, live, conn } = makeBridge();
    c.cfg.voicePlanDiagnosticsEnabled = true; s.utterance = null;
    const plan = (description: string) => ({ action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description } } });
    try {
      await nativeWorker(b, "Press 4 makes rattling");
      const originalAudio = s.utterance;
      await b.onMessage(call("pending-repair", "discuss_fault", plan("not heard"))); await settle(b);
      expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
      await b.onMessage(content({ turnComplete: true }));
      if (outcome === "success" || outcome === "exhausted") {
        await b.onMessage(call("finish-repair", "discuss_fault", plan(outcome === "success" ? "rattling" : "not heard"))); await settle(b);
      } else if (outcome === "cancel") {
        await b.onMessage(Object.assign(new LiveServerMessage(), { toolCallCancellation: { ids: ["pending-repair"] } }));
      } else await b.onMessage(content({ interrupted: true }));
      await b.onMessage(content({ turnComplete: true }));
      await b.onMessage(call("cannot-resurrect-words", "discuss_fault", plan("rattling"))); await settle(b);
      const row = conn.prepare("SELECT payload FROM audit WHERE kind='voice_plan_diagnostics' ORDER BY id DESC LIMIT 1").get();
      expect(JSON.parse(String(row?.payload))).toMatchObject({ input: { length: 0 },
        input_context: { from_repair_snapshot: false } });
      expect(s.pending).toBeNull();
      expect(s.utterance).toBe(outcome === "success" ? null : originalAudio);
      expect(s.readbackPlayed).toBe(false);
      expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test("AUDIO omitted count scope repairs into four scoped press names, not twenty assets", async () => {
  const { b, s, live, conn } = makeBridge();
  s.utterance = null;
  const question = "प्रेस के कितने नाम हैं?";
  const turn = { kind: "question", purpose: "information" };
  try {
    await nativeWorker(b, question);
    await b.onMessage(call("missing-count-scope", "query_assets", { question, intent: "count", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("scoped-count", "query_assets", { question, intent: "count", count_scope: "group", group: "press", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toBe("four listed presses.");
    await nativeWorker(b, "How many registered asset names overall?");
    await b.onMessage(call("explicit-all", "query_assets", { question: "How many registered asset names overall?",
      intent: "count", count_scope: "all_assets", turn })); await settle(b);
    expect(String(live.toolResponses.at(-1)?.response.say)).toContain("twenty");
    expect(String(live.toolResponses.at(-1)?.response.say)).toContain("listed");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([{ count_scope: "group" }, { count_scope: "group", group: "   " },
  { count_scope: "all_assets", group: "press" }, { count_scope: "invented" }])(
  "semantic count scope rejects missing/inconsistent groups: %j", args => {
    expect(() => assetQueryFocus("Count the requested records", { intent: "count", turn: { kind: "question", purpose: "information" }, ...args }))
      .toThrow(/scope|Group counts/);
    expect(assetQueryFocus("legacy count", { intent: "count" })).toEqual({ kind: "all", count: true });
    expect(assetQueryFocus("non-count list", { intent: "list", turn: { kind: "question", purpose: "information" } }))
      .toEqual({ kind: "all", count: false });
    expect(assetQueryFocus("qualified group", { intent: "count", count_scope: "group", group: "electric press",
      turn: { kind: "question", purpose: "information" } })).toEqual({ kind: "category", category: undefined, ask: "electric press", count: true });
  });
test("a corrected Hinglish preview is unsubmitted and cannot become a request from an acknowledgment", async () => {
  const listener = new MockSecondListener();
  const { b, s, live, sent, conn } = makeBridge(listener);
  const text = "Bas ek unsubmitted request ka preview dikha do: Press 4, rattling noise, medium priority. Engineer ko bhejna abhi nahi.";
  const turn = { kind: "preview_request", purpose: "information", operation: "preview_request" };
  try {
    b.sendText(text);
    s.requireAudioEvidence = true; s.addUtterance(pcm(.5, .2));
    await b.onMessage(content({ inputTranscription: { text, finished: true } }));
    await b.onMessage(call("wrong-delete", "converse", { topic: "unsupported_operation", operation: "delete_work_order", turn }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    await b.onMessage(call("draft-only", "preview_request", { action: "show", machine: "Press 4", issue: "rattling noise",
      priority: "MEDIUM", priority_quote: "medium priority", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "preview" });
    expect(String(live.toolResponses.at(-1)?.response.say)).toContain("Unsubmitted preview only; not confirmable");
    expect(sent.map(([, value]) => value)).toContainEqual(expect.objectContaining({ type: "request_preview",
      submitted: false, confirmable: false, executable: false, pending: false,
      draft: { machine: "Hydraulic Press 4", issue: "rattling noise", priority: "MEDIUM" } }));
    expect(s.utterance).toBeNull();
    b.onPlaybackDone(); b.sendText("Haan, theek hai.");
    await b.onMessage(call("not-submission-consent", "user_reply", { text: "Haan, theek hai.",
      turn: { kind: "follow_up", purpose: "information" } })); await settle(b);
    expect(s.pending).toBeNull(); expect(s.clarification).toBeNull(); expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0); expect(count(conn, "approvals")).toBe(0);
    const proposal = { machine: "Press 4", issue: "synthetic flutter",
      turn: { kind: "create_request", purpose: "information" } };
    b.sendText("Create a request for Press 4, synthetic flutter."); s.requireAudioEvidence = true;
    await b.onMessage(call("no-preview-hearing", "report_breakdown", proposal)); await settle(b);
    expect(s.pending?.check).toBe("unverified"); expect(s.pending?.steps[0].challenge?.kind).toBe("machine");
    expect(s.readbackPlayed).toBe(false); expect(listener.calls).toBe(0);
    b.sendText("Create a request for Press 4, synthetic flutter."); s.requireAudioEvidence = true; s.addUtterance(pcm(.5, .2));
    await b.onMessage(call("fresh-proposal", "report_breakdown", proposal)); await settle(b);
    expect(s.pending?.action.name).toBe("report_breakdown"); expect(s.readbackPlayed).toBe(false);
    expect(s.pending?.action.issue).toBe("synthetic flutter"); expect(listener.calls).toBe(1);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("preview shorthand acknowledgment only identifies its scoped draft candidate", async () => {
  const { b, s, live, conn } = makeBridge();
  const turn = { kind: "preview_request", purpose: "information", operation: "preview_request" };
  try {
    conn.prepare("DELETE FROM aliases WHERE kind='machine' AND record_id='MCH-004'").run(); bumpDataVersion(conn);
    b.sendText("press 4, rattling");
    await b.onMessage(call("preview-short", "preview_request", { action: "show", machine: "press 4", issue: "rattling", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toBe("Do you mean Hydraulic Press four?");
    b.onPlaybackDone(); b.sendText("yes");
    await b.onMessage(call("identity-only", "preview_request", { action: "confirm_machine", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status, JSON.stringify(live.toolResponses.at(-1)?.response)).toBe("preview");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
    s.user = "other-actor"; b.sendText("show the draft");
    await b.onMessage(call("stale-owner", "preview_request", { action: "show", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(String(live.toolResponses.at(-1)?.response.say)).not.toContain("rattling");
  } finally { b.close(); conn.close(); }
});

test("context preview retains quoted fault slots, supports explicit priority removal and isolates a different machine", async () => {
  const { b, s, live, sent, conn } = makeBridge();
  const preview = { kind: "preview_request", purpose: "information", operation: "preview_request" };
  try {
    b.sendText("Press 4 ki khadkhad do minute se lagatar hai");
    await b.onMessage(call("observations", "discuss_fault", { action: "observe", machine: "Press 4", symptom_type: "sound",
      machine_relation: "mention", turn: { kind: "observation", purpose: "information",
        observations: { description: "khadkhad", onset: "do minute se", pattern: "lagatar" } } })); await settle(b);
    b.sendText("Sirf iska preview, medium priority. Submit nahi.");
    await b.onMessage(call("context-preview", "preview_request", { action: "show", priority: "MEDIUM", priority_relation: "set",
      priority_quote: "medium priority", turn: { ...preview, reference: "machine" } })); await settle(b);
    expect(sent.map(([, value]) => value)).toContainEqual(expect.objectContaining({ type: "request_preview",
      draft: { machine: "Hydraulic Press 4", issue: "khadkhad; do minute se; lagatar", priority: "MEDIUM" } }));
    b.sendText("medium priority mat rakho");
    await b.onMessage(call("remove-priority", "preview_request", { action: "show", priority: "MEDIUM", priority_relation: "remove",
      priority_quote: "medium priority mat rakho", turn: { ...preview, kind: "correction" } })); await settle(b);
    const frame = sent.map(([, value]) => value).filter(value => (value as { type?: string }).type === "request_preview").at(-1);
    expect(frame).toMatchObject({ draft: { issue: "khadkhad; do minute se; lagatar" } });
    expect(frame).not.toHaveProperty("draft.priority");
    b.sendText("Drive Motor 3 ka preview");
    await b.onMessage(call("different-preview", "preview_request", { action: "show", machine: "Drive Motor 3", turn: preview })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(s.pending).toBeNull(); expect(s.readbackPlayed).toBe(false); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("Live tool-call completion after PCM begins is not a final app turn marker", async () => {
  const { b, live, sent, conn } = makeBridge();
  try {
    b.sendText("Hello");
    const args = { topic: "greeting", turn: { kind: "question", purpose: "information" } };
    await b.onMessage(call("greeting", "converse", args)); await settle(b);
    const output = () => b.onMessage(content({ outputTranscription: { text: String(live.toolResponses.at(-1)?.response.say) },
      modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] } }));
    await output();
    const intermediate = call("continued-tool", "converse", args); intermediate.serverContent = { turnComplete: true };
    await b.onMessage(intermediate); await settle(b);
    expect(sent.filter(([, value]) => (value as { type?: string }).type === "turn_complete")).toHaveLength(0);
    await output(); await b.onMessage(content({ turnComplete: true }));
    expect(sent.map(([, value]) => value)).toContainEqual({ type: "turn_complete", final: true, output: "audio" });
    expect(sent.filter(([, value]) => (value as { type?: string }).type === "turn_complete")).toHaveLength(1);
  } finally { b.close(); conn.close(); }
});

test("preview fields reject translations and mismatched priorities without poisoning the corrected input", async () => {
  const { b, s, live, conn } = makeBridge();
  const turn = { kind: "correction", purpose: "information", operation: "preview_request" };
  try {
    b.sendText("Arre delete nahi bola! Sirf draft preview chahiye, submit nahi. Press 4 ki khadkhad, medium priority.");
    await b.onMessage(call("invented-preview", "preview_request", { action: "show", machine: "Press 4", issue: "rattling", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    await b.onMessage(call("quoted-preview", "preview_request", { action: "show", machine: "Press 4", issue: "khadkhad",
      priority: "MEDIUM", priority_quote: "medium priority", turn })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("preview");
    b.sendText("medium priority");
    await b.onMessage(call("wrong-priority", "preview_request", { action: "show", priority: "HIGH", priority_quote: "medium priority", turn }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("opt-in diagnostics preserve selected enum/spans without raw private fields or production logging", async () => {
  const { b, c, live, conn } = makeBridge();
  try {
    c.cfg.voicePlanDiagnosticsEnabled = true;
    b.sendText("Press 4 makes khadkhad");
    await b.onMessage(call("diagnostic-plan", "discuss_fault", { text: "Press 4 makes khadkhad", machine: "Press 4",
      action: "observe", symptom_type: "sound", api_key: "never-log-this-credential",
      turn: { kind: "observation", purpose: "information", observations: { description: "private invented document content" } } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    const rows = conn.prepare("SELECT payload FROM audit WHERE kind IN ('voice_plan_diagnostics','voice_plan_validation')").all();
    const text = JSON.stringify(rows);
    expect(rows).toHaveLength(2);
    expect(text).toContain("Observations must quote this worker turn exactly.");
    expect(JSON.parse(String(rows[0].payload)).selected.machine.current_span).toBe(0);
    expect(JSON.parse(String(rows[1].payload)).selected.turn.observations.description.current_span).toBe(-1);
    expect(text).not.toContain("never-log-this-credential");
    expect(text).not.toContain("private invented document content");
    c.cfg.environment = "production"; b.sendText("Hello");
    await b.onMessage(call("production-plan", "converse", { topic: "greeting", turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(conn.prepare("SELECT count(*) AS n FROM audit WHERE kind IN ('voice_plan_diagnostics','voice_plan_validation')").get()?.n).toBe(2);
  } finally { b.close(); conn.close(); }
});

test("handled interpretation recovery uses the same Live voice, buffered until verified, never readback authority", async () => {
  const { b, s, live, sent, conn } = makeBridge();
  const invalid = { action: "observe", symptom_type: "sound",
    turn: { kind: "observation", purpose: "information", observations: { description: "invented" } } };
  try {
    b.sendText("khadkhad");
    await b.onMessage(call("first-malformed", "discuss_fault", invalid)); await settle(b);
    await b.onMessage(call("second-malformed", "discuss_fault", invalid)); await settle(b);
    const events = sent.map(([, value]) => value as Record<string, unknown>);
    const recovery = events.findIndex(value => value.type === "error_recovery");
    expect(recovery).toBeGreaterThan(events.findIndex(value => value.type === "error"));
    expect(events[recovery]).toMatchObject({ authority: "error_only", reason: "interpretation",
      text: recoveryReply("en", 1, true).say });
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "error", say: events[recovery].text });
    await b.onMessage(Object.assign(new LiveServerMessage(), { serverContent: { modelTurn: {
      parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } }));
    expect(sent.filter(([kind]) => kind === "audio")).toEqual([]);
    await b.onMessage(content({ outputTranscription: { text: String(events[recovery].text) }, turnComplete: true }));
    expect(sent.filter(([kind]) => kind === "audio")).toHaveLength(1);
    expect(sent).toContainEqual(["event", expect.objectContaining({ type: "turn_complete", final: true, output: "error_recovery" })]);
    b.onPlaybackDone(); expect(s.readbackPlayed).toBe(false); expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test("incidental counts retain fault slots, while an explicit new fault clears unrelated observations", async () => {
  const { b, s, conn } = makeBridge();
  try {
    b.sendText("Press 4 has rattling since five minutes ago, continuous");
    await b.onMessage(call("filled-slots", "discuss_fault", { machine: "Press 4", action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information",
        observations: { description: "rattling", onset: "five minutes ago", pattern: "continuous" } } })); await settle(b);
    b.sendText("How many presses?");
    await b.onMessage(call("incidental-count", "query_assets", { intent: "count", count_scope: "group", group: "press",
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(s.symptom).toMatchObject({ machine: "Hydraulic Press 4", description: "rattling", onset: "five minutes ago", pattern: "continuous" });
    b.sendText("A new fault: Press 14 is leaking.");
    await b.onMessage(call("distinct-episode", "discuss_fault", { machine: "Press 14", action: "observe", symptom_type: "other",
      task_relation: "new_fault", turn: { kind: "observation", purpose: "information", observations: { description: "leaking" } } }));
    await settle(b);
    expect(s.symptom).toMatchObject({ machine: "Hydraulic Press 14", description: "leaking", phase: "onset" });
    expect(s.symptom?.onset).toBeUndefined(); expect(s.symptom?.pattern).toBeUndefined();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("semantic fault observations retain novel descriptions and advance without another language call", async () => {
  const translation = vi.fn(async (): Promise<never> => { throw new Error("No prompt translation"); });
  const { b, s, live, conn } = makeBridge(undefined, translation);
  const turns = [
    { text: "प्रेस में कागज़ फड़फड़ाने जैसा सुनाई देता है।", observations: { description: "कागज़ फड़फड़ाने जैसा" } },
    { text: "दुपारची सुट्टी झाल्यावर", observations: { onset: "दुपारची सुट्टी झाल्यावर" } },
    { text: "मध्ये अगदी शांत होते", observations: { pattern: "मध्ये अगदी शांत होते" } },
  ];
  try {
    for (const [index, turn] of turns.entries()) {
      b.sendText(turn.text);
      await b.onMessage(call(`observation-${index}`, "discuss_fault", { ...turn, action: "observe", symptom_type: "sound",
        reply_language: index ? "mr" : "hi", turn: { kind: "observation", purpose: "information", observations: turn.observations } }));
      await settle(b);
      b.onPlaybackDone();
    }
    expect(s.symptom).toMatchObject({ description: turns[0].observations.description,
      onset: turns[1].observations.onset, pattern: turns[2].observations.pattern });
    expect(live.toolResponses.every(row => row.response.status !== "error")).toBe(true);
    expect(translation).not.toHaveBeenCalled();
    expect(count(conn, "work_orders")).toBe(0);
    expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test("a rejected fault machine span remains repairable on the same input with a named Hinglish confirmation", async () => {
  const { b, s, live, conn } = makeBridge();
  const first = "Chaar number wala press load ke time khadkhad karta hai, par main sure nahi ki kya hua.";
  const second = "Khadkhad, matlab rattling jaisi. Press 4 ki hi baat hai, kisi aur machine ki nahi.";
  const third = "Bas paanch minute pehle start hua, load aate hi awaaz lagataar aa rahi hai.";
  const observation = { kind: "observation", purpose: "information", observations: { description: "rattling jaisi" } };
  try {
    b.sendText(first);
    await b.onMessage(call("initial-fault", "discuss_fault", { action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: {} } })); await settle(b);
    b.onPlaybackDone(); b.sendText(second);
    await b.onMessage(call("invented-full-name", "discuss_fault", { action: "observe", symptom_type: "sound",
      machine: "Hydraulic Press 4", machine_relation: "confirm", turn: observation })); await settle(b);
    // The full name was not said, but "Press 4" was: it is grounded to the worker's words without a repair round trip.
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(s.symptom).toMatchObject({ machine: "Hydraulic Press 4", description: "rattling jaisi", phase: "onset" });
    b.onPlaybackDone(); b.sendText(third);
    await b.onMessage(call("timing-and-pattern", "discuss_fault", { action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information",
        observations: { onset: "paanch minute pehle start hua", pattern: "awaaz lagataar aa rahi hai." } } })); await settle(b);
    expect(s.symptom).toMatchObject({ machine: "Hydraulic Press 4", description: "rattling jaisi",
      onset: "paanch minute pehle start hua", pattern: "awaaz lagataar aa rahi hai." });
    expect(s.symptom?.phase).not.toBe("sound");
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
    b.onPlaybackDone(); b.sendText("Haan, theek hai.");
    await b.onMessage(call("no-offered-candidate", "discuss_fault", { action: "observe", symptom_type: "sound",
      machine_relation: "confirm", turn: { kind: "observation", purpose: "information", observations: {} } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test("the 20-name fixture counts hydraulic and drill presses without counting compressors", async () => {
  const { b, c, s, live, conn } = makeBridge();
  const question = "Theek hai, ab sirf press ke kitne registered naam hain? Fault wali baat alag rakho.";
  try {
    expect(c.index.options("machine")).toHaveLength(20);
    expect(c.index.options("machine").map(([, label]) => label).filter(label => categoryNameMatches("press", label)))
      .toEqual(["Hydraulic Press 4", "Drill Press 9", "Hydraulic Press 14", "Drill Press 19"]);
    const out = await c.propose(s, "query_assets", { question, intent: "count", count_scope: "group", group: "press",
      turn: { kind: "question", purpose: "information" } });
    expect(out.operation?.kind === "record_read" && out.operation.view?.headline).toBe("4 matching registered names");
    b.sendText(question);
    await b.onMessage(call("press-count", "query_assets", { question, intent: "count", count_scope: "group", group: "press",
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toBe("four listed presses.");
    expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test("one malformed semantic plan repairs on the same input; a repeated failure is explicit and bounded", async () => {
  const { b, live, conn } = makeBridge();
  try {
    b.sendText("पाच मिनिटां आधी");
    const invalid = { text: "पाच मिनिटां आधी", action: "observe", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { onset: "five minutes ago" } } };
    await b.onMessage(call("repair-once", "discuss_fault", invalid)); await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "repair_required", say: "" });
    await b.onMessage(call("repair-exhausted", "discuss_fault", invalid)); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("error");
    expect(String(live.toolResponses.at(-1)?.response.say)).not.toMatch(/repeat|say that again/i);
    expect(conn.prepare("SELECT count(*) AS n FROM audit WHERE kind='voice_plan_repair'").get()?.n).toBe(1);
    expect(count(conn, "work_orders")).toBe(0);
    b.sendText("Clock please");
    await b.onMessage(call("clock-plan", "get_current_datetime", { question: "Clock please", component: "invalid",
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    await b.onMessage(call("clock-corrected", "get_current_datetime", { question: "Clock please", component: "date",
      reply_language: "en", turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
  } finally { b.close(); conn.close(); }
});

test("an advertised Live contract repairs missing intent instead of silently using legacy phrase routing", async () => {
  const { b, live, conn } = makeBridge();
  try {
    b.liveConfig();
    b.sendText("Hello, good morning.");
    await b.onMessage(call("missing-turn", "converse", { topic: "greeting", text: "Hello, good morning." })); await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "repair_required", say: "" });
    await b.onMessage(dialogueCall("same-turn-repaired", "smalltalk", "converse",
      { topic: "greeting", salutation: "morning", text: "Hello, good morning." })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toBe("Good morning!");
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a general-provider plant redirect replans an unsupported deletion without asking for documents", async () => {
  const questions = answerer(new AliasIndex(), async () => ({ kind: "plant", answer: "" }));
  const { b, live, conn } = makeBridge(undefined, undefined, questions);
  try {
    b.sendText("Can you delete this work order?");
    await b.onMessage(call("misrouted-delete", "ask_general_question", {
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "repair_required", say: "" });
    await b.onMessage(call("explain-delete", "converse", { topic: "unsupported_operation", operation: "delete_work_order",
      turn: { kind: "question", purpose: "information", operation: "delete_work_order" } })); await settle(b);
    expect(String(live.toolResponses.at(-1)?.response.say)).toContain("can't delete work orders");
    expect(String(live.toolResponses.at(-1)?.response.say)).not.toContain("plant document");
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a semantic create request accepts unfamiliar wording but never creates from an observation", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("इसे इंजीनियर के लिए दर्ज करवा दीजिए, Press 4 पर synthetic flutter है।");
    const args = { machine: "Press 4", issue: "synthetic flutter", reply_language: "en" };
    await b.onMessage(call("not-creation", "report_breakdown", { ...args,
      turn: { kind: "observation", purpose: "information" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    expect(s.pending).toBeNull();
    await b.onMessage(call("creation", "report_breakdown", { ...args,
      turn: { kind: "create_request", purpose: "information" } })); await settle(b);
    expect(s.pending?.action.name).toBe("report_breakdown");
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("semantic part references and number preferences retain context without phrase recognition", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("Check the registered bearing 6205.");
    await b.onMessage(call("initial-part", "check_stock", { part: "bearing 6205", reply_language: "en",
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    b.onPlaybackDone();
    b.sendText("Aur usi ki taadaad ek baar suna do.");
    await b.onMessage(call("referenced-part", "check_stock", { part: "", reply_language: "en",
      turn: { kind: "follow_up", purpose: "information", reference: "part" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
    b.onPlaybackDone();
    b.sendText("Those individual code digits should be Marathi, leave everything else as it is.");
    await b.onMessage(call("typed-number-choice", "set_number_speech", { text: "unfamiliar preference",
      field: "identifierLanguage", language: "mr", repeat_read: false,
      turn: { kind: "preference", purpose: "information" } })); await settle(b);
    expect(s.numberSpeech).toEqual({ identifierLanguage: "mr", numberLanguage: "en" });
    expect(s.language).toBe("en");
    b.onPlaybackDone();
    s.user = "changed";
    b.sendText("How many of that same part?");
    await b.onMessage(call("stale-reference", "check_stock", { part: "",
      turn: { kind: "follow_up", purpose: "information", reference: "part" } })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(count(conn, "part_requests")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["summary", "failure", "revoked", "scope_changed", "sharing_disabled"] as const)(
  "semantic document composition is grounded, explicitly degraded or closed: %s", async mode => {
    const env = setup();
    const knowledge = new Knowledge(env.conn, env.index, new DemoKnowledgeProvider());
    await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
    const doc = await knowledge.ingest(demoEngineer, demoManifest(), syntheticPdf(["The inventory label is on the blue folder."]));
    await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
    const { c, s } = env.make();
    c.cfg.ragTransferApproved = mode !== "sharing_disabled";
    const composer = vi.fn<GroundedAnswerer>(async (_question, _evidence, _language, _signal) => {
      if (mode === "failure") throw new Error("429 throttled");
      if (mode === "revoked") await knowledge.decide(demoEngineer, doc.id, doc.checksum, "revoked", "Withdrawn during generation");
      if (mode === "scope_changed") s.authorise = () => ({ ...demoReader, assets: [] });
      return { status: "answer", text: "The inventory label is in the blue folder.", evidence: [0] };
    });
    const withKnowledge = new Chaukas(c.cfg, env.conn, env.index, c.sl, c.stats, knowledge);
    s.identity = demoReader;
    const b = new LiveBridge(c.cfg, withKnowledge, s, () => {}, null, undefined, undefined, undefined, undefined, composer);
    const live = new FakeLive(); b.live = live;
    try {
      b.sendText("For the motors shown in the manual, where is the inventory label?");
      await b.onMessage(call("semantic-document", "ask_plant_knowledge", { machine: "Press 4", query: "Where is the label?",
        reply_language: "en", turn: { kind: "question", purpose: "information" } })); await settle(b);
      const response = live.toolResponses.at(-1)?.response;
      if (mode === "sharing_disabled") {
        expect(composer).not.toHaveBeenCalled();
        expect(response?.status).toBe("blocked");
      } else {
        expect(composer).toHaveBeenCalledTimes(1);
        expect(composer.mock.calls[0]?.[0]).toContain("motors shown in the manual");
        if (mode === "summary") {
          expect(response?.status).toBe("answer");
          expect(response?.say).toContain("in the blue folder");
        } else if (mode === "failure") {
          expect(response?.status).toBe("partial");
          expect(response?.say).toContain("summary is unavailable");
          expect(response?.say).toContain("The inventory label is on the blue folder.");
        } else {
          expect(response?.status).not.toBe("answer");
          expect(response?.status).not.toBe("partial");
          expect(JSON.stringify(response ?? {})).not.toContain("blue folder");
        }
      }
      expect(count(env.conn, "work_orders")).toBe(0);
    } finally { b.close(); env.conn.close(); }
  });

test.each([
  ["hi", "यह आवाज़ कब शुरू हुई?"],
  ["mr", "हा आवाज कधी सुरू झाला?"],
] as const)("resume injects %s context without fresh-input authority and reads stock again", async (language, question) => {
  const env = setup(), { c, s: old } = env.make();
  old.language = language;
  remember(old, "user", "Press 14 is noisy.");
  remember(old, "assistant", question);
  old.conversationDraft = { text: '{"action":"request_part","parts":[{"qty":1}]}', at: 1000 };
  const resumed = new Session(); restore(resumed, snapshot(old));
  resumed.conversationSave = vi.fn(async () => {});
  const live = new FakeLive(), sent: [string, unknown][] = [];
  const client = { live: { connect: async () => live } };
  const bridge = new LiveBridge(c.cfg, c, resumed, (kind, event) => sent.push([kind, event]), client as never,
    undefined, undefined, async () => Buffer.alloc(4800));
  try {
    await bridge.start();
    expect(live.textIn[0].turnComplete).toBe(false);
    expect(live.textIn[0].turns[0].parts[0].text).toContain(question);
    expect(live.textIn[0].turns[0].parts[0].text).toContain("Wait for NEW worker input");
    await bridge.onMessage(call("replay", "request_part", { machine: "press 14", part: "bearing 6205", qty: 1 }));
    await settle(bridge);
    expect(live.toolResponses.at(-1)?.response.status).toBe("needs_input");
    expect(resumed.pending).toBeNull();
    bridge.sendText("yes");
    await bridge.onMessage(dialogueCall("old-consent", "confirm", undefined, {})); await settle(bridge);
    expect(count(env.conn, "part_requests")).toBe(0);
    env.conn.exec("UPDATE parts SET stock=123");
    bridge.sendText("Check the stock of bearing 6205.");
    await bridge.onMessage(dialogueCall("fresh-stock", "ask_info", "check_stock", { part: "bearing 6205" })); await settle(bridge);
    expect(sent.some(([, event]) => (event as { type?: string; result?: { quantity?: number } }).type === "cmms_read"
      && (event as { result?: { quantity?: number } }).result?.quantity === 123)).toBe(true);
    expect(resumed.conversationSave).toHaveBeenCalled();
    resumed.symptom = { symptom: "noise", noise: true, details: ["five minutes ago"], phase: "pattern",
      scope: "old-source", onset: "five minutes ago", onsetObservedAt: 1000, evidence: "answered" };
    bridge.close();
    const afterProviderClose = new Session(); restore(afterProviderClose, snapshot(resumed));
    expect(afterProviderClose.symptom).toMatchObject({ onsetObservedAt: 1000, phase: "pattern" });
    expect(afterProviderClose.symptom?.evidence).toBeUndefined();
  } finally { bridge.close(); env.conn.close(); }
});

test("a failed context checkpoint pauses voice explicitly instead of delivering a falsely resumable answer", async () => {
  const { b, s, live, sent, conn } = makeBridge();
  s.conversationSave = vi.fn(async () => { throw new Error("storage unavailable"); });
  try {
    b.sendText("Who are you?");
    await b.onMessage(call("save-error", "converse", { reply_language: "en" })); await settle(b);
    expect(sent.some(([, event]) => (event as { type?: string }).type === "conversation_error")).toBe(true);
    expect(live.toolResponses).toHaveLength(0);
  } finally { b.close(); conn.close(); }
});

test("plant voice omits weather tools and blocks legacy weather/location without invoking a source", async () => {
  const questions = vi.fn<Answerer>(async () => { throw new Error("Weather must not call a source"); });
  const { b, c, live, sent, conn } = makeBridge(undefined, undefined, questions);
  c.cfg.deploymentMode = "cloud-run"; c.cfg.plantDemoEnabled = true;
  try {
    const config = b.liveConfig();
    const names = (config.tools as { functionDeclarations: { name: string }[] }[])[0].functionDeclarations.map(tool => tool.name);
    expect(names).not.toContain("get_weather");
    expect(names).toEqual(["dialogue_turn"]);
    for (const name of ["ask_plant_knowledge", "check_stock", "read_cmms", "read_request_updates", "user_reply"])
      expect(JSON.stringify(config.tools)).toContain(name);
    expect(JSON.stringify(config.tools)).not.toContain('"get_weather"');
    expect(config.systemInstruction).toContain("Weather/location is unavailable");
    expect(config.systemInstruction).not.toContain("automatically requests browser-permissioned location");
    expect(() => b.setWeatherLocation({ latitude: 18.52, longitude: 73.857, accuracy: 20, observedAt: Date.now() })).toThrow("disabled");
    for (const [id, location] of [["here", undefined], ["city", "London"]] as const) {
      b.sendText("Current temperature?");
      await b.onMessage(call(id, "get_weather", { question: "Current temperature?", location }));
      await settle(b);
    }
    expect(questions).not.toHaveBeenCalled();
    expect(live.toolResponses).toHaveLength(2);
    expect(live.toolResponses.every(response => response.response.status === "error"
      && String(response.response.say).includes("No request was submitted."))).toBe(true);
    expect(sent.some(([, event]) => (event as { type?: string }).type === "weather_location_request")).toBe(false);
  } finally { b.close(); conn.close(); }
});

test("explicit plant weather opt-in exposes the existing permissioned weather path, not equipment readings", async () => {
  const { b, c, sent, conn } = makeBridge();
  c.cfg.deploymentMode = "cloud-run"; c.cfg.plantDemoEnabled = c.cfg.plantWeatherEnabled = true;
  try {
    const config = b.liveConfig();
    const names = (config.tools as { functionDeclarations: { name: string }[] }[])[0].functionDeclarations.map(tool => tool.name);
    expect(names).toEqual(["dialogue_turn"]);
    expect(JSON.stringify(config.tools)).toContain('"get_weather"');
    expect(config.systemInstruction).toContain("permissioned browser location");
    b.setWeatherLocation({ latitude: 18.52, longitude: 73.857, accuracy: 20, observedAt: Date.now() });
    expect(sent.some(([, event]) => (event as { type?: string; status?: string }).type === "weather_location"
      && (event as { status?: string }).status === "enabled")).toBe(true);
    b.setWeatherLocation(null);
  } finally { b.close(); conn.close(); }
});

const call = (id: string, name: string, args: Record<string, unknown>, reportText?: string) =>
  ({ toolCall: { functionCalls: [{ id, name, args }] },
    ...(name === "report_breakdown" ? { serverContent: { inputTranscription: {
      text: reportText ?? `Report ${args.machine ?? ""}, ${args.issue ?? ""}`, finished: true,
    } } } : {}) }) as unknown as LiveServerMessage;
const dialogueCall = (id: string, act: import("../src/dialogueAct.js").DialogueAct,
  tool: import("../src/dialogueAct.js").DialogueTool | undefined, slots: Record<string, unknown>, replyLanguage = "en") =>
  call(id, "dialogue_turn", { act, confidence: 1, purpose: "information", observations: {},
    reply_language: replyLanguage, ...(tool ? { tool } : {}), slots });
const content = (sc: Record<string, unknown>) => ({ serverContent: sc }) as unknown as LiveServerMessage;
const settle = (b: LiveBridge) => Promise.all([...b.calls.values()].map((c) => c.done));

test.each([
  ["Who are you?", "en", "Chaukas"],
  ["who are u", "en", "Chaukas"],
  ["तुम कौन हो?", "hi", "मैं चौकस हूँ"],
  ["aap kaun hain", "hi", "मैं चौकस हूँ"],
] as const)("identity question %s uses Chaukas purpose, not the generic greeting", async (text, language, expected) => {
  const translate = vi.fn<TranslateReply>(async () => { throw new Error("Identity must not need a model"); });
  const questions = vi.fn<Answerer>(async () => { throw new Error("Identity is not an external fact"); });
  const { b, live, conn } = makeBridge(undefined, translate, questions);
  try {
    b.sendText(text);
    await b.onMessage(call("identity", "converse", { reply_language: language })); await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "conversation", say: expect.stringContaining(expected) });
    expect(live.toolResponses.at(-1)?.response.say).not.toContain("क्या मदद चाहिए");
    expect(translate).not.toHaveBeenCalled(); expect(questions).not.toHaveBeenCalled();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([
  ["what can u do", "en", "approved-document questions", "confirmed maintenance requests"],
  ["tum kya kar sakti ho", "hi", "approve हुए docs", "confirm करने पर रिक्वेस्ट"],
  ["आप क्या कर सकती हैं?", "hi", "स्टॉक", "confirm करने पर रिक्वेस्ट"],
] as const)("capability question %s uses current local gates without promising writes or Enterprise", async (text, language, documents, requests) => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.deploymentMode = "cloud-run"; c.cfg.plantDemoEnabled = true; c.cfg.maintainxWritesEnabled = true;
  const capabilities = vi.fn(async () => ({ requests: true, cmmsWrites: false }));
  s.helpCapabilities = capabilities;
  const gateway = new Chaukas(
    c.cfg, conn, c.index, c.sl, c.stats, new Knowledge(conn, c.index, new DemoKnowledgeProvider()));
  const bridge = new LiveBridge(c.cfg, gateway, s, () => {}, null); bridge.live = live;
  try {
    bridge.sendText(text);
    await bridge.onMessage(call("help", "converse", { reply_language: language })); await settle(bridge);
    const say = String(live.toolResponses.at(-1)?.response.say);
    expect(say).toContain(documents); expect(say).toContain(requests);
    expect(say).not.toMatch(/This engineer session|इस इंजीनियर सत्र|Enterprise/);
    expect(capabilities).toHaveBeenCalledOnce();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { bridge.close(); b.close(); conn.close(); }
});

test.each([
  ["तुम मेरी क्या मदद कर सकती हो?", "hi"],
  ["How can you help me?", "en"],
] as const)("human capability question %s gets brief local help and one follow-up instead of a policy recital", async (text, language) => {
  const questions = vi.fn<Answerer>(async () => { throw new Error("Help is not a provider fact"); });
  const { b, s, live, conn } = makeBridge(undefined, undefined, questions);
  s.helpCapabilities = vi.fn(async () => ({ requests: true, cmmsWrites: true }));
  s.requireAudioEvidence = true;
  try {
    await b.onMessage(content({ inputTranscription: { text, finished: true } }));
    await b.onMessage(call("brief-help", "ask_general_question", { question: text, reply_language: language }));
    await settle(b);
    const say = String(live.toolResponses.at(-1)?.response.say);
    expect(questions).not.toHaveBeenCalled();
    expect(say.split(/\s+/u).length).toBeLessThanOrEqual(30);
    expect(say.match(/[?？]/gu)).toHaveLength(1);
    expect(say).not.toMatch(/physical work|safety clearance|ताज़ा दायरा जाँच|सुरक्षा क्लीयरेंस|पहुँच|पहुंच|;/);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["en", "hi"] as const)("even fully enabled %s help stays within thirty words and two sentences", language => {
  const say = renderOperationalReply({ kind: "assistant_help", topic: "capabilities",
    documents: true, requests: true, internalRequests: true, cmmsWrites: true }, language)!;
  expect(say.split(/\s+/u).length).toBeLessThanOrEqual(30);
  expect(say.match(/[.।?]/gu)).toHaveLength(2);
  expect(say.match(/\?/gu)).toHaveLength(1);
});

test("known assistant questions misrouted to general are local, while substantive questions keep their source", async () => {
  const questions = vi.fn<Answerer>(async () => ({ status: "answer", say: "A bearing supports a rotating shaft.",
    answerSource: { workflow: "general", status: "answer", text: "A bearing supports a rotating shaft." } }));
  const { b, c, s, live, conn } = makeBridge(undefined, undefined, questions);
  c.cfg.deploymentMode = "cloud-run"; c.cfg.plantDemoEnabled = true;
  s.helpCapabilities = vi.fn(async () => ({ requests: false, cmmsWrites: false }));
  try {
    for (const text of ["Who are you?", "What can you do?"]) {
      b.sendText(text);
      await b.onMessage(call(text, "ask_general_question", { question: text, reply_language: "en" })); await settle(b);
    }
    expect(questions).not.toHaveBeenCalled();
    expect(live.toolResponses[0].response.say).toContain("I'm Chaukas");
    expect(live.toolResponses[1].response.say).not.toMatch(/approved plant documents|maintenance request|engineer session/);
    b.sendText("What is a bearing?");
    await b.onMessage(call("fact", "ask_general_question", { question: "What is a bearing?", reply_language: "en" })); await settle(b);
    expect(questions).toHaveBeenCalledOnce();
  } finally { b.close(); conn.close(); }
});

test("only current enabled engineer capabilities describe CMMS changes, and failures stay explicit", async () => {
  const { b, c, s, live, conn, sent } = makeBridge();
  c.cfg.deploymentMode = "cloud-run"; c.cfg.plantDemoEnabled = true;
  let allowed = true;
  s.helpCapabilities = vi.fn(async () => ({ requests: true, cmmsWrites: allowed }));
  try {
    for (const expected of [true, false]) {
      allowed = expected; b.sendText("What can you do?");
      await b.onMessage(call(String(expected), "converse", { topic: "capabilities", reply_language: "en" })); await settle(b);
      expect(String(live.toolResponses.at(-1)?.response.say).includes("enabled CMMS changes")).toBe(expected);
    }
    s.helpCapabilities = async () => { throw new Error("Current membership could not be read"); };
    await b.onMessage(call("failed", "converse", { topic: "capabilities", reply_language: "en" })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("error");
    expect(sent.some(([, event]) => (event as { type?: string }).type === "error")).toBe(true);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["identity", "capabilities"] as const)("explicit %s survives missing early speech transcript in every supported language", async topic => {
  const translate = vi.fn<TranslateReply>(async () => { throw new Error("Help must use reviewed native templates"); });
  const { b, s, live, conn } = makeBridge(undefined, translate);
  s.requireAudioEvidence = true;
  try {
    for (const language of ["en", "hi", "mr", "bn", "ta", "te"] as const) {
      await b.onMessage(call(language, "converse", { topic, reply_language: language })); await settle(b);
      expect(hasLanguageScript(String(live.toolResponses.at(-1)?.response.say), language)).toBe(true);
    }
    expect(translate).not.toHaveBeenCalled(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("identity/help cannot interrupt a pending readback, count as confirmation or change its action", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    await b.onMessage(call("fault", "report_breakdown", BREAKDOWN)); await settle(b);
    const pending = s.pending;
    expect(pending).not.toBeNull();
    s.helpCapabilities = vi.fn(async () => ({ requests: true, cmmsWrites: true }));
    for (const topic of ["identity", "capabilities"]) {
      await b.onMessage(call(topic, "converse", { topic, text: topic === "identity" ? "who are you" : "what can you do" })); await settle(b);
      expect(live.toolResponses.at(-1)?.response.say).toBe("");
      expect(s.pending).toBe(pending); expect(s.readbackPlayed).toBe(false);
    }
    s.pending = null; s.executing = true;
    await b.onMessage(call("in-flight", "converse", { topic: "capabilities" })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toBe("");
    expect(s.helpCapabilities).not.toHaveBeenCalled(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["error", "no_evidence", "conflicting_source"] as const)(
  "non-success document %s retains only assistance metadata in SourcePieces without transferring private diagnostics", async status => {
    const env = setup(), { c, s } = env.make();
    c.cfg.ragQueryAssistance = true;
    c.cfg.ragTransferApproved = false;
    const knowledge = new Knowledge(env.conn, env.index, new DemoKnowledgeProvider());
    const retrieval: NonNullable<KnowledgeResult["retrieval"]> = {
      mode: "native", status: status === "error" ? "failed" : "not_used", original_question: "Where is the label?",
      reason: status === "error" ? "invalid_output" : status === "no_evidence" ? "unsupported_question" : "source_conflict",
    };
    const base = { request_id: "synthetic", say: "No document answer was produced.", retrieval };
    const result: KnowledgeResult = status === "error"
      ? { ...base, status, code: "query_assistance_invalid_output", message: "PRIVATE provider diagnostic", retryable: false }
      : status === "no_evidence" ? { ...base, status, reason: "insufficient", evidence: [], escalate: false }
      : { ...base, status, reason: "PRIVATE conflict diagnostic", escalate: true, evidence: [{
        chunk_id: "private-chunk", document_id: "private-doc", title: "PRIVATE title", revision: "1",
        page_start: 1, page_end: 1, source_ref: "/private-source", source: "PRIVATE source", quote: "PRIVATE conflict excerpt",
      }] };
    vi.spyOn(knowledge, "ask").mockResolvedValue(result);
    const { Chaukas } = await import("../src/pipeline.js");
    const gateway = new Chaukas(c.cfg, env.conn, env.index, c.sl, c.stats, knowledge);
    s.identity = demoReader;
    const events: Record<string, unknown>[] = [];
    const b = new LiveBridge(c.cfg, gateway, s, (kind, payload) => {
      if (kind === "event" && !Buffer.isBuffer(payload)) events.push(payload);
    }, null);
    const live = new FakeLive(); b.live = live;
    try {
      b.sendText("Where is the label?");
      await b.onMessage(call("metadata", "ask_plant_knowledge", { machine: "press 4", query: "Where is the label?" }));
      await settle(b);
      const source = events.filter(event => event.type === "answer_source").at(-1);
      expect(source).toMatchObject({ components: [{ source: "documents", record: { status, retrieval } }] });
      expect(JSON.stringify(source)).not.toContain("PRIVATE");
      expect(JSON.stringify(source)).not.toContain("/private-source");
      expect(JSON.stringify(live.toolResponses)).not.toContain("PRIVATE");
      expect(Object.keys(live.toolResponses[0].response).sort()).toEqual(["say", "status"]);
    } finally { b.close(); env.conn.close(); }
  });

test("opt-in document assistance receives the actual typed native question, not Live's English rewrite or machine envelope", async () => {
  const env = setup();
  const { c, s } = env.make();
  c.cfg.ragQueryAssistance = true;
  const knowledge = new Knowledge(env.conn, env.index, new DemoKnowledgeProvider());
  const query = vi.spyOn(knowledge, "ask");
  const { Chaukas } = await import("../src/pipeline.js");
  const gateway = new Chaukas(c.cfg, env.conn, env.index, c.sl, c.stats, knowledge);
  s.identity = demoReader;
  const b = new LiveBridge(c.cfg, gateway, s, () => {}, null);
  b.live = new FakeLive();
  const question = "மோட்டாரில் உள்ள லேபிளின் நிறம் என்ன?";
  try {
    b.sendText(`Question: ${question}\nMachine context, only if relevant to the question: press 4`);
    await b.onMessage(call("original", "ask_plant_knowledge", { machine: "press 4", query: "What color is motor 99's label?" }));
    await settle(b);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][2]).toBe(question);
    expect(query.mock.calls[0][4]).toEqual(expect.any(Function));
    expect(query.mock.calls[0][5]).toBe(true);
    b.sendText("refresh");
    await b.onMessage(call("refresh", "answer_with_sources", { action: "refresh" }));
    await settle(b);
    expect(query.mock.calls.at(-1)?.[2]).toBe(question);
    expect(query.mock.calls.at(-1)?.[5]).toBe(true);
    b.sendText(`${question} latest public research`);
    await b.onMessage(call("mixed", "answer_with_sources", { action: "ask", requests: [
      { source: "documents", machine: "press 4", question: "Where is the label?" },
      { source: "web", question: "latest public research" },
    ] }));
    await settle(b);
    expect(query.mock.calls.at(-1)?.[5]).toBe(false);
  } finally { b.close(); env.conn.close(); }
});

const BREAKDOWN = { machine: "press 14", issue: "hydraulic leak", parts: [{ part: "bearing 6205", quantity: 2 }] };

test.each(["browse_machines", "ask_general_question", "read_cmms", "read_record", "list_work_orders", "check_stock"])(
  "worker asset focus overrides a model-selected %s and guessed compressor", async tool => {
    const general = vi.fn(async (): Promise<never> => { throw new Error("No provider count"); });
    const { b, s, live, conn } = makeBridge(undefined, undefined, general);
    try {
      conn.prepare("UPDATE machines SET name='Drive Motor 3' WHERE id=(SELECT id FROM machines ORDER BY id LIMIT 1)").run();
      conn.prepare("UPDATE machines SET name='Drive Motor 13' WHERE id=(SELECT id FROM machines ORDER BY id LIMIT 1 OFFSET 1)").run();
      bumpDataVersion(conn);
      await b.onMessage(content({ inputTranscription: { text: "how many motors are there in the plant" } }));
      await b.onMessage(call("motors", tool, { action: "list", question: "list all machines",
        operation: "asset_details", machine: "Compressor 2", reply_language: "en" }));
      await settle(b);
      const out = live.toolResponses.at(-1)?.response;
      expect(out?.status).toBe("answer");
      expect(out?.say).toContain("two listed motors");
      expect(out?.say).toContain("Drive Motor three");
      expect(out?.say).toContain("Drive Motor thirteen");
      expect(out?.say).not.toContain("Compressor");
      expect(general).not.toHaveBeenCalled();
      expect(s.pending).toBeNull();
      await b.onMessage(content({ turnComplete: true }));
      await b.onMessage(content({ inputTranscription: { text: "find Unknown Motor 999" } }));
      await b.onMessage(call("unknown", tool, { action: "list", question: "list all machines",
        operation: "asset_details", machine: "Drive Motor 3" }));
      await settle(b);
      expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
      expect(live.toolResponses.at(-1)?.response.say).toContain("No matching equipment record");
      expect(live.toolResponses.at(-1)?.response.say).not.toContain("Drive Motor three");
    } finally { b.close(); conn.close(); }
  });

test("registry transport failure is spoken as failure, never zero matches or physical absence", async () => {
  const { b, c, live, conn } = makeBridge();
  try {
    vi.spyOn(c.index, "refreshFromStorage").mockRejectedValue(new TypeError("fetch failed"));
    await b.onMessage(content({ inputTranscription: { text: "how many motors are there in the plant" } }));
    await b.onMessage(call("failure", "query_assets", { question: "ignored", reply_language: "hi" }));
    await settle(b);
    const out = live.toolResponses.at(-1)?.response;
    expect(out?.status).toBe("error");
    expect(out?.say).not.toMatch(/TypeError|zero|No matching/);
    expect(hasLanguageScript(String(out?.say), "hi")).toBe(true);
  } finally { b.close(); conn.close(); }
});

test("the reported asset/group conversation accepts semantic read intents instead of requiring a matching phrase", async () => {
  const external = vi.fn(async (): Promise<never> => { throw new Error("No extra model call for asset discovery"); });
  const { b, s, live, conn } = makeBridge(undefined, external, external);
  try {
    for (const [offset, label] of ["Drive Motor 3", "Process Pump 1", "Compressor 2"].entries()) {
      conn.prepare("UPDATE machines SET name=?, type=NULL WHERE id=(SELECT id FROM machines ORDER BY id LIMIT 1 OFFSET ?)").run(label, offset);
    }
    bumpDataVersion(conn);
    b.sendText("मशीन में आवाज़ आ रही है।");
    await b.onMessage(call("symptom", "discuss_fault", { reply_language: "hi" })); await settle(b);
    const symptom = s.symptom;
    await b.onMessage(content({ turnComplete: true }));
    const turns = [
      ["Which equipment families can I browse here?", "groups", undefined],
      ["Plant mein kaun se kaun se assets hain?", "list", undefined],
      ["Dusre kaun se kaun se groups hain?", "groups", undefined],
      ["Motor jaise aur kaun se groups hain?", "groups", ["motor"]],
    ] as const;
    expect(assetFocus(turns[2][0], true)).toBeUndefined();
    expect(assetFocus(turns[3][0], true)).toBeUndefined();
    for (const [text, intent, excluded] of turns) {
      b.sendText(text);
      await b.onMessage(call("discovery", "query_assets", {
        question: "A model paraphrase must not replace the current words", intent, exclude_groups: excluded, reply_language: "hi",
      }));
      await settle(b);
      const out = live.toolResponses.at(-1)?.response;
      expect(out?.status).toBe("answer");
      if (intent === "groups") {
        expect(out?.say).toContain("Process Pump");
        expect(out?.say).toContain("Compressor");
        expect(out?.say).toContain("Lathe");
        if (excluded) expect(out?.say).not.toContain("Motor");
      }
      expect(out?.say).not.toContain("इस तरह की मशीन का रिकॉर्ड पक्का नहीं");
      expect(s.lastRead?.args.question).toBe(text);
      expect(s.symptom).toBe(symptom);
      expect(s.symptom?.machine).toBeUndefined();
      await b.onMessage(content({ turnComplete: true }));
    }
    b.sendText("repeat");
    await b.onMessage(call("repeat-groups", "browse_machines", { action: "repeat" })); await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toContain("दर्ज मशीनों के ग्रुप");
    expect(live.toolResponses.at(-1)?.response.say).not.toContain("Motor");
    expect(external).not.toHaveBeenCalled();
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("registered types come from CMMS record types, motor and bearing follow-ups stay on the records path", async () => {
  const external = vi.fn(async (): Promise<never> => { throw new Error("Plant type questions never use general knowledge"); });
  const { b, s, live, conn } = makeBridge(undefined, external, external);
  try {
    const ask = async (text: string, args: Record<string, unknown>) => {
      b.sendText(text);
      await b.onMessage(call(`types-${live.toolResponses.length}`, "query_assets", { question: text, ...args }));
      await settle(b);
      const out = live.toolResponses.at(-1)?.response;
      await b.onMessage(content({ turnComplete: true }));
      return out;
    };
    const all = await ask("What types of machines are registered?", { intent: "groups" });
    expect(all?.status).toBe("answer");
    for (const group of ["Boiler", "Air Compressor", "Lathe", "Hydraulic Press", "Grinder", "CNC Mill", "Drill Press",
      "Conveyor", "Cooling Tower", "Packing Machine", "Forklift"]) expect(all?.say).toContain(group);
    const motor = await ask("Is motor not a registered type?", { intent: "groups", group: "motor" });
    expect(motor?.status).toBe("answer");
    expect(motor?.say).toMatch(/^No motor-type equipment is in the accessible records\. Registered types: .*Grinder.*Forklift/);
    const bearing = await ask("Bearing? What about bearing?", { intent: "groups", group: "bearing" });
    expect(bearing?.say).toContain("stock parts, not registered machines");
    expect(bearing?.say).toContain("Which bearing or part");
    expect(bearing?.say).not.toMatch(/Grinder|Lathe|Registered types/);
    expect(external).not.toHaveBeenCalled();
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
    const declarations = (b.liveConfig().tools as { functionDeclarations: { name: string;
      parametersJsonSchema: { properties: { tool: { description: string } } } }[] }[])[0].functionDeclarations;
    expect(declarations.map(d => d.name)).toEqual(["dialogue_turn"]);
    expect(declarations[0].parametersJsonSchema.properties.tool.description)
      .toContain("Never for plant equipment, registered asset types");
  } finally { b.close(); conn.close(); }
});

test("semantic equipment plans validate read operations and retain unsupported-group boundaries", () => {
  expect(assetQueryFocus("an unfamiliar phrasing", { intent: "list" })).toEqual({ kind: "all", count: false });
  expect(assetQueryFocus("an unfamiliar phrasing", { intent: "count", group: "motors" }))
    .toEqual({ kind: "category", category: "motor", count: true });
  expect(assetQueryFocus("an unfamiliar phrasing", { intent: "list", group: "robots" }))
    .toEqual({ kind: "category", category: undefined, ask: "robots" });
  expect(assetQueryFocus("an unfamiliar phrasing", { intent: "lookup", name: "Pump 99" }))
    .toEqual({ kind: "lookup", name: "Pump 99" });
  expect(() => assetQueryFocus("anything", { intent: "create_work_order" })).toThrow("read intent");
  expect(() => assetQueryFocus("", { intent: "list" })).toThrow("current equipment question");
  expect(() => assetQueryFocus("anything", { intent: "groups", exclude_groups: "motor" })).toThrow("excluded");
  expect(() => assetQueryFocus("anything", { intent: "groups", name: "Pump 1" })).toThrow("cannot select");
});

test("an invalid semantic intent fails visibly without executing a mutation or falling back to another source", async () => {
  const external = vi.fn(async (): Promise<never> => { throw new Error("No fallback"); });
  const { b, s, live, conn } = makeBridge(undefined, external, external);
  try {
    b.sendText("What equipment do we have?");
    await b.onMessage(call("bad-intent", "query_assets", { question: "What equipment do we have?", intent: "create_work_order" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("error");
    expect(external).not.toHaveBeenCalled();
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["ask_plant_knowledge", "answer_with_sources"])(
  "asset enumeration bypasses a mistaken %s without document, answer or translation calls", async tool => {
    const external = vi.fn(async (): Promise<never> => { throw new Error("No external call for registry enumeration"); });
    const { b, c, s, live, sent, conn } = makeBridge(undefined, external, external);
    const propose = vi.spyOn(c, "propose");
    try {
      b.sendText("मशीन में आवाज़ आ रही है।");
      await b.onMessage(call("symptom", "discuss_fault", { reply_language: "hi" })); await settle(b);
      const symptom = s.symptom;
      expect(symptom?.phase).toBe("sound");
      await b.onMessage(content({ turnComplete: true }));
      for (const text of ["plant me konse konse assets hai?", "plant me konse kopnse assets hai?",
        "plant mein kaun kaun se assets hain?", "प्लांट में कौन-कौन से एसेट हैं?", "कौन सी मशीनें हैं?",
        "how many motors are there in the plant"]) {
        b.sendText(text);
        await b.onMessage(call("registry", tool, { query: text, machine: "Press 4", reply_language: "hi",
          action: "ask", requests: [{ source: "documents", question: text, machine: "Press 4" }] }));
        await settle(b);
        expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
        expect(propose.mock.calls.at(-1)?.[1]).toBe("query_assets");
        await b.onMessage(content({ turnComplete: true }));
      }
      expect(external).not.toHaveBeenCalled();
      expect(s.symptom).toBe(symptom);
      expect(s.symptom?.machine).toBeUndefined();
      expect(sent.some(([, event]) => typeof event === "object" && event !== null
        && "stage" in event && event.stage === "retrieving_documents")).toBe(false);
      expect(s.pending).toBeNull();
      expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test.each([
  "List all approved documents for the plant assets",
  "List registered assets and their approved manuals",
  "plant me konse asset documents hai?",
  "What equipment is needed for a factory?",
])("document and general questions are not mistaken for a plain asset list: %s", text => {
  const focus = assetFocus(text);
  expect(focus?.kind === "all" || focus?.kind === "category" && focus.category !== undefined).toBe(false);
});

test.each(["List all machines from the approved manual", "दस्तावेज से मशीनों की सूची बताओ"])(
  "an explicit document-sourced list keeps its requested source: %s", async text => {
    const { b, c, live, conn } = makeBridge();
    const propose = vi.spyOn(c, "propose");
    try {
      b.sendText(text);
      await b.onMessage(call("document-list", "ask_plant_knowledge", { query: text, machine: "Press 4" }));
      await settle(b);
      expect(propose.mock.calls.some(([, name]) => name === "query_assets")).toBe(false);
      expect(live.toolResponses.at(-1)?.response.say).toContain("Plant documents are not ready");
    } finally { b.close(); conn.close(); }
  });

test("the actual Hindi human turns keep bare noise read-only across scoped list and group discovery", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.cmmsProvider = "maintainx"; s.requireAudioEvidence = true;
  const inputs = [
    ["तुम कौन हो?", "converse", {}],
    ["तुम मेरी क्या मदद कर सकती हो?", "converse", {}],
    ["मशीन में आवाज़ आ रही है।", "report_breakdown", { machine: "", issue: "मशीन में आवाज़ आ रही है।" }],
    ["दर्ज मशीनों की सूची बताएं। मुझे ऑर्डर याद नहीं।", "browse_machines", { action: "list" }],
    ["कौनसी-कौनसी श्रेणी है?", "query_assets", {}],
  ] as const;
  const replies: string[] = [];
  try {
    for (const [text, name, args] of inputs) {
      if (name === "report_breakdown") s.addUtterance(pcm(.4, .2));
      if (name !== "report_breakdown") await b.onMessage(content({ inputTranscription: { text, finished: true } }));
      await b.onMessage(call(name, name, { ...args, reply_language: "hi" }, text));
      await settle(b);
      const say = String(live.toolResponses.at(-1)?.response.say); replies.push(say);
      await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
        outputTranscription: { text: say }, turnComplete: true }));
    }
    expect(replies[0]).toContain("मैं चौकस हूँ");
    expect(replies[1]).toContain("स्टॉक");
    expect(replies[2]).toContain("कैसी थी");
    expect(replies[3]).toContain("Compressor two");
    expect(replies[3]).not.toContain("Registered ID");
    expect(replies[4]).toContain("दर्ज मशीनों के ग्रुप");
    expect(replies.join(" ")).not.toContain("श्रेणी की पुष्टि नहीं");
    expect(s.clarification).toBeNull();
    expect(s.symptom).toMatchObject({ phase: "sound", symptom: inputs[2][0], details: [] });
    expect(s.utterance).toBeNull();
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([
  ["प्लांटमध्ये आता कुठली उपकरणं आहेत?", { kind: "all", count: false }],
  ["कोणत्या श्रेणी आहेत?", { kind: "categories" }],
  ["मोटर्स की लिस्ट सुनाइए।", { kind: "category", category: "motor" }],
])("the reported equipment navigation is recognised without selecting a machine: %s", async (text, focus) => {
  expect(assetFocus(text, true)).toEqual(focus);
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText(text);
    await b.onMessage(call("navigation", "query_assets", {})); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
    expect(s.symptom).toBeUndefined();
    expect(s.pending).toBeNull();
    expect(s.clarification).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([
  "कोणती मोटर गरम झाली?",
  "प्लांटमध्ये कुठली मोटर आवाज करते?",
])("Marathi fault questions are not turned into equipment lists: %s", text => {
  expect(assetFocus(text, true)).toBeUndefined();
});

test.each([
  "अभी मोटर 13 से आवाज आ रही है। उसकी एक रिपोर्ट दर्ज करो। और रिक्वेस्ट भेज दो।",
  "Drive Motor thirteen का रिकॉर्ड दर्ज करो। उसमें से आवाज आ रही है 5 मिनट से।",
  "पंप 2 में से आग निकल रही है, टिकट क्रिएट करिए।",
])("report intent is recognised after the fault or machine, not only at the start: %s", text => {
  expect(reportBody(text)).toBe(text);
});

test.each([
  "रिपोर्ट दर्ज मत करो।",
  "मत रिपोर्ट दर्ज करो।",
  "रिपोर्ट दर्ज करो मत।",
  "Drive Motor thirteen की रिपोर्ट कैसे दर्ज करो?",
  "अगर मोटर से आवाज आए तो रिपोर्ट दर्ज करो।",
  "Do not report Drive Motor thirteen.",
  "अनुरोध जमा मत करिए।",
  "टिकट क्रिएट करिए मत।",
  "अगर आग लगी हो तो टिकट क्रिएट करिए।",
  "मशीन के लिए टिकट क्रिएट कैसे करिए?",
])("negated or explanatory report wording does not authorise a report: %s", text => {
  expect(reportBody(text)).toBeUndefined();
});

test.each(["अनुरोध जमा करिए।", "टिकट क्रिएट करिए इंजीनियर के लिए।", "Submit request."])(
  "recognises a direct submission request without requiring repeated fault details: %s", text => {
    expect(reportBody(text)).toBeDefined();
  });

test.each([
  ["report_breakdown", "Drive Motor thirteen का रिकॉर्ड दर्ज करो। उसमें से आवाज आ रही है 5 मिनट से।"],
  ["discuss_fault", "Drive Motor thirteen का रिकॉर्ड दर्ज करो। उसमें से आवाज आ रही है 5 मिनट से।"],
  ["report_breakdown", "अभी मोटर 13 से आवाज आ रही है। उसकी एक रिपोर्ट दर्ज करो। और रिक्वेस्ट भेज दो।"],
  ["discuss_fault", "अभी मोटर 13 से आवाज आ रही है। उसकी एक रिपोर्ट दर्ज करो। और रिक्वेस्ट भेज दो।"],
  ["query_assets", "Drive Motor thirteen का रिकॉर्ड दर्ज करो। उसमें से आवाज आ रही है 5 मिनट से।"],
  ["browse_machines", "अभी मोटर 13 से आवाज आ रही है। उसकी एक रिपोर्ट दर्ज करो। और रिक्वेस्ट भेज दो।"],
  ["read_cmms", "Drive Motor thirteen का रिकॉर्ड दर्ज करो। उसमें से आवाज आ रही है 5 मिनट से।"],
  ["converse", "अभी मोटर 13 से आवाज आ रही है। उसकी एक रिपोर्ट दर्ज करो। और रिक्वेस्ट भेज दो।"],
] as const)(
  "a complete Hindi report after diagnosis starts a gated report even when Live chooses %s: %s", async (tool, text) => {
    const issue = text.startsWith("Drive") ? "आवाज आ रही है 5 मिनट से।" : "आवाज आ रही है।";
    const listener = new MockSecondListener({ fn: hint => result({ intent: "report_breakdown",
      machineId: hint.machineId, issue, transcript: text, confidence: .99 }) });
    const { b, s, live, conn } = makeBridge(listener);
    conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run("MOTOR-013", "Drive Motor 13", "motor");
    conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run("MOTOR-013", "Drive Motor 13");
    conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run("MOTOR-013", "मोटर 13");
    bumpDataVersion(conn);
    const turn = async (spoken: string, name = "discuss_fault", args: Record<string, unknown> = {}) => {
      b.sendText(spoken);
      await b.onMessage(call(spoken, name, { ...args, text: spoken, reply_language: "hi" }, spoken));
      await settle(b);
      const out = live.toolResponses.at(-1)!.response;
      await b.onMessage(content({ turnComplete: true }));
      return out;
    };
    try {
      await turn("मोटर से आवाज आ रही है।");
      await turn("खड़खड़ाहट");
      await turn("5 मिनट पहले।");
      const before = s.symptom;
      expect(before?.phase).toBe("machine");
      const motors = await turn("मोटर्स की लिस्ट सुनाइए।", "browse_machines", { action: "list" });
      expect(motors.status).toBe("answer");
      expect(s.symptom).toBe(before);
      expect(s.symptom?.unresolvedMachine).toBeUndefined();
      await turn("Drive Motor thirteen", "discuss_fault", { machine: "Drive Motor thirteen" });
      expect(s.symptom?.machine).toBe("Drive Motor 13");
      expect(s.symptom?.phase).toBe("history");
      s.addUtterance(pcm(.5, .2));
      const report = await turn(text, tool, { machine: "Drive Motor thirteen का रिकॉर्ड दर्ज करो। उसमें",
        ...(tool === "report_breakdown" ? { issue } : {}) });
      expect(report.status).toBe("readback");
      expect(s.symptom).toBeUndefined();
      expect(s.clarification).toBeNull();
      expect(s.pending?.action).toMatchObject({ name: "report_breakdown", machineId: "MOTOR-013" });
      expect(s.pending?.action.issue).toContain(issue);
      expect(s.pending?.action.issue).not.toMatch(/खड़खड़ाहट|Drive Motor|मोटर 13/);
      expect(s.readbackPlayed).toBe(false);
      await turn("हां", "user_reply");
      expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test("read-only noise discussion asks sound/onset/identity, survives discovery and uses approved evidence without inventing checks", async () => {
  const { b: unused, c, s, conn, live } = makeBridge();
  const knowledge = new Knowledge(conn, c.index, new DemoKnowledgeProvider());
  await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  const doc = await knowledge.ingest(demoEngineer, demoManifest(), syntheticPdf(["The inventory label is on the blue folder."]));
  await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
  const ask = vi.spyOn(knowledge, "ask");
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  s.identity = demoReader; c.cfg.ragTransferApproved = true;
  const events: Record<string, unknown>[] = [];
  const b = new LiveBridge(c.cfg, gateway, s, (kind, event) => {
    if (kind === "event" && !Buffer.isBuffer(event)) events.push(event);
  }, null); b.live = live;
  const turn = async (text: string, name = "discuss_fault", args: Record<string, unknown> = {}) => {
    b.sendText(text);
    await b.onMessage(call(text, name, { ...args, text, reply_language: "en" }, text));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    await b.onMessage(content({ turnComplete: true }));
    return reply;
  };
  try {
    expect((await turn("The machine is making a noise", "report_breakdown", { machine: "", issue: "noise" })).say).toContain("sound like");
    expect((await turn("A rattling sound")).say).toContain("first notice");
    expect((await turn("Earlier this morning")).say).toContain("Which machine");
    const state = s.symptom;
    expect(s.clarification).toBeNull(); expect(s.pending).toBeNull();
    await turn("list all machines", "browse_machines", { action: "list" });
    await turn("what categories are available?", "query_assets");
    const subset = await turn("pump", "clarify_request");
    expect(subset.status).toBe("answer");
    expect(s.symptom).toBe(state); expect(state?.machine).toBeUndefined();
    expect((await turn("I don't remember the ID", "clarify_request")).say).toContain("already safely visible");
    const grounded = await turn("प्रेस चार", "clarify_request");
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0][1]).toBe("Hydraulic Press 4");
    expect(ask.mock.calls[0][2]).toContain("A rattling sound");
    // Timing stays in the discussion but not in the search question, so the question is stable before the onset answer.
    expect(ask.mock.calls[0][2]).not.toContain("Earlier this morning");
    expect(ask.mock.calls[0][2]).not.toMatch(/categories|list all/);
    expect(grounded.say).toContain("continuous or intermittent");
    expect(grounded.say).not.toMatch(/blue folder|loose bearing|restart|inspect|turn off/);
    expect((await turn("It was intermittent")).say).toContain("engineer");
    expect(s.symptom?.details).toContain("It was intermittent");
    const label = await turn("Where is the label?", "ask_plant_knowledge", { machine: "press 4", query: "Where is the label?" });
    expect(label.say).toContain("The inventory label is on the blue folder.");
    expect(events.filter(event => event.type === "knowledge").at(-1)).toMatchObject({
      status: "success", evidence: [{ revision: "2", page_start: 1, quote: "The inventory label is on the blue folder." }],
    });
    expect(s.symptom?.machine).toBe("Hydraulic Press 4");
    expect((await turn("report it", "report_breakdown", { machine: "press 4", issue: "noise" })).say).toContain("full fault");
    expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
    gateway.resetSession(s, "test_stop");
    expect(s.symptom).toBeUndefined();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); unused.close(); conn.close(); }
});

test("a described fault reads approved troubleshooting without an unsolicited ticket offer", async () => {
  const { b: unused, c, s, conn, live } = makeBridge();
  const step = "Place a drip tray and absorbent under the leak and mark the floor so nobody slips.";
  // Test double: any knocking/leak question retrieves the drip-tray step of the approved troubleshooting reference.
  const provider = new DemoKnowledgeProvider();
  provider.retrieve = async (query, files) => Object.keys(files).map(id => provider.chunks.get(id)!)
    .filter(chunk => chunk?.text.includes("drip tray") && /knock|oil/iu.test(query)).map(chunk => ({ chunkId: chunk.id, quote: step }));
  const knowledge = new Knowledge(conn, c.index, provider);
  await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  const { manifest, bytes } = demoTroubleshootingDocument("MCH-004");
  const doc = await knowledge.ingest(demoEngineer, manifest, bytes);
  await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
  const ask = vi.spyOn(knowledge, "ask");
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  s.identity = demoReader; c.cfg.ragTransferApproved = true;
  const b = new LiveBridge(c.cfg, gateway, s, () => {}, null); b.live = live;
  const text = "Press 4 started knocking ten minutes ago and oil is dripping; it is intermittent.";
  try {
    b.sendText(text);
    await b.onMessage(call(text, "discuss_fault", { text, reply_language: "en" }));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    expect(ask).toHaveBeenCalledOnce();
    // The lookup question is the worker's own words, so a literal search translation may be tried for Hinglish.
    expect(ask.mock.calls[0][5]).toBe(true);
    expect(ask.mock.calls[0][8]).toBe(true);
    expect(ask.mock.calls[0][2]).not.toMatch(/[\r\n]/);
    expect(reply.say).toContain(step);
    expect(reply.say).toContain("Try these checks first, and tell me how it goes.");
    expect(reply.say).not.toMatch(/raise a maintenance request|create a ticket/);
    expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); unused.close(); conn.close(); }
});

test("a request after unsuccessful document checks carries an investigation report of the diagnosis", async () => {
  const { b: unused, c, s, conn, live } = makeBridge();
  const step = "Place a drip tray and absorbent under the leak and mark the floor so nobody slips.";
  const provider = new DemoKnowledgeProvider();
  provider.retrieve = async (query, files) => Object.keys(files).map(id => provider.chunks.get(id)!)
    .filter(chunk => chunk?.text.includes("drip tray") && /knock|oil/iu.test(query)).map(chunk => ({ chunkId: chunk.id, quote: step }));
  const knowledge = new Knowledge(conn, c.index, provider);
  await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  const { manifest, bytes } = demoTroubleshootingDocument("MCH-004");
  const doc = await knowledge.ingest(demoEngineer, manifest, bytes);
  await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  const recordInvestigation = vi.fn(async () => {});
  gateway.executor.recordInvestigation = recordInvestigation;
  vi.spyOn(gateway.executor, "execute").mockResolvedValue({ kind: "approval", ok: true, created: true, id: 7,
    say: "Internal request 7 is pending engineer review." });
  s.identity = demoReader; c.cfg.ragTransferApproved = true; c.cfg.secondListenEnabled = false; s.utterance = null;
  const b = new LiveBridge(c.cfg, gateway, s, () => {}, null); b.live = live;
  const text = "Press 4 started knocking ten minutes ago and oil is dripping; it is intermittent.";
  try {
    b.sendText(text);
    await b.onMessage(call("discussion", "dialogue_turn", { act: "discuss_fault", confidence: .9,
      purpose: "information", reply_language: "en", slots: { machine: "Press 4" },
      observations: { description: "started knocking and oil is dripping", onset: "ten minutes ago", pattern: "intermittent" } }));
    await settle(b);
    expect(live.toolResponses.at(-1)!.response.say).toContain(step);
    const ask = "I tried those checks and it still knocks. Raise a request for Press 4.";
    b.sendText(ask);
    await b.onMessage(call("request", "dialogue_turn", { act: "request_action", confidence: .9,
      purpose: "information", reply_language: "en", reference: "fault", observations: {},
      tool: "report_breakdown", slots: { machine: "Press 4", issue: "" } }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status, JSON.stringify(live.toolResponses.at(-1)?.response)).toBe("readback");
    expect(s.pending?.action.machineId).toBe("MCH-004");
    expect(s.pending?.investigation).toMatchObject({ schemaVersion: 1, machine: "Hydraulic Press 4", requestWords: ask,
      guidance: [{ quote: step, page: expect.any(Number) }] });
    expect(s.pending?.investigation?.symptom).toMatch(/knock/iu);
    expect(recordInvestigation).not.toHaveBeenCalled();
    await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
    b.onPlaybackDone();
    b.sendText("haan");
    await b.onMessage(call("confirm", "user_reply", { text: "haan" }));
    await settle(b);
    // The read-back named Hydraulic Press 4, so the worker's "haan" submits it with the investigation report.
    expect(live.toolResponses.at(-1)?.response.status).toBe("approval_requested");
    expect(recordInvestigation).toHaveBeenCalledOnce();
    expect(recordInvestigation).toHaveBeenCalledWith(7, expect.objectContaining({ machine: "Hydraulic Press 4", requestWords: ask }));
    expect(s.pending).toBeNull(); expect(s.investigation).toBeUndefined();
  } finally { b.close(); unused.close(); conn.close(); }
});

test.each(["missing", "unsupported_safety", "provider"] as const)(
  "noise discussion retains out-of-order onset without accepting a native fragment (%s)", async outcome => {
    const { b: unused, c, s, conn, live } = makeBridge();
    if (outcome === "missing") s.numberSpeech.numberLanguage = "hi";
    const spokenOnset = outcome === "missing" ? "दस मिनट पहले" : "ten मिनट पहले";
    conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run("SYN-PUMP-1", "Process Pump 1", "pump");
    conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run("SYN-PUMP-1", "Process Pump 1");
    bumpDataVersion(conn);
    const knowledge = new Knowledge(conn, c.index, new DemoKnowledgeProvider());
    const ask = vi.spyOn(knowledge, "ask").mockResolvedValue(outcome === "provider"
      ? { request_id: "offline", status: "error", say: "दस्तावेज़ सेवा उपलब्ध नहीं है।", code: "provider_unavailable", message: "private diagnostic", retryable: false }
      : { request_id: "offline", status: "no_evidence", reason: outcome, evidence: [], escalate: false,
        say: outcome === "missing" ? "लागू सबूत नहीं मिला।" : "सुरक्षा के कारण यह जानकारी नहीं दे सकती।" });
    const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
    c.cfg.ragTransferApproved = true;
    const b = new LiveBridge(c.cfg, gateway, s, () => {}, null, async text => text); b.live = live;
    const turn = async (text: string, machine?: string) => {
      b.sendText(text);
      await b.onMessage(call(text, "discuss_fault", { text, machine, reply_language: "hi" }));
      await settle(b);
      const reply = live.toolResponses.at(-1)!.response;
      await b.onMessage(content({ turnComplete: true }));
      return reply;
    };
    try {
      await turn("प्रोसेस पंप 1 में आवाज आ रही है।", "प्रोसेस पंप 1");
      const fragment = await turn("ग्र");
      expect(s.symptom?.phase).toBe("sound");
      expect(s.symptom?.details).not.toContain("ग्र");
      expect(fragment.say).toContain("साफ़ नहीं");
      expect(ask).not.toHaveBeenCalled();
      const onset = await turn("10 मिनट पहले।");
      expect(s.symptom).toMatchObject({ phase: "sound", onset: "10 मिनट पहले।", machine: "Process Pump 1" });
      expect(onset.say).not.toContain(spokenOnset);
      expect(onset.say).not.toContain("पहली बार कब");
      expect(ask).not.toHaveBeenCalled();
      const answer = await turn("घरघराहट जैसी आवाज़ थी।");
      expect(ask).toHaveBeenCalledOnce();
      expect(ask.mock.calls[0][2]).not.toContain("10 मिनट पहले");
      expect(ask.mock.calls[0][2]).toContain("घरघराहट");
      expect(ask.mock.calls[0][2].split("\n")).not.toContain("ग्र");
      if (outcome === "missing") {
        expect(s.symptom?.description).toContain("घरघराहट");
        expect(s.symptom?.onset).toContain("10 मिनट पहले");
        expect(answer.say).toContain("रुक-रुककर");
        const handoff = await turn("रुक-रुककर थी।");
        expect(handoff.say).toContain("इंजीनियर");
        expect(s.symptom?.description).toContain("घरघराहट");
        expect(s.symptom?.onset).toContain("10 मिनट पहले");
        expect(handoff.say).not.toContain("पहली बार कब");
      } else {
        expect(answer.say).toContain(outcome === "provider" ? "सेवा उपलब्ध नहीं" : "repair या safety के निर्देश नहीं");
        expect(answer.say).not.toContain("रुक-रुककर");
        const followup = await turn("रुक-रुककर थी।");
        expect(followup.say).not.toContain("मंज़ूर सामग्री में");
      }
      expect(ask).toHaveBeenCalledOnce();
      expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
      expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); unused.close(); conn.close(); }
  });

test("the document question is prepared before the onset answer and is exactly the one the check then asks", async () => {
  const { b: unused, c, s, conn, live } = makeBridge();
  conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run("SYN-PUMP-1", "Process Pump 1", "pump");
  conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run("SYN-PUMP-1", "Process Pump 1");
  bumpDataVersion(conn);
  const knowledge = new Knowledge(conn, c.index, new DemoKnowledgeProvider());
  const prepare = vi.spyOn(knowledge, "prepareQuestion").mockImplementation(() => {});
  const ask = vi.spyOn(knowledge, "ask").mockResolvedValue({ request_id: "offline", status: "no_evidence",
    reason: "missing", evidence: [], escalate: false, say: "लागू सबूत नहीं मिला।" });
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  c.cfg.ragTransferApproved = true; c.cfg.ragQueryAssistance = true;
  s.identity = demoReader;
  const b = new LiveBridge(c.cfg, gateway, s, () => {}, null, async text => text); b.live = live;
  const turn = async (text: string, machine?: string) => {
    b.sendText(text);
    await b.onMessage(call(text, "discuss_fault", { text, machine, reply_language: "hi" }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));
  };
  try {
    await turn("प्रोसेस पंप 1 में खटखट की आवाज आ रही है।", "प्रोसेस पंप 1");
    expect(s.symptom?.phase).toBe("onset");
    expect(ask).not.toHaveBeenCalled();
    const prepared = prepare.mock.calls.at(-1)?.[2];
    expect(prepared).toContain("खटखट");
    await turn("आज सुबह से।");
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0][2]).toBe(prepared);
  } finally { b.close(); unused.close(); conn.close(); }
});

test("the fault check reads the approved remedy without the summariser, and background noise does not drop it", async () => {
  // Incident: the summariser refused the procedure or ran out its 10 s deadline; a noise onset meanwhile cancelled the
  // turn and the worker heard nothing.
  const { b: unused, c, s, conn, live } = makeBridge();
  conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run("SYN-PUMP-1", "Process Pump 1", "pump");
  conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run("SYN-PUMP-1", "Process Pump 1");
  bumpDataVersion(conn);
  const knowledge = new Knowledge(conn, c.index, new DemoKnowledgeProvider());
  vi.spyOn(knowledge, "prepareQuestion").mockImplementation(() => {});
  const citation = { chunk_id: "chunk-1", document_id: "doc-1", revision: "2", title: "Pump troubleshooting", page_start: 3,
    page_end: 3, source_ref: "doc-1#3", quote: "Stop the cycle and place a drip tray under the leak.", source: "synthetic" };
  vi.spyOn(knowledge, "source").mockResolvedValue(citation);
  let b!: LiveBridge;
  const ask = vi.spyOn(knowledge, "ask").mockImplementation(async () => {
    // Factory noise arrives while the documents are checked; no words are ever transcribed for it.
    const audio = pcm(.5, .2);
    for (let offset = 0; offset < audio.length; offset += 640) b.sendAudio(audio.subarray(offset, offset + 640));
    return { request_id: "offline", status: "success", answer: citation.quote, say: citation.quote, evidence: [citation],
      resolved_machine: { asset_id: "SYN-PUMP-1", model: "pump" }, retrieved_at: new Date().toISOString() };
  });
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  c.cfg.ragTransferApproved = true; c.cfg.ragQueryAssistance = true;
  s.identity = demoReader;
  const compose = vi.fn<GroundedAnswerer>(async () => { throw new Error("summary refused"); });
  b = new LiveBridge(c.cfg, gateway, s, () => {}, null, async text => text, undefined, undefined, undefined, compose);
  b.live = live;
  const turn = async (text: string, machine?: string) => {
    const responses = live.toolResponses.length;
    b.sendText(text);
    await b.onMessage(call(text, "discuss_fault", { text, machine, reply_language: "hi" }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    return live.toolResponses.length > responses ? live.toolResponses.at(-1)!.response : undefined;
  };
  try {
    await turn("प्रोसेस पंप 1 में खटखट की आवाज आ रही है।", "प्रोसेस पंप 1");
    const onsets = (b as unknown as { inputOnset: number }).inputOnset;
    const reply = await turn("आज सुबह से।");
    expect((b as unknown as { inputOnset: number }).inputOnset).toBeGreaterThan(onsets);
    expect(ask).toHaveBeenCalledOnce();
    expect(compose).not.toHaveBeenCalled();
    expect(reply?.say).toContain(citation.quote);
    expect(s.symptom?.phase).toBe("history");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); unused.close(); conn.close(); }
});

test("a document check that fails without any provider answer says so plainly and keeps the discussion moving", async () => {
  const { b: unused, c, s, conn, live } = makeBridge();
  conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run("SYN-PUMP-1", "Process Pump 1", "pump");
  conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run("SYN-PUMP-1", "Process Pump 1");
  bumpDataVersion(conn);
  const knowledge = new Knowledge(conn, c.index, new DemoKnowledgeProvider());
  const ask = vi.spyOn(knowledge, "ask").mockRejectedValue(new Error("synthetic lookup failure"));
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  c.cfg.ragTransferApproved = true;
  const b = new LiveBridge(c.cfg, gateway, s, () => {}, null, async text => text); b.live = live;
  const turn = async (text: string, machine?: string) => {
    b.sendText(text);
    await b.onMessage(call(text, "discuss_fault", { text, machine, reply_language: "hi" }));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    await b.onMessage(content({ turnComplete: true }));
    return reply;
  };
  try {
    await turn("प्रोसेस पंप 1 में आवाज आ रही है।", "प्रोसेस पंप 1");
    await turn("10 मिनट पहले।");
    const reply = await turn("घरघराहट जैसी आवाज़ थी।");
    expect(ask).toHaveBeenCalledOnce();
    expect(reply.say).toContain("docs चेक नहीं हो पाए");
    expect(reply.say).not.toMatch(/साफ़ नहीं|source/u);
    expect(s.symptom?.phase).toBe("history");
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); unused.close(); conn.close(); }
});

test.each(["rich", "uncertain"] as const)("symptom questions skip supplied observations and accept honest uncertainty (%s)", async mode => {
  const { b: unused, c, s, conn, live } = makeBridge();
  const knowledge = new Knowledge(conn, c.index, new DemoKnowledgeProvider());
  const ask = vi.spyOn(knowledge, "ask").mockResolvedValue({
    request_id: "offline", status: "no_evidence", reason: "missing", evidence: [], escalate: false, say: "No applicable evidence.",
  });
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  const history = vi.fn<NonNullable<typeof gateway.executor.cmmsRead>>(async () => ({
    kind: "cmms", title: "asset_history", subject: "Hydraulic Press 4", headline: "No recorded history.",
    fields: [], rows: [], speech: { kind: "tickets", count: 0, filtered: false },
  }));
  gateway.executor.cmmsRead = history;
  const b = new LiveBridge(c.cfg, gateway, s, () => {}, null); b.live = live;
  const turn = async (text: string) => {
    b.sendText(text);
    await b.onMessage(call(text, "discuss_fault", { text, reply_language: "en" }));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    await b.onMessage(content({ turnComplete: true }));
    return reply;
  };
  try {
    if (mode === "rich") {
      const text = "Press 4 started rattling ten minutes ago; it was intermittent.";
      const reply = await turn(text);
      expect(s.symptom).toMatchObject({ machine: "Hydraulic Press 4", description: text, onset: text, pattern: text, phase: "history" });
      expect(reply.say).toContain("recorded history");
      expect(reply.say).not.toContain("When did you");
      expect(reply.say).not.toContain("continuous or intermittent");
      expect(ask.mock.calls[0][2]).toBe("Press 4 started rattling ten minutes ago; it was intermittent, iska kaaran aur jaanch kya hai?");
    } else {
      await turn("Press 4 is making a noise");
      for (const fragment of ["gr", "a strange sound", "yes"]) {
        await turn(fragment);
        expect(s.symptom).toMatchObject({ phase: "sound", details: [] });
        expect(ask).not.toHaveBeenCalled();
      }
      expect((await turn("I can't describe it.")).say).toContain("first notice");
      expect((await turn("I don't know.")).say).toContain("continuous or intermittent");
      const final = await turn("I don't know.");
      expect(final.say).toContain("engineer");
      expect(s.symptom).toMatchObject({ description: "I can't describe it.", onset: "I don't know.", pattern: "I don't know.", phase: "history" });
    }
    expect(ask).toHaveBeenCalledOnce();
    expect(history).not.toHaveBeenCalled();
    const recorded = await turn("Yes please.");
    expect(history).toHaveBeenCalledExactlyOnceWith({ operation: "asset_history", machineId: "MCH-004", includeRecordId: false });
    expect(recorded.say).toContain("zero recorded work orders");
    expect(ask).toHaveBeenCalledOnce();
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); unused.close(); conn.close(); }
});

test.each([
  ["Kirloskar pump 1", "Kirloskar pump 1 में आवाज आ रही है।"],
  ["Kirloskar pump 12", "Kirloskar pump 12 में आवाज आ रही है।"],
  ["North process pump 1", "North process pump 1 में आवाज आ रही है।"],
  ["North process pump 1", "Noise from North process pump 1."],
  ["Kirloskar pump 99", "Kirloskar pump 99 में आवाज आ रही है।"],
  ["Foreign pump 1", "Foreign pump 1 में आवाज आ रही है।"],
] as const)(
  "unresolved spoken machine stays unbound across the actual observations and misrouted uncertainty (%s, %s)", async (heard, input) => {
    const { b, c, s, conn, live } = makeBridge();
    for (const [id, label] of [["P-1", "Process Pump 1"], ["P-12", "Process Pump 12"], ["FOREIGN-1", "Foreign Pump 1"]]) {
      conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run(id, label, "pump");
      conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run(id, label);
    }
    bumpDataVersion(conn);
    s.identity = { ...demoReader, assets: ["P-1", "P-12"] };
    c.cfg.deploymentMode = "cloud-run";
    s.authorise = () => s.identity!;
    const turn = async (text: string, name = "discuss_fault", args: Record<string, unknown> = {}) => {
      b.sendText(text);
      await b.onMessage(call(text, name, { ...args, text, reply_language: "hi" }));
      await settle(b);
      const reply = live.toolResponses.at(-1)!.response;
      await b.onMessage(content({ turnComplete: true }));
      return reply;
    };
    try {
      const initial = await turn(input, "discuss_fault", { machine: heard });
      expect(s.symptom).toMatchObject({ unresolvedMachine: heard, phase: "machine" });
      expect(s.symptom?.machine).toBeUndefined();
      expect(initial.say).toContain("नाम रिकॉर्ड में नहीं मिला");
      expect((await turn("घिसने जैसी।")).say).not.toContain("घिसने जैसी");
      expect(s.symptom?.description).toBe("घिसने जैसी।");
      expect((await turn("5 मिनट पहले से।")).say).not.toContain("five मिनट पहले");
      expect(s.symptom?.onset).toBe("5 मिनट पहले से।");
      const uncertain = await turn("अह, आईडिया नहीं।", "browse_machines", { action: "list" });
      expect(s.symptom).toMatchObject({ unresolvedMachine: heard, description: "घिसने जैसी।", onset: "5 मिनट पहले से।" });
      expect(s.symptom?.machine).toBeUndefined();
      expect(s.machineBrowse).toBeUndefined();
      expect(uncertain.say).not.toMatch(/CMMS|Registered ID|Hydraulic|पंजीकृत मशीनें/);
      expect(s.symptom?.machineChoices).not.toContain("Foreign Pump 1");
      expect(s.symptom?.machineChoices).toEqual(heard.endsWith("1") ? ["Process Pump 1", "Process Pump 12"] : ["Process Pump 12", "Process Pump 1"]);
      expect(uncertain.say).toContain("नाम");
      expect(uncertain.say).not.toContain("घिसने जैसी");
      if (heard === "Kirloskar pump 1") {
        expect(initial.say).toContain("Process Pump one");
        await turn("Yes", "clarify_request");
        expect(s.symptom?.machine).toBeUndefined();
        await turn("Process Pump 1", "clarify_request");
        expect(s.symptom?.machine).toBe("Process Pump 1");
      }
      if (heard === "Kirloskar pump 12") {
        await turn("Process Pump 12", "clarify_request");
        expect(s.symptom?.machine).toBe("Process Pump 12");
      }
      expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
      expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test("a known read-only identity survives missing-ID speech even when Live chooses browse_machines", async () => {
  const { b, s, conn, live } = makeBridge();
  const turn = async (text: string, name: string) => {
    b.sendText(text); await b.onMessage(call(text, name, { text, machine: "press 4", action: "list", reply_language: "en" }));
    await settle(b); await b.onMessage(content({ turnComplete: true }));
    return live.toolResponses.at(-1)!.response;
  };
  try {
    await turn("Press 4 is making a noise", "discuss_fault");
    const reply = await turn("I don't remember the ID", "browse_machines");
    expect(s.symptom).toMatchObject({ machine: "Hydraulic Press 4", phase: "sound", details: [] });
    expect(reply.say).toContain("Hydraulic Press four");
    expect(reply.say).not.toMatch(/Registered ID|CMMS|page/);
    expect(s.machineBrowse).toBeUndefined();
    expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test.each(["stripped-issue", "stripped-transcript", "retained", "retained-hi"] as const)(
  "future explicit synthetic report retains its exact qualifiers across discovery and machine clarification (%s)", async mode => {
    const hindi = mode === "retained-hi";
    const issue = hindi ? "सिंथेटिक डेमो माइक्रोफोन टेस्ट आवाज़।" : "synthetic demo microphone test noise.";
    let corrected = false;
    const listener = new MockSecondListener({ fn: hint => result({ intent: "report_breakdown", machineId: hint.machineId,
      issue: !corrected && mode === "stripped-issue" ? "test noise" : issue,
      transcript: !corrected && mode === "stripped-transcript" ? "report press 14 test noise" : `I want to report ${issue} Press 14`, confidence: .99 }) });
    const { b, c, s, live, conn } = makeBridge(listener);
    c.cfg.cmmsProvider = "maintainx";
    try {
      s.requireAudioEvidence = true; s.addUtterance(pcm(.5, .2));
      await b.onMessage(call("qualified", "report_breakdown",
        { machine: hindi ? "सिंथेटिक डेमो माइक्रोफोन" : "synthetic demo microphone",
          issue: hindi ? "टेस्ट आवाज़" : "test noise", reply_language: "en" },
        hindi ? `रिपोर्ट दर्ज करो ${issue}` : `I want to report ${issue}`));
      await settle(b); await b.onMessage(content({ turnComplete: true }));
      expect(s.clarification).toMatchObject({ field: "machine", args: { machine: "", issue, report_source: issue } });
      for (const [text, name, args] of [
        ["दर्ज मशीनों की सूची बताएं। मुझे ऑर्डर याद नहीं।", "browse_machines", { action: "list" }],
        ["कौनसी-कौनसी श्रेणी है?", "query_assets", {}],
      ] as const) {
        await b.onMessage(content({ inputTranscription: { text, finished: true } }));
        await b.onMessage(call(name, name, args)); await settle(b);
        await b.onMessage(content({ turnComplete: true }));
        expect(s.clarification?.args.issue).toBe(issue);
      }
      s.addUtterance(pcm(.4, .2));
      await b.onMessage(content({ inputTranscription: { text: "press 14", finished: true } }));
      await b.onMessage(call("machine", "clarify_request", { text: "press 14", reply_language: "en" })); await settle(b);
      if (mode === "retained" || hindi) {
        expect(s.pending?.action.issue).toBe(issue);
        expect(live.toolResponses.at(-1)?.response.status).toBe("readback");
        expect(s.readbackPlayed).toBe(false);
      } else {
        expect(s.pending).toBeNull();
        expect(s.clarification?.field).toBe("issue");
        expect(live.toolResponses.at(-1)?.response.say).toContain("again");
        corrected = true;
        await b.onMessage(content({ turnComplete: true }));
        s.addUtterance(pcm(.5, .2));
        await b.onMessage(content({ inputTranscription: { text: issue, finished: true } }));
        await b.onMessage(call("restate", "clarify_request", { text: "test noise", reply_language: "en" })); await settle(b);
        expect(s.pending?.action.issue).toBe(issue);
        expect(s.readbackPlayed).toBe(false);
      }
      expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test("synthetic/demo words in navigation never relabel a real issue", async () => {
  const { b, c, s, conn } = makeBridge();
  c.cfg.cmmsProvider = "maintainx";
  try {
    await b.onMessage(call("real-report", "report_breakdown", { machine: "", issue: "oil leak" }, "Report oil leak."));
    await settle(b); await b.onMessage(content({ turnComplete: true }));
    b.sendText("List all synthetic demo machines");
    await b.onMessage(call("navigation", "query_assets", { question: "List all synthetic demo machines" })); await settle(b);
    expect(s.clarification?.args.issue).toBe("oil leak");
    expect(s.clarification?.args.report_source).toBe("oil leak.");
    expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test("an already described non-noise symptom asks its onset, not a ticket or repeated sound question", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    await b.onMessage(call("leak", "report_breakdown", { machine: "", issue: "oil leak" }, "The machine is leaking oil"));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toContain("first notice");
    expect(live.toolResponses.at(-1)?.response.say).not.toContain("sound");
    expect(s.symptom).toMatchObject({ noise: false, phase: "onset", description: "The machine is leaking oil" });
    expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["पाच मिनिटां आधी.काय करू?", "५ मिनिटांपूर्वी", "दोन तासांपासून", "आत्ताच"])(
  "Marathi fault onset advances locally with a throttled translator: %s", async text => {
    const translate = vi.fn(async (): Promise<never> => { throw Object.assign(new Error("Throttled"), { status: 429 }); });
    const { b, s, live, conn } = makeBridge(undefined, translate);
    try {
      b.sendText("मशीनमधून खडखड आवाज येतो");
      await b.onMessage(call("sound", "discuss_fault", { reply_language: "mr" })); await settle(b);
      expect(s.symptom?.phase).toBe("onset");
      expect(live.toolResponses.at(-1)?.response.say).toContain("पहिल्यांदा कधी");
      await b.onMessage(content({ turnComplete: true }));
      b.sendText(text);
      await b.onMessage(call("onset", "discuss_fault", { reply_language: "mr" })); await settle(b);
      expect(s.symptom).toMatchObject({ onset: text, phase: "machine" });
      expect(live.toolResponses.at(-1)?.response.say).toContain("कोणती मशीन");
      expect(translate).not.toHaveBeenCalled();
      expect(s.pending).toBeNull();
      expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test("registered synthetic/demo equipment aliases do not qualify the issue, and invented issue markers fail closed", async () => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.cmmsProvider = "maintainx";
  c.index.addAlias("machine", "MCH-014", "Synthetic Demo Pump 14");
  try {
    await b.onMessage(call("registered-alias", "report_breakdown",
      { machine: "Synthetic Demo Pump 14", issue: "noise" }, "Report Synthetic Demo Pump 14, noise."));
    await settle(b);
    expect(s.pending?.action.issue).toBe("noise");
    c.resetSession(s, "test_new_request"); await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("registered-alias-fallback", "report_breakdown",
      { machine: "Synthetic Demo Pump 14", issue: "" },
      "Synthetic Demo Pump 14 का रिकॉर्ड दर्ज करो। उसमें से आवाज आ रही है।"));
    await settle(b);
    expect(s.pending?.action.issue).toContain("आवाज आ रही है");
    expect(s.pending?.action.issue).not.toMatch(/Synthetic|Demo|Pump 14/);
    c.resetSession(s, "test_new_request"); await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("invented-qualifiers", "report_breakdown",
      { machine: "press 14", issue: "synthetic demo microphone test noise" }, "Report press 14, noise."));
    await settle(b);
    expect(s.pending).toBeNull();
    expect(s.clarification?.field).toBe("issue");
    expect(live.toolResponses.at(-1)?.response.say).toContain("full fault again");
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("read-only symptom context does not advance twice for the same input and expires when the registry scope changes", async () => {
  const { b, s, conn, live } = makeBridge();
  try {
    b.sendText("The machine is making a noise");
    for (const id of ["first", "duplicate"]) {
      await b.onMessage(call(id, "discuss_fault", { text: "The machine is making a noise" })); await settle(b);
    }
    expect(s.symptom).toMatchObject({ phase: "sound", details: [] });
    bumpDataVersion(conn);
    b.sendText("A rattling sound");
    await b.onMessage(call("changed", "discuss_fault", { text: "A rattling sound" })); await settle(b);
    expect(s.symptom).toBeUndefined();
    expect(live.toolResponses.at(-1)?.response.say).toContain("context changed");
    expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
  } finally { b.close(); conn.close(); }
});

test("interrupted registry clarification stays incomplete without claiming a successful CMMS read", async () => {
  const { b, s, live, conn, sent } = makeBridge();
  s.requireAudioEvidence = true;
  try {
    await b.onMessage(content({ inputTranscription: { text: "प्लांट में रोबोट की सूची बताएं।" } }));
    await b.onMessage(call("unsupported", "query_assets", { question: "प्लांट में रोबोट की सूची बताएं।", reply_language: "hi" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    const say = String(live.toolResponses.at(-1)?.response.say);
    await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
      outputTranscription: { text: say } }));
    await b.onMessage(content({ interrupted: true }));
    await b.onMessage(content({ turnComplete: true }));
    const errors = sent.map(([, event]) => event).filter(event => (event as { type?: string }).type === "error");
    expect(errors).toContainEqual(expect.objectContaining({ operation_status: "clarify", reply_status: "incomplete" }));
    expect(JSON.stringify(errors)).not.toContain("CMMS read succeeded");
    expect(sent.some(([, event]) => (event as { type?: string }).type === "turn_complete")).toBe(false);
    const audit = conn.prepare("SELECT payload FROM audit WHERE kind='voice_read_speech' ORDER BY rowid DESC LIMIT 1").get()!;
    expect(JSON.parse(String(audit.payload))).toMatchObject({ outcome: "incomplete" });
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a wordless dialogue_turn re-call does not cut off a read Live has not spoken yet", async () => {
  // Recorded on live voice: "आगे पढ़ो" routed to the continuation, then Live re-called dialogue_turn with no words
  // 0.6 s later; the continuation was superseded with zero audio and the worker heard nothing.
  const { b, c, s, live, conn } = makeBridge();
  s.requireAudioEvidence = true;
  try {
    await b.onMessage(content({ inputTranscription: { text: "प्लांट में रोबोट की सूची बताएं।" } }));
    await b.onMessage(call("read", "query_assets", { question: "प्लांट में रोबोट की सूची बताएं।", reply_language: "hi" }));
    await settle(b);
    const say = String(live.toolResponses.at(-1)?.response.say);
    expect(say).not.toBe("");
    await b.onMessage(content({ turnComplete: true }));
    for (let offset = 0, noise = pcm(.4, .1); offset < noise.length; offset += 640) b.sendAudio(noise.subarray(offset, offset + 640));
    await b.onMessage(call("wordless", "dialogue_turn", { act: "discuss_fault", confidence: .9, reply_language: "hi", purpose: "information" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "needs_input", say });
    await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
      outputTranscription: { text: say } }));
    await b.onMessage(content({ turnComplete: true }));
    await c.flushAudit();
    const reads = conn.prepare("SELECT payload FROM audit WHERE kind='voice_read_speech'").all().map(row => JSON.parse(String(row.payload)));
    expect(reads).toEqual([expect.objectContaining({ outcome: "complete", approved_words_match: true })]);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([false, true])("automatic-update mode defers page delivery to actual playback and cannot advance an interrupted list: interrupted=%s", async interrupted => {
  const { b, c, s, live, conn } = makeBridge();
  c.cfg.automaticProgressInterruptionEnabled = true;
  try {
    const audio = Buffer.concat([pcm(.2, 0), pcm(.6, .3), pcm(.6, 0)]);
    for (let i = 0; i < audio.length; i += 640) b.sendAudio(audio.subarray(i, i + 640));
    await b.onMessage(content({ inputTranscription: { text: "list all machines with IDs", finished: true } }));
    await b.onMessage(call("list", "query_assets", { question: "list all machines with IDs", reply_language: "en" }));
    await settle(b);
    const page = s.machineBrowse!;
    expect(page.delivered).toBe(false);
    await b.onMessage(content({
      modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
      outputTranscription: { text: String(live.toolResponses.at(-1)!.response.say) }, turnComplete: true,
    }));
    expect(page.delivered).toBe(false);
    if (interrupted) await b.onMessage(content({ interrupted: true }));
    b.onPlaybackDone();
    expect(page.delivered).toBe(!interrupted);
    expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("native interruption leaves a list incomplete but accepts fresh PCM, a new worker tool call and its reply in the same bridge", async () => {
  const { b, s, live, conn, sent } = makeBridge();
  const close = vi.spyOn(live, "close");
  const events = () => sent.filter(([kind]) => kind === "event").map(([, event]) => event as Record<string, unknown>);
  const worker = async (text: string, id: string, tool: string) => {
    const audio = Buffer.concat([pcm(.2, 0), pcm(.6, .3), pcm(.6, 0)]);
    for (let i = 0; i < audio.length; i += 640) b.sendAudio(audio.subarray(i, i + 640));
    await b.onMessage(content({ inputTranscription: { text, finished: true } }));
    await b.onMessage(call(id, tool, { question: text, text, reply_language: "en" }));
    await settle(b);
    return live.toolResponses.at(-1)!.response;
  };
  const output = async (text: string) => b.onMessage(content({
    modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
    outputTranscription: { text },
  }));
  try {
    const list = await worker("list all machines with IDs", "list", "query_assets");
    expect(list.status).toBe("answer");
    expect(list.say).toContain("Registered ID");
    const page = s.machineBrowse!;
    expect(page.delivered).toBe(false);
    await output(String(list.say).slice(0, 30));
    await b.onMessage(content({ interrupted: true }));
    await b.onMessage(content({ turnComplete: true }));
    expect(events().filter(event => event.type === "error")).toEqual([{
      type: "error", operation_status: "answer", reply_status: "incomplete",
      message: "The voice reply was interrupted or incomplete. Ask to repeat it before continuing. No action was submitted.",
    }]);
    expect(events().filter(event => event.type === "turn_complete")).toEqual([]);
    expect(page.delivered).toBe(false);
    expect(s.readbackPlayed).toBe(false);
    const priorInputFrames = live.audioIn.length, priorOutputFrames = sent.filter(([kind]) => kind === "audio").length;
    const next = await worker("Press 4 is making a noise", "symptom", "discuss_fault");
    expect(live.audioIn.length).toBeGreaterThan(priorInputFrames);
    expect(live.toolResponses).toHaveLength(2);
    expect(live.toolResponses.at(-1)?.id).toBe("symptom");
    expect(s.symptom).toMatchObject({ machine: "Hydraulic Press 4", phase: "sound", lastInput: "Press 4 is making a noise" });
    await output(String(next.say));
    await b.onMessage(content({ turnComplete: true }));
    expect(sent.filter(([kind]) => kind === "audio").length).toBeGreaterThan(priorOutputFrames);
    expect(events().filter(event => event.type === "turn_complete")).toHaveLength(1);
    b.onPlaybackDone();
    expect(page.delivered).toBe(false);
    expect(s.readbackPlayed).toBe(false);
    await worker("A rattling sound", "description", "discuss_fault");
    expect(live.toolResponses.at(-1)?.id).toBe("description");
    expect(s.symptom).toMatchObject({ description: "A rattling sound", phase: "onset" });
    expect(events().filter(event => event.type === "error")).toHaveLength(1);
    expect(events().some(event => event.type === "authentication_required")).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["Where is the label?", "What causes this noise?"])(
  "approved-document follow-up %s retains the unresolved fault and original audio without choosing the document's machine", async query => {
    const env = setup(), { c, s } = env.make();
    const knowledge = new Knowledge(env.conn, env.index, new DemoKnowledgeProvider());
    const ask = vi.spyOn(knowledge, "ask");
    await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
    const doc = await knowledge.ingest(demoEngineer, demoManifest(), syntheticPdf(["The inventory label is on the blue folder."]));
    await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
    c.cfg.ragTransferApproved = true; c.cfg.cmmsProvider = "maintainx";
    const gateway = new Chaukas(c.cfg, env.conn, env.index, c.sl, c.stats, knowledge);
    s.identity = demoReader; s.requireAudioEvidence = true;
    const events: Record<string, unknown>[] = [];
    const b = new LiveBridge(c.cfg, gateway, s, (kind, event) => {
      if (kind === "event" && !Buffer.isBuffer(event)) events.push(event);
    }, null);
    const live = new FakeLive(); b.live = live;
    try {
      s.addUtterance(pcm(.4, .2));
      await gateway.propose(s, "report_breakdown", { machine: "", issue: "मशीन में आवाज़ आ रही है।" });
      const fault = s.clarification, original = s.utterance?.pcm;
      expect(fault).toMatchObject({ name: "report_breakdown", field: "machine", args: { machine: "" } });
      s.addUtterance(Buffer.alloc(6400, 3));
      await b.onMessage(content({ inputTranscription: { text: query } }));
      await b.onMessage(call("document", "ask_plant_knowledge", { machine: "press 4", query, reply_language: "en" }));
      await settle(b);
      expect(s.clarification).toBe(fault);
      expect(s.clarification?.args.machine).toBe("");
      expect(s.utterance?.pcm).toEqual(original);
      expect(s.pending).toBeNull();
      if (query.includes("label")) {
        expect(events.find(event => event.type === "knowledge")).toMatchObject({
          status: "success", evidence: [{ revision: "2", page_start: 1 }],
        });
        expect(live.toolResponses.at(-1)?.response.say).toContain("blue folder");
      } else {
        expect(events.filter(event => event.type === "answer_source").at(-1)).toMatchObject({
          components: [{ source: "documents", status: "unavailable" }],
        });
        expect(await ask.mock.results.at(-1)?.value).toMatchObject({ status: "no_evidence", evidence: [] });
        expect(String(live.toolResponses.at(-1)?.response.say)).not.toMatch(/blue folder|press the|turn off|restart|caused by|the cause is/i);
      }
      expect(count(env.conn, "work_orders")).toBe(0);
    } finally { b.close(); env.conn.close(); }
  });

test("actual inventory utterance overrides mistaken general routing and retains clarification for a fresh part read", async () => {
  const general = vi.fn(async (): Promise<never> => { throw new TypeError("fetch failed"); });
  const translation = vi.fn(async (): Promise<never> => { throw new Error("No cloud translation needed"); });
  const { b, c, s, live, conn } = makeBridge(undefined, translation, general);
  try {
    await b.onMessage(content({ inputTranscription: { text: "how many bearing are present" } }));
    await b.onMessage(call("bearing-question", "ask_general_question", { question: "What is a bearing?", reply_language: "hi" }));
    await settle(b);
    expect(s.clarification).toMatchObject({ name: "check_stock", field: "part" });
    expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "clarify" });
    expect(live.toolResponses.at(-1)?.response.say).toContain("नाम या मॉडल");
    expect(general).not.toHaveBeenCalled();
    expect(translation).not.toHaveBeenCalled();
    await b.onMessage(content({ turnComplete: true }));
    conn.prepare("UPDATE parts SET stock=24 WHERE id='BRG-6205'").run();
    await b.onMessage(content({ inputTranscription: { text: "bearing 6205" } }));
    await b.onMessage(call("identified", "ask_general_question", { question: "Explain bearings" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toContain("twenty four");
    expect(live.toolResponses.at(-1)?.response.say).toContain("six two zero five");
    expect(s.pending).toBeNull();
    expect(s.clarification).toBeNull();
    conn.prepare("UPDATE parts SET stock=8 WHERE id='BRG-6205'").run();
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(content({ inputTranscription: { text: "how many of that bearing are left" } }));
    await b.onMessage(call("fresh", "ask_general_question", { question: "What is stock?" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.say).toContain("eight");
    expect(live.toolResponses.at(-1)?.response.say).not.toContain("twenty four");
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(content({ inputTranscription: { text: "total available units of bearing 6205" } }));
    await b.onMessage(call("total-units", "ask_general_question", { question: "ignored" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
    expect(live.toolResponses.at(-1)?.response.say).toContain("eight");
    expect(c.index.resolve("part", "bearing 6205").status).toBe("resolved");
    expect(count(conn, "part_requests")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("read summaries are delivered and saved immediately; active-channel follow-ups retain context and re-read stock", async () => {
  const { b, c, s, live, sent, conn } = makeBridge();
  s.conversationSave = vi.fn(async () => {});
  try {
    for (const question of ["how many bearing 6205 and bearing 6305 are available", "how many bearing 62050 are present",
      "total bearing stock", "how many bearing types do we have"]) {
      await b.onMessage(content({ turnComplete: true }));
      await b.onMessage(content({ inputTranscription: { text: question } }));
      await b.onMessage(call(question, "ask_general_question", { question }));
      await settle(b);
      expect(live.toolResponses.at(-1)?.response.status).not.toBe("answer");
      s.clarification = null;
    }
    await c.propose(s, "check_stock", { part: "bearing 6205" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300001);
    conn.exec("UPDATE parts SET stock=31 WHERE id='BRG-6205'");
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(content({ inputTranscription: { text: "how many of that bearing are left" } }));
    await b.onMessage(call("retained", "ask_general_question", { question: "ignored" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
    expect(live.toolResponses.at(-1)?.response.say).toContain("thirty one");
    expect(s.conversationSave).toHaveBeenCalled();
    expect(s.conversationTurns.at(-1)?.text).toContain("thirty one");
    expect(sent.some(([, event]) => (event as { type?: string; result?: { quantity?: number } }).type === "cmms_read"
      && (event as { result?: { quantity?: number } }).result?.quantity === 31)).toBe(true);
    s.clarification = null;
    await c.propose(s, "check_stock", { part: "bearing 6205" });
    s.lastRead!.scope = "different-user-or-registry";
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(content({ inputTranscription: { text: "how many of that bearing are left" } }));
    await b.onMessage(call("scope-changed", "ask_general_question", { question: "ignored" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(s.pending).toBeNull();
  } finally { vi.restoreAllMocks(); b.close(); conn.close(); }
});

test("direct stock dispatch cannot guess a part absent from the actual inventory question", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    await b.onMessage(content({ inputTranscription: { text: "how many bearing are present" } }));
    await b.onMessage(call("guessed-part", "check_stock", { part: "bearing 6205", reply_language: "hi" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    expect(s.clarification).toMatchObject({ name: "check_stock", args: { part: "" } });
    expect(conn.prepare("SELECT count(*) as n FROM audit WHERE kind='read'").get()?.n).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each(["en", "hi", "mr", "bn", "ta", "te"] as const)(
  "a fetch failure has local spoken recovery and safe diagnostics, then accepts the next turn in %s", async language => {
    const cause = Object.assign(new Error("secret host credentials and prompt"), { code: "ECONNRESET" });
    const questions = vi.fn<Answerer>().mockRejectedValueOnce(new TypeError("fetch failed", { cause }))
      .mockResolvedValueOnce({ status: "answer", say: "A bearing supports movement.", localized: true,
        answerSource: { workflow: "general", status: "answer", text: "Fixture general knowledge" } });
    const translation = vi.fn(async (): Promise<never> => { throw new Error("Recovery must not use translation"); });
    const { b, live, sent, conn } = makeBridge(undefined, translation, questions);
    try {
      await b.onMessage(call("failure", "ask_general_question", { question: "What is a bearing?", reply_language: language }));
      await settle(b);
      const failed = live.toolResponses.at(-1)?.response;
      expect(failed?.status).toBe("error");
      expect(hasLanguageScript(String(failed?.say), language)).toBe(true);
      expect(failed?.say).not.toContain("TypeError");
      expect(translation).not.toHaveBeenCalled();
      const row = conn.prepare("SELECT payload FROM audit WHERE kind='tool_source_failed'").get();
      expect(JSON.parse(String(row?.payload))).toMatchObject({ tool: "ask_general_question", status: "error",
        failure: { name: "TypeError", cause: { code: "ECONNRESET" } } });
      expect(JSON.stringify(sent)).not.toContain("secret host");
      expect(String(row?.payload)).not.toContain("secret host");
      await b.onMessage(call("recover", "ask_general_question", { question: "What is a bearing?" }));
      await settle(b);
      expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
    } finally { b.close(); conn.close(); }
  });

test.each(["en", "hi", "mr", "bn", "ta", "te"] as const)(
  "incomplete breakdowns ask missing fields in %s and retain the action without inventing a fault", async language => {
    const translated: string[] = [];
    const { b, c, s, live, conn } = makeBridge(undefined, async (text, target, _signal, labels, speech) => {
      translated.push(target);
      const reply = protectReply(text, target, labels, speech);
      const prefix = { en: "Note", hi: "उत्तर", mr: "नोंद", bn: "নথি", ta: "பதிவு", te: "పత్రం" }[target];
      return reply.restore(`${prefix} ${reply.masked}`);
    });
    c.cfg.cmmsProvider = "maintainx";
    await b.onMessage(call("start", "report_breakdown", { machine: "", issue: "", reply_language: language }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    expect(live.toolResponses.at(-1)!.response.status).toBe("clarify");
    expect(hasLanguageScript(String(live.toolResponses.at(-1)!.response.say), language)).toBe(true);
    expect(s.clarification).toMatchObject({ name: "report_breakdown", field: "machine", args: { machine: "", issue: "" } });
    expect(s.pending).toBeNull();

    await b.onMessage(call("machine", "clarify_request", { text: "press 14", reply_language: "und" }));
    await settle(b);
    expect(s.language).toBe(language);
    expect(live.toolResponses.at(-1)!.response.status).toBe("clarify");
    expect(hasLanguageScript(String(live.toolResponses.at(-1)!.response.say), language)).toBe(true);
    expect(s.clarification).toMatchObject({ name: "report_breakdown", field: "issue", args: { machine: "press 14", issue: "" } });

    await b.onMessage(call("not-a-fault", "clarify_request", { text: "14", reply_language: "und" }));
    await settle(b);
    expect(s.clarification?.field).toBe("issue");
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);

    await b.onMessage(call("cancel", "clarify_request", { text: "cancel", reply_language: "und" }));
    await settle(b);
    expect(s.clarification).toBeNull();
    expect(s.pending).toBeNull();
    expect(count(conn, "work_orders")).toBe(0);
    expect(translated.length > 0).toBe(!["hi", "mr", "en"].includes(language));
    expect(translated.every(target => target === language)).toBe(true);
  });

function automaticWeatherQuestions(locations: (string | WeatherLocation)[] = []): Answerer {
  return answerer(AliasIndex.fromDb(freshDb()), async () => ({ kind: "answer", answer: "Plants use light to make sugars." }),
    async location => {
      locations.push(location);
      return { status: "answer", say: "Current outdoor temperature is 24 degrees Celsius.",
        answerSource: { workflow: "weather", status: "answer", text: "Weather provider", temperature_c: 24 } };
    });
}
function locationRequest(sent: [string, unknown][]): string {
  const request = sent.map(([, event]) => event as { type?: string; request_id?: string }).find(event => event.type === "weather_location_request");
  if (!request?.request_id) throw new Error("No browser location request.");
  return request.request_id;
}
const browserFix = () => ({ latitude: 18.52041, longitude: 73.85671, accuracy: 20, observedAt: Date.now() });

test("weather waits for automatic browser acquisition and resumes the same tool without exposing coordinates", async () => {
  const locations: (string | WeatherLocation)[] = [];
  const { b, live, sent } = makeBridge(undefined, undefined, automaticWeatherQuestions(locations));
  try {
    await b.onMessage(call("weather", "get_weather", { question: "Temperature here?" }));
    await sleep(0);
    expect(live.toolResponses).toHaveLength(0);
    expect(locations).toHaveLength(0);
    b.setWeatherLocation(browserFix(), locationRequest(sent));
    await settle(b);
    expect(locations).toEqual([expect.objectContaining({ latitude: 18.52, longitude: 73.857 })]);
    expect(live.toolResponses).toHaveLength(1);
    expect(live.toolResponses[0]).toMatchObject({ id: "weather", response: { status: "answer" } });
    expect(live.toolResponses[0].response).not.toHaveProperty("needsBrowserLocation");
    expect(JSON.stringify(live.toolResponses)).not.toContain("18.52");
    expect(() => b.setWeatherLocation(browserFix(), locationRequest(sent))).toThrow("no longer active");
  } finally { b.close(); }
});

test("general, plant, unsupported weather and explicit-city questions never acquire browser location", async () => {
  const { b, sent } = makeBridge(undefined, undefined, automaticWeatherQuestions());
  try {
    const questions = [
      ["ask_general_question", { question: "What is photosynthesis?" }],
      ["get_weather", { question: "What is Press 4's energy consumption?" }],
      ["get_weather", { question: "What is the humidity here?" }],
      ["get_weather", { question: "Temperature in London?", location: "London" }],
    ] as const;
    for (const [name, args] of questions) {
      await b.onMessage(call(name + args.question, name, args));
      await settle(b);
    }
    expect(sent.some(([, event]) => (event as { type?: string }).type === "weather_location_request")).toBe(false);
  } finally { b.close(); }
});

test("overlapping weather calls acquire only for the latest request and leave no unresolved acquisition", async () => {
  const { b, live, sent } = makeBridge(undefined, undefined, automaticWeatherQuestions());
  try {
    const message = new LiveServerMessage();
    message.toolCall = { functionCalls: [
      { id: "old-weather", name: "get_weather", args: { question: "Temperature here?" } },
      { id: "new-weather", name: "get_weather", args: { question: "Temperature here again?" } },
    ] };
    await b.onMessage(message);
    await sleep(0);
    expect(sent.filter(([, event]) => (event as { type?: string }).type === "weather_location_request")).toHaveLength(1);
    b.setWeatherLocation(browserFix(), locationRequest(sent));
    await settle(b);
    expect(live.toolResponses.map(response => response.id)).toEqual(["new-weather"]);
    expect(b.calls.size).toBe(0);
  } finally { b.close(); }
});

test.each(["denied", "timeout"])("automatic location %s returns city clarification, never invented weather", async mode => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const locations: (string | WeatherLocation)[] = [];
  const { b, live, sent } = makeBridge(undefined, undefined, automaticWeatherQuestions(locations));
  try {
    await b.onMessage(call("weather", "get_weather", { question: "Temperature here?" }));
    await vi.advanceTimersByTimeAsync(0);
    const id = locationRequest(sent);
    if (mode === "denied") b.setWeatherLocation(null, id);
    else await vi.advanceTimersByTimeAsync(20000);
    await settle(b);
    expect(locations).toHaveLength(0);
    expect(live.toolResponses[0]).toMatchObject({ id: "weather", response: { status: "clarify", say: expect.stringContaining("city and country") } });
    expect(() => b.setWeatherLocation(browserFix(), id)).toThrow("no longer active");
  } finally { b.close(); vi.useRealTimers(); }
});

test.each(["typed", "speech", "new-tool", "close"])("a %s change cancels pending location and rejects late fixes", async mode => {
  const { b, live, sent } = makeBridge(undefined, undefined, automaticWeatherQuestions());
  try {
    await b.onMessage(call("weather", "get_weather", { question: "Temperature here?" }));
    await sleep(0);
    const id = locationRequest(sent);
    if (mode === "typed") b.sendText("What is photosynthesis?");
    else if (mode === "speech") await b.onMessage(content({ inputTranscription: { text: "What is photosynthesis?" } }));
    else if (mode === "new-tool") await b.onMessage(call("general", "ask_general_question", { question: "What is photosynthesis?" }));
    else b.close();
    await settle(b);
    expect(live.toolResponses.some(response => response.id === "weather")).toBe(false);
    expect(sent.some(([, event]) => (event as { type?: string; request_id?: string }).type === "weather_location_cancel"
      && (event as { request_id?: string }).request_id === id)).toBe(true);
    expect(() => b.setWeatherLocation(browserFix(), id)).toThrow("no longer active");
  } finally { b.close(); }
});

test("browser location is weather-only, expires, and never enters the model tool response", async () => {
  const locations: (WeatherLocation | undefined)[] = [];
  const questions: Answerer = async (name, _args, _language, _signal, location) => {
    locations.push(location);
    return { status: "answer", say: "Source answer", answerSource: { workflow: name === "get_weather" ? "weather" : "general", status: "answer", text: "Source answer" } };
  };
  const { b, live } = makeBridge(undefined, undefined, questions);
  const observedAt = Date.now();
  b.setWeatherLocation({ latitude: 18.52041, longitude: 73.85671, accuracy: 20, observedAt });
  await b.onMessage(call("general", "ask_general_question", { question: "What is photosynthesis?" })); await settle(b);
  await b.onMessage(call("gps", "get_weather", { question: "Temperature here?" })); await settle(b);
  expect(locations[0]).toBeUndefined();
  expect(locations[1]).toMatchObject({ latitude: 18.52, longitude: 73.857 });
  expect(JSON.stringify(live.toolResponses)).not.toContain("18.52");
  expect(() => b.setWeatherLocation({ latitude: 91, longitude: 73.8, accuracy: 20, observedAt })).toThrow("invalid");
  await b.onMessage(call("invalid-fix", "get_weather", { question: "Temperature here?" })); await settle(b);
  expect(locations[2]).toBeUndefined();
  b.setWeatherLocation({ latitude: 18.52, longitude: 73.857, accuracy: 20, observedAt });
  const clock = vi.spyOn(Date, "now").mockReturnValue(observedAt + 300001);
  try {
    await b.onMessage(call("expired", "get_weather", { question: "Temperature here?" })); await settle(b);
    expect(locations[3]).toBeUndefined();
  } finally { clock.mockRestore(); b.close(); }
});

test("browser location expires on the backend even if an idle tab never sends a clear control", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const { b, sent } = makeBridge();
  try {
    b.setWeatherLocation({ latitude: 18.52, longitude: 73.857, accuracy: 20, observedAt: Date.now() });
    vi.advanceTimersByTime(300000);
    expect(sent.some(([, event]) => (event as { type?: string; status?: string }).type === "weather_location"
      && (event as { status?: string }).status === "expired")).toBe(true);
  } finally { b.close(); vi.useRealTimers(); }
});

test.each([["lookup", false], ["translation", false], ["lookup", true], ["translation", true]] as const)(
  "revocation cancels weather %s (automatically acquired: %s) without cancelling a city request", async (stage, automatic) => {
  let finish: () => void = () => {};
  let activeSignal: AbortSignal | undefined;
  const value = { status: "answer" as const, say: "Weather source", answerSource: { workflow: "weather" as const, status: "answer" as const, text: "Weather source" } };
  const questions: Answerer = async (_name, args, _language, signal, location) => {
    if (!location && args.location === undefined) return { ...value, status: "clarify", needsBrowserLocation: true };
    if (!location || stage === "translation") return value;
    activeSignal = signal;
    return new Promise(resolve => { finish = () => resolve(value); });
  };
  const translate: TranslateReply = async (_text, _language, signal) => {
    activeSignal = signal;
    return new Promise(resolve => { finish = () => resolve("हवामान"); });
  };
  const { b, live, sent } = makeBridge(undefined, translate, questions);
  if (!automatic) b.setWeatherLocation(browserFix());
  await b.onMessage(call("gps", "get_weather", { question: "Temperature here?", reply_language: stage === "translation" ? "mr" : "en" }));
  if (automatic) {
    await sleep(0);
    b.setWeatherLocation(browserFix(), locationRequest(sent));
  }
  await sleep(20);
  b.setWeatherLocation(null);
  expect(activeSignal?.aborted).toBe(true);
  finish(); await settle(b);
  expect(live.toolResponses).toHaveLength(0);
  await b.onMessage(call("city", "get_weather", { question: "Temperature in London?", location: "London", reply_language: "en" })); await settle(b);
  expect(live.toolResponses.map(response => response.id)).toEqual(["city"]);
  b.close();
});

test("a direct model answer without an authorised tool is not played or displayed", async () => {
  const { b, sent } = makeBridge();
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] },
    outputTranscription: { text: "Unverified plant facts" }, turnComplete: true }));
  expect(sent.some(([kind]) => kind === "audio")).toBe(false);
  expect(sent.some(([, payload]) => (payload as { type?: string }).type === "assistant_text")).toBe(false);
  expect(sent.some(([, payload]) => (payload as { type?: string; workflow?: string }).type === "answer_source"
    && (payload as { workflow?: string }).workflow === "unresolved")).toBe(true);
});

test("a skipped answer tool gets one routing retry, never unverified audio or an endless retry loop", async () => {
  const { b, live, sent } = makeBridge();
  b.sendText("aaj konta vaar aahe");
  const direct = content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] },
    outputTranscription: { text: "Unverified answer" }, turnComplete: true });
  await b.onMessage(direct);
  expect(live.textIn).toHaveLength(2);
  expect(live.textIn[1].turns[0].parts[0].text).toContain("matching declared tool");
  await b.onMessage(direct);
  expect(live.textIn).toHaveLength(2);
  expect(sent.filter(([kind]) => kind === "audio")).toHaveLength(0);
  expect(sent.some(([, event]) => (event as { type?: string; status?: string }).type === "answer_source"
    && (event as { status?: string }).status === "error")).toBe(true);
  b.close();
});

test("the Marathi calendar tool uses the session timezone and deterministic localized text, not translation or GPS", async () => {
  const questions = answerer(AliasIndex.fromDb(freshDb()), undefined, undefined, () => Date.parse("2026-11-28T09:00:00Z"));
  const { b, live, s, sent } = makeBridge(undefined, async () => { throw new Error("Clock text must not require translation"); }, questions);
  s.timeZone = "Asia/Kolkata";
  await b.onMessage(call("clock", "get_current_datetime", { question: "aaj konta vaar aahe", reply_language: "mr" }));
  await settle(b);
  expect(live.toolResponses[0]).toMatchObject({ id: "clock", response: { status: "answer", say: expect.stringContaining("आज शनिवार आहे") } });
  expect(sent.some(([, event]) => (event as { type?: string }).type === "weather_location_request")).toBe(false);
  expect(sent.some(([, event]) => (event as { type?: string; workflow?: string }).type === "answer_source"
    && (event as { workflow?: string }).workflow === "clock")).toBe(true);
  b.close();
});

test.each(["typed", "speech"])("an early tool marker does not end verified audio, and a new %s turn needs a new source", async (mode) => {
  const { b, sent } = makeBridge();
  await b.onMessage(call("greet", "converse", {}));
  await settle(b);
  await b.onMessage(content({ turnComplete: true }));
  expect(sent.some(([, payload]) => (payload as { type?: string }).type === "turn_complete")).toBe(false);
  const audio = { modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } };
  await b.onMessage(content({ ...audio, turnComplete: true }));
  await b.onMessage(content({ outputTranscription: { text: "Late verified transcript" } }));
  expect(sent.filter(([kind]) => kind === "audio")).toHaveLength(1);
  expect(sent.filter(([, payload]) => (payload as { type?: string }).type === "turn_complete")).toHaveLength(1);
  expect(sent.some(([, payload]) => (payload as { text?: string }).text === "Late verified transcript")).toBe(true);
  if (mode === "typed") b.sendText("What is the stock of bearing 6205?");
  else await b.onMessage(content({ inputTranscription: { text: "What is the stock of bearing 6205?" } }));
  await b.onMessage(content({ ...audio, outputTranscription: { text: "Invented stock value" }, turnComplete: true }));
  expect(sent.filter(([kind]) => kind === "audio")).toHaveLength(1);
  expect(sent.some(([, payload]) => (payload as { text?: string }).text === "Invented stock value")).toBe(false);
});

test("tool-call round trip and read-back gating", async () => {
  const { b, s, sent, live, conn } = makeBridge();
  await b.onMessage(call("c1", "report_breakdown", BREAKDOWN));
  await settle(b);
  const fr = live.toolResponses.at(-1)!;
  expect(fr.id).toBe("c1");
  expect(fr.name).toBe("report_breakdown");
  expect(fr.response.status).toBe("readback");
  expect(fr.response.say).toContain("Hydraulic Press fourteen");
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

test("localized readbacks retain the original action and require completed playback", async () => {
  const { b, s, live, conn } = makeBridge(undefined, async (text, language, _signal, labels, speech) =>
    protectReply(text, language, labels, speech).restore(`नोंद ${protectReply(text, language, labels, speech).masked}`));
  s.language = "mr";
  await b.onMessage(call("native", "report_breakdown", { ...BREAKDOWN, machine: "प्रेस चौदा" }));
  await settle(b);
  expect(live.toolResponses[0].response.say).toContain("Hydraulic Press fourteen");
  expect(s.pending?.action.machineId).toBe("MCH-014");
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(false);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  await b.onMessage(call("confirm-native", "user_reply", { text: "होय" }));
  await settle(b);
  expect(count(conn, "work_orders")).toBe(1);
});

test("number-language changes retain the action but reject stale playback completion before new readback audio", async () => {
  const { b, s, live, conn } = makeBridge();
  await b.onMessage(call("original-readback", "report_breakdown", { ...BREAKDOWN, reply_language: "mr" }));
  await settle(b);
  const action = JSON.stringify(s.pending!.action), fingerprint = s.pending!.fingerprint;
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(true);
  await b.onMessage(content({ inputTranscription: { text: "आईडी के इंग्लिश डिजिट्स समझ नहीं आते। आईडी के अंक हिंदी में दोबारा सुनाइए।", finished: true } }));
  await b.onMessage(call("new-digit-language", "set_number_speech", { text: "two one zero zero six one nine five", reply_language: "hi" }));
  await settle(b);
  expect(live.toolResponses.at(-1)?.response.status).toBe("readback_again");
  expect(live.toolResponses.at(-1)?.response.say).toContain("छह दो शून्य पाँच");
  expect(JSON.stringify(s.pending!.action)).toBe(action);
  expect(s.pending!.fingerprint).toBe(fingerprint);
  expect(s.language).toBe("mr");
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(false);
  expect(count(conn, "work_orders")).toBe(0);
  expect(count(conn, "part_requests")).toBe(0);
  b.close();
});

test.each([
  ["इसी पार्ट का CMMS पार्ट आईडी और स्टोरेज बिन भी बोलकर बताइए।", true],
  ["आईडी मत बोलिए, सिर्फ स्टॉक बताइए।", false],
])("explicit spoken ID requests cannot disappear into omitted model flags: %s", async (text, includeRecordId) => {
  const { b, c, s, live, conn } = makeBridge();
  s.language = "hi";
  const propose = vi.spyOn(c, "propose").mockImplementation(async (_session, _name, args) => ({
    status: "answer", say: "fixture",
    operation: { kind: "stock", label: "Demo Bearing 6206", quantity: 24, recordId: "21006195",
      includeRecordId: args?.include_record_id === true },
  }));
  await b.onMessage(content({ inputTranscription: { text, finished: true } }));
  await b.onMessage(call("source-id-request", "check_stock", { part: "Demo Bearing 6206" }));
  await settle(b);
  expect(propose.mock.calls[0][2]?.include_record_id).toBe(includeRecordId);
  const spoken = String(live.toolResponses.at(-1)?.response.say);
  expect(spoken.includes("two one zero zero six one nine five")).toBe(includeRecordId);
  expect(spoken).toContain("twenty four");
  expect(count(conn, "work_orders")).toBe(0);
  b.close();
});

test("common Hindi stock, readbacks, replay, cancellation and receipts use local templates with fresh data", async () => {
  const translate = vi.fn<TranslateReply>(async () => { throw new Error("A template must not call translation."); });
  const { b, s, live, sent, conn } = makeBridge(undefined, translate);
  await b.onMessage(call("stock", "check_stock", { part: "bearing 6205", reply_language: "hi" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("Bearing six two zero five");
  conn.prepare("UPDATE parts SET stock=0 WHERE id='BRG-6205'").run();
  await b.onMessage(call("fresh-stock", "check_stock", { part: "bearing 6205", reply_language: "hi" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("zero पीस स्टॉक में");
  s.utterance = { pcm: silence(), task: null };
  await b.onMessage(call("fault", "report_breakdown", { machine: "press 14", issue: "तेल लीक हो रहा है", reply_language: "hi" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("तेल लीक हो रहा है");
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  await b.onMessage(call("repeat", "user_reply", { text: "आपने क्या सुना?", reply_language: "hi" })); await settle(b);
  expect(s.readbackPlayed).toBe(false);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  await b.onMessage(call("early", "user_reply", { text: "हाँ", reply_language: "hi" })); await settle(b);
  expect(count(conn, "work_orders")).toBe(0);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  await b.onMessage(call("yes", "user_reply", { text: "हाँ", reply_language: "hi" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("वर्क ऑर्डर");
  expect(count(conn, "work_orders")).toBe(1);
  s.utterance = { pcm: silence(), task: null };
  await b.onMessage(call("other", "report_breakdown", { machine: "press 4", issue: "आवाज आ रही है", reply_language: "hi" })); await settle(b);
  await b.onMessage(call("no", "user_reply", { text: "नहीं", reply_language: "hi" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("रद्द");
  expect(translate).not.toHaveBeenCalled();
  expect(sent.some(([, event]) => (event as { source?: string }).source === "template")).toBe(true);
  b.close();
});

test("Marathi operational requests survive a down translator without accepting a machine name as a fault", async () => {
  const translate = vi.fn<TranslateReply>(async () => { throw Object.assign(new Error("Unavailable"), { status: 429 }); });
  const { b, c, s, live, conn } = makeBridge(undefined, translate);
  c.cfg.cmmsProvider = "maintainx";
  await b.onMessage(call("stock-mr", "check_stock", { part: "bearing 6205", reply_language: "mr" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("thirty eight नग उपलब्ध");
  conn.prepare("UPDATE parts SET stock=0 WHERE id='BRG-6205'").run();
  await b.onMessage(call("fresh-mr", "check_stock", { part: "bearing 6205", reply_language: "mr" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("zero नग उपलब्ध");
  await b.onMessage(call("missing-mr", "report_breakdown", { machine: "", issue: "", reply_language: "mr" })); await settle(b);
  await b.onMessage(content({ turnComplete: true }));
  await b.onMessage(call("machine-mr", "clarify_request", { text: "प्रेस चौदा", reply_language: "mr" })); await settle(b);
  await b.onMessage(call("not-fault-mr", "clarify_request", { text: "प्रेस चौदा", reply_language: "mr" })); await settle(b);
  expect(s.clarification?.field).toBe("issue");
  expect(s.pending).toBeNull();
  expect(live.toolResponses.at(-1)?.response.say).toContain("समस्या");
  await b.onMessage(call("fault-mr", "clarify_request", { text: "तेल गळत आहे", reply_language: "mr" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.status).toBe("readback");
  expect(live.toolResponses.at(-1)?.response.say).toContain("तेल गळत आहे");
  expect(s.pending?.action.issue).toBe("तेल गळत आहे");
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(false);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  await b.onMessage(call("confirm-mr", "user_reply", { text: "प्रेस चौदा", reply_language: "mr" })); await settle(b);
  expect(count(conn, "work_orders")).toBe(1);
  expect(live.toolResponses.at(-1)?.response.say).toContain("कार्य आदेश");
  await b.onMessage(call("next-mr", "report_breakdown", { machine: "press 4", issue: "आवाज येत आहे", reply_language: "mr" })); await settle(b);
  await b.onMessage(call("cancel-mr", "user_reply", { text: "नाही", reply_language: "mr" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("रद्द");
  expect(count(conn, "work_orders")).toBe(1);
  expect(translate).not.toHaveBeenCalled();
  b.close();
});

test("a receipt translation outage preserves the completed operation and never retries its mutation", async () => {
  let translations = 0;
  const translate: TranslateReply = async (text, language, _signal, labels, speech) => {
    if (++translations > 1) throw Object.assign(new Error("Unavailable"), { status: 429, code: "RESOURCE_EXHAUSTED" });
    const reply = protectReply(text, language, labels, speech);
    return reply.restore(`विवरण ${reply.masked}`);
  };
  const { b, c, s, live, conn } = makeBridge(undefined, translate);
  const execute = c.executor.execute.bind(c.executor);
  const mutation = vi.spyOn(c.executor, "execute").mockImplementation(async (a, opts) => ({ ...await execute(a, opts), externalStatus: "FUTURE_STATE" }));
  await b.onMessage(call("receipt-start", "report_breakdown", { ...BREAKDOWN, reply_language: "hi" })); await settle(b);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  await b.onMessage(call("receipt-confirm", "user_reply", { text: "haan", reply_language: "hi" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response).toMatchObject({ status: "executed", operation_status: "executed", reply_status: "unavailable" });
  expect(count(conn, "work_orders")).toBe(1);
  expect(mutation).toHaveBeenCalledTimes(1);
  const failure = conn.prepare("SELECT payload FROM audit WHERE kind='reply_translation_failed'").get();
  expect(JSON.parse(String(failure?.payload))).toMatchObject({ operation_status: "executed", failure: { http_status: 429, code: "RESOURCE_EXHAUSTED" } });
  await b.onMessage(call("receipt-repeat", "user_reply", { text: "haan", reply_language: "hi" })); await settle(b);
  expect(mutation).toHaveBeenCalledTimes(1);
  expect(s.pending).toBeNull();
  b.close();
});

test("dynamic fault text retains protected translation and English digits without changing the action", async () => {
  const translate = vi.fn<TranslateReply>(async (text, language, _signal, labels, speech, englishDigits) => {
    expect(englishDigits).toBe(true);
    const protectedReply = protectReply(text, language, labels, speech, englishDigits);
    return protectedReply.restore("विवरण " + protectedReply.masked);
  });
  const { b, s, live } = makeBridge(undefined, translate);
  await b.onMessage(call("english-fault", "report_breakdown", { machine: "press 14", issue: "Error code 2 is displayed", reply_language: "hi" })); await settle(b);
  expect(translate).toHaveBeenCalledTimes(1);
  expect(live.toolResponses.at(-1)?.response.say).toContain("Error code two is displayed");
  expect(s.pending?.action.issue).toBe("Error code 2 is displayed");
  b.close();
});

test("voice auditions declare only the sample tool and cannot execute actions or capture microphone input", async () => {
  const translate = vi.fn<TranslateReply>();
  const { b, c, s, live, conn } = makeBridge(undefined, translate);
  c.cfg.voiceAudition = true;
  c.cfg.voice = "Sulafat";
  const declarations = (b.liveConfig().tools as { functionDeclarations: { name: string }[] }[])[0].functionDeclarations;
  expect(declarations.map(tool => tool.name)).toEqual(["audition_voice"]);
  b.playVoiceSample("hi");
  expect(live.textIn.at(-1)?.turns[0].parts[0].text).toContain("audition_voice");
  expect(live.audioIn).toHaveLength(0);
  await b.onMessage(call("not-allowed", "report_breakdown", BREAKDOWN)); await settle(b);
  expect(s.pending).toBeNull();
  await b.onMessage(call("sample", "audition_voice", { reply_language: "hi" })); await settle(b);
  expect(live.toolResponses.at(-1)?.response.say).toContain("आवाज़ का नमूना");
  expect(count(conn, "work_orders")).toBe(0);
  expect(translate).not.toHaveBeenCalled();
  b.close();
});

test("authorised audio streams before turn completion, without waiting for the whole output", async () => {
  const { b, sent } = makeBridge();
  await b.onMessage(call("hello", "converse", {})); await settle(b);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  expect(sent.filter(([kind]) => kind === "audio")).toHaveLength(1);
  expect(sent.some(([, event]) => (event as { type?: string }).type === "turn_complete")).toBe(false);
  b.close();
});

test("an interrupted readback can be explicitly repeated, but stale yes never restores or confirms it", async () => {
  const { b, s, conn } = makeBridge();
  await b.onMessage(call("fault", "report_breakdown", BREAKDOWN)); await settle(b);
  await b.onMessage(content({ interrupted: true }));
  expect(s.pending).toBeNull();
  await b.onMessage(call("stale-yes", "user_reply", { text: "haan" })); await settle(b);
  expect(s.pending).toBeNull();
  expect(count(conn, "work_orders")).toBe(0);
  await b.onMessage(call("question", "user_reply", { text: "What did you hear?" })); await settle(b);
  expect(s.pending?.action.issue).toBe(BREAKDOWN.issue);
  expect(s.readbackPlayed).toBe(false);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  await b.onMessage(call("fresh-yes", "user_reply", { text: "haan" })); await settle(b);
  expect(count(conn, "work_orders")).toBe(1);
  b.close();
});

test("detected languages switch per turn in one session and ambiguous turns retain the last language", async () => {
  const translated: string[] = [];
  const { b, s, live, conn } = makeBridge(undefined, async (text, language, _signal, labels, speech) => {
    translated.push(language);
    const protectedReply = protectReply(text, language, labels, speech);
    const prefix = { en: "Note", hi: "उत्तर", mr: "नोंद", bn: "নথি", ta: "பதிவு", te: "పత్రం" }[language];
    return protectedReply.restore(`${prefix} ${protectedReply.masked}`);
  });
  for (const [i, language] of ["en", "hi", "mr", "bn", "ta", "te", "und", "en"].entries()) {
    await b.onMessage(call(`conversation-${i}`, "converse", { reply_language: language }));
    await settle(b);
  }
  expect(translated).toEqual([]);
  for (const [i, language] of ["en", "hi", "mr", "bn", "ta", "te", "te", "en"].entries()) {
    expect(hasLanguageScript(String(live.toolResponses[i].response.say), language as typeof s.language)).toBe(true);
  }
  expect(s.language).toBe("en");
  expect(live.toolResponses).toHaveLength(8);
  expect(count(conn, "work_orders")).toBe(0);
  const declarations = (b.liveConfig().tools as { functionDeclarations: { parametersJsonSchema: { required: string[] } }[] }[])[0].functionDeclarations;
  expect(declarations.every(d => d.parametersJsonSchema.required.includes("reply_language"))).toBe(true);
});

test.each([
  ["bn", "প্রেস চৌদ্দ", "হ্যাঁ", "নথি"],
  ["ta", "பிரஸ் பதினான்கு", "ஆம்", "பதிவு"],
  ["te", "ప్రెస్ పద్నాలుగు", "అవును", "పత్రం"],
] as const)("%s readbacks retain machine identity and require audio completion before native confirmation", async (language, machine, yes, prefix) => {
  const { b, s, live, conn } = makeBridge(undefined, async (text, target, _signal, labels, speech) => {
    const reply = protectReply(text, target, labels, speech);
    return reply.restore(`${prefix} ${reply.masked}`);
  });
  await b.onMessage(call("native-readback", "report_breakdown", { ...BREAKDOWN, machine, reply_language: language }));
  await settle(b);
  expect(s.language).toBe(language);
  expect(s.pending?.action.machineId).toBe("MCH-014");
  expect(live.toolResponses[0].response.status).toBe("readback");
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(false);
  expect(count(conn, "work_orders")).toBe(0);
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  b.onPlaybackDone();
  await b.onMessage(call("native-confirmation", "user_reply", { text: yes, reply_language: "und" }));
  await settle(b);
  expect(count(conn, "work_orders")).toBe(1);
  expect(s.language).toBe(language);
});

test("invalid language metadata cannot execute a plant action", async () => {
  const { b, s, live, conn } = makeBridge();
  await b.onMessage(call("bad-language", "report_breakdown", { ...BREAKDOWN, reply_language: "fr" }));
  await settle(b);
  expect(live.toolResponses[0].response.status).toBe("error");
  expect(s.pending).toBeNull();
  expect(count(conn, "work_orders")).toBe(0);
});

test("a general question supersedes a pending action without confirming it or translating an already localized answer", async () => {
  let translations = 0;
  const questions: Answerer = async () => ({ status: "answer", say: "सामान्य माहिती: झाडे प्रकाश वापरतात.", localized: true,
    answerSource: { workflow: "general", status: "answer", text: "सामान्य माहिती" } });
  const { b, s, live, sent, conn } = makeBridge(undefined, async () => { translations++; throw new Error("Must not translate twice"); }, questions);
  await b.onMessage(call("action", "report_breakdown", BREAKDOWN));
  await settle(b);
  await b.onMessage(call("general", "ask_general_question", { question: "Photosynthesis?", reply_language: "mr" }));
  await settle(b);
  expect(s.pending).toBeNull();
  expect(live.toolResponses.at(-1)!.response.say).toContain("सामान्य");
  expect(translations).toBe(0);
  expect(sent.some(([kind, payload]) => kind === "event" && (payload as { type: string }).type === "answer_source")).toBe(true);
  expect(count(conn, "work_orders")).toBe(0);
});

test("failed live data does not generate an invented fallback answer", async () => {
  const { b, live, conn } = makeBridge(undefined, undefined, async () => { throw new Error("Provider failed"); });
  await b.onMessage(call("weather", "get_weather", { question: "Temperature?", location: "Pune" }));
  await settle(b);
  expect(live.toolResponses[0].response.status).toBe("error");
  expect(live.toolResponses[0].response.say).not.toMatch(/\d/);
  expect(count(conn, "work_orders")).toBe(0);
});

test.each([["write", false], ["write", true], ["symptom", false], ["symptom", true]] as const)(
  "an external answer superseded by %s stays silent even if its provider finishes later (failure=%s)", async (intent, fails) => {
  let finish: () => void = () => {};
  const questions: Answerer = () => new Promise((resolve, reject) => {
    finish = () => fails ? reject(new Error("Late provider failure")) : resolve({ status: "answer", say: "Old general answer", localized: true,
      answerSource: { workflow: "general", status: "answer", text: "Old general answer" } });
  });
  const { b, s, live } = makeBridge(undefined, undefined, questions);
  await b.onMessage(call("old-question", "ask_general_question", { question: "What is photosynthesis?" }));
  await sleep(20);
  await b.onMessage(call("new-action", "report_breakdown", BREAKDOWN,
    intent === "symptom" ? "The machine is making a noise" : undefined));
  await sleep(20);
  finish();
  await settle(b);
  expect(live.toolResponses.map(response => response.id)).toEqual(["new-action"]);
  if (intent === "write") expect(s.pending?.action.machineId).toBe("MCH-014");
  else {
    expect(s.symptom?.phase).toBe("sound");
    expect(s.pending).toBeNull(); expect(s.clarification).toBeNull();
  }
});

test("casual conversation cannot replace or acknowledge a pending readback", async () => {
  const { b, s, live, sent, conn } = makeBridge();
  await b.onMessage(call("pending", "report_breakdown", BREAKDOWN));
  await settle(b);
  const pending = s.pending;
  await b.onMessage(call("greeting", "converse", { reply_language: "und" }));
  await settle(b);
  expect(live.toolResponses.at(-1)!.response.say).toBe("");
  await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
  expect(sent.some(([kind]) => kind === "audio")).toBe(false);
  b.onPlaybackDone();
  expect(s.pending).toBe(pending);
  expect(s.readbackPlayed).toBe(false);
  expect(count(conn, "work_orders")).toBe(0);
});

test("failed localization invalidates the readback and cannot authorize a write", async () => {
  const { b, s, live, sent, conn } = makeBridge(undefined, async () => { throw new Error("Invalid translation"); });
  s.language = "hi";
  await b.onMessage(call("failed-native", "report_breakdown", BREAKDOWN));
  await settle(b);
  expect(live.toolResponses[0].response.status).toBe("error");
  expect(String(live.toolResponses[0].response.say)).toContain("अनुवाद");
  expect(s.pending).toBeNull();
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(false);
  expect(sent.some(([kind, payload]) => kind === "event" && (payload as { operation_status?: string }).operation_status === "readback")).toBe(true);
  expect(count(conn, "work_orders")).toBe(0);
});

test("cancelled localization cannot send a late reply or leave a confirmable action", async () => {
  let release: (text: string) => void = () => {};
  const { b, s, live } = makeBridge(undefined, () => new Promise(resolve => { release = resolve; }));
  s.language = "hi";
  await b.onMessage(call("slow-native", "report_breakdown", BREAKDOWN));
  await sleep(20);
  await b.onMessage({ toolCallCancellation: { ids: ["slow-native"] } } as unknown as LiveServerMessage);
  release("उत्तर");
  await settle(b);
  expect(live.toolResponses).toEqual([]);
  expect(s.pending).toBeNull();
});

test("a superseded localized readback cannot acknowledge a replacement action", async () => {
  const releases: ((text: string) => void)[] = [];
  const { b, s, live } = makeBridge(undefined, () => new Promise(resolve => { releases.push(resolve); }));
  s.language = "hi";
  await b.onMessage(call("old-native", "report_breakdown", BREAKDOWN));
  await sleep(20);
  await b.onMessage(call("replacement", "report_breakdown", { ...BREAKDOWN, machine: "press 4" }));
  await sleep(20);
  expect(releases).toHaveLength(2);
  releases[0]("पुराना उत्तर");
  releases[1]("नया उत्तर");
  await settle(b);
  expect(live.toolResponses.map(r => r.id)).toEqual(["replacement"]);
  expect(s.pending?.action.machineId).toBe("MCH-004");
  b.close();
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

test("typed questions enter the same Live session without requiring microphone audio", () => {
  const { b, live } = makeBridge();
  const text = "Machine: press 14\nQuestion: Where is the inventory label?";
  b.sendText(text);
  expect(live.textIn).toEqual([{ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true }]);
  expect(live.audioIn).toEqual([]);
  expect(() => b.sendText("")).toThrow("text question");
  b.live = null;
  expect(() => b.sendText(text)).toThrow("not ready");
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
  const b = new LiveBridge(c.cfg, c, s, (kind, payload) => sent.push([kind, payload]), fakeClient as never,
    undefined, undefined, async () => Buffer.alloc(4800));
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
  expect((err![1] as { connection_closed?: boolean }).connection_closed).toBe(true);
  expect(b.live).toBeNull();
  expect(() => b.sendText("What day is it?")).toThrow("not ready");
  const previous = sent.length;
  await b.onMessage(content({ outputTranscription: { text: "Late closed-session answer" }, turnComplete: true }));
  expect(sent).toHaveLength(previous);
});

test("the Live config carries the tools and the VAD settings", () => {
  const { b } = makeBridge();
  const cfg = b.liveConfig();
  const names = (cfg.tools as { functionDeclarations: { name: string }[] }[])[0].functionDeclarations.map((f) => f.name);
  expect(names).toEqual(["dialogue_turn"]);
  expect(cfg.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs).toBe(650);
  expect(cfg.realtimeInputConfig?.automaticActivityDetection?.startOfSpeechSensitivity).toBe("START_SENSITIVITY_HIGH");
  expect(cfg.realtimeInputConfig?.automaticActivityDetection?.endOfSpeechSensitivity).toBe("END_SENSITIVITY_LOW");
  expect(cfg.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe("Sulafat");
  expect(String(cfg.systemInstruction)).not.toContain("every numeric digit is spoken as its individual ENGLISH");
  expect(String(cfg.systemInstruction)).toContain("identifier digits, quantities, leading zeros, signs, qualifiers, negations and warnings must remain intact");
  expect(String(cfg.systemInstruction)).toContain("Never add emotions");
  expect(String(cfg.systemInstruction)).toContain("announce an unsent request as submitted");
});

test("mixed public and disabled-document answers remain separately attributed without a web fallback for missing plant evidence", async () => {
  const queries: string[] = [];
  const { b, live, conn, sent } = makeBridge(undefined, undefined, undefined, async query => {
    queries.push(query);
    return { source: "web", status: "answer", text: "Public energy research exists.",
      citations: [{ title: "Public research source", url: "https://example.org/research" }] };
  });
  try {
    b.sendText("Check latest public energy research and the approved Press 4 documents.");
    await b.onMessage(call("mixed", "answer_with_sources", { action: "ask", requests: [
      { source: "web", question: "latest public energy research" },
      { source: "documents", question: "approved document", machine: "Press 4" },
    ], reply_language: "en" }));
    await settle(b);
    const response = live.toolResponses.at(-1)!.response;
    expect(response.status).toBe("partial");
    const source = sent.map(([, event]) => event as { type?: string; components?: { source: string; status: string; text: string }[] })
      .find(event => event.type === "answer_source" && event.components);
    expect(source?.components?.[1]).toMatchObject({ source: "documents", status: "unavailable" });
    expect(source?.components?.[1].text).toContain("not ready");
    expect(queries).toEqual(["latest public energy research"]);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("source composition cannot dispatch a write or send private record facts to public search", async () => {
  let queries = 0;
  const { b, live, conn } = makeBridge(undefined, undefined, undefined, async () => {
    queries++; throw new Error("No private search allowed");
  });
  try {
    for (const requests of [
      [{ source: "cmms", operation: "set_ticket_status", question: "mark done" }],
      [{ source: "web", question: "Press 14 hydraulic leak" }],
    ]) {
      b.sendText("Press 14 hydraulic leak");
      await b.onMessage(call(String(queries) + JSON.stringify(requests), "answer_with_sources", { action: "ask", requests, reply_language: "en" }));
      await settle(b);
      expect(live.toolResponses.at(-1)!.response.status).toBe("error");
    }
    expect(queries).toBe(0);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("standalone public search uses actual native-language words, never the model's translation or private stock question", async () => {
  const queries: string[] = [];
  const { b, live, conn } = makeBridge(undefined, undefined, undefined, async question => {
    queries.push(question); return { source: "web", status: "answer", text: "Public research." };
  });
  try {
    const actual = "वेब पर लेटेस्ट ऑफिशियल एनर्जी मैनेजमेंट स्टैंडर्ड खोजिए।";
    b.sendText(actual);
    await b.onMessage(call("public-original", "answer_with_sources", { action: "ask", requests: [
      { source: "web", question: "latest official energy management standard" },
    ] }));
    await settle(b);
    expect(queries).toEqual([actual]);
    b.sendText("सीएमएमएस स्टॉक twenty four खोजिए");
    await b.onMessage(call("private-original", "answer_with_sources", { action: "ask", requests: [
      { source: "web", question: "latest official energy management standard" },
    ] }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("error");
    expect(queries).toEqual([actual]);
  } finally { b.close(); conn.close(); }
});

test("source number preferences rerender cached public identifiers without another search and never approve a pending write", async () => {
  let queries = 0;
  const { b, s, live, conn } = makeBridge(undefined, undefined, undefined, async () => {
    queries++;
    return { source: "web", status: "answer", text: "The public code is X007. It lists 24 units." };
  });
  try {
    b.sendText("latest public energy research");
    await b.onMessage(call("public", "answer_with_sources", { action: "ask", requests: [
      { source: "web", question: "latest public energy research" },
    ] }));
    await settle(b);
    await b.onMessage(call("unsupported-digits", "set_number_speech", { text: "identifier digits in French" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("clarify");
    await b.onMessage(call("digits", "set_number_speech", { text: "identifier digits in Hindi" }));
    await settle(b);
    expect(queries).toBe(1);
    expect(live.toolResponses.at(-1)?.response.say).toContain("शून्य शून्य सात");
    expect(live.toolResponses.at(-1)?.response.say).toContain("twenty four");
    await b.onMessage(call("pending", "report_breakdown", BREAKDOWN));
    await settle(b);
    const fingerprint = s.pending!.fingerprint;
    await b.onMessage(call("source-during-pending", "answer_with_sources", { action: "submit" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("error");
    await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: Buffer.from([0, 1]).toString("base64") } }] } }));
    b.onPlaybackDone();
    expect(s.readbackPlayed).toBe(false);
    expect(s.pending!.fingerprint).toBe(fingerprint);
    await b.onMessage(content({ turnComplete: true }));
    await b.onMessage(call("new-digits", "set_number_speech", { text: "identifier digits in English" }));
    await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("readback_again");
    expect(s.pending!.fingerprint).toBe(fingerprint);
    b.onPlaybackDone();
    expect(s.readbackPlayed).toBe(false);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("several document excerpts are introduced once and each source is named once", async () => {
  const env = setup();
  const knowledge = new Knowledge(env.conn, env.index, new DemoKnowledgeProvider());
  await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  const doc = await knowledge.ingest(demoEngineer, { ...demoManifest(), title: "press-four_label-guide" },
    syntheticPdf(["The inventory label is on the blue folder.", "The inventory label copy is in the blue folder sleeve."]));
  await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
  const { c, s } = env.make();
  c.cfg.ragTransferApproved = true;
  const withKnowledge = new Chaukas(c.cfg, env.conn, env.index, c.sl, c.stats, knowledge);
  s.identity = demoReader;
  s.language = "hi";
  const b = new LiveBridge(c.cfg, withKnowledge, s, () => {}, null);
  const live = new FakeLive(); b.live = live;
  try {
    b.sendText("Where is the inventory label on press 4?");
    await b.onMessage(dialogueCall("knowledge", "ask_info", "ask_plant_knowledge",
      { machine: "press 4", query: "Where is the inventory label?" }, "hi"));
    await settle(b);
    const say = String(live.toolResponses[0].response.say);
    expect(say).toContain("blue folder.");
    expect(say).toContain("blue folder sleeve.");
    expect(say.split("approve हुए doc में लिखा है").length - 1).toBe(1);
    expect(say).toContain("press four label guide");
    expect(say).not.toContain("press-four");
  } finally { b.close(); env.conn.close(); }
});

test.each([
  [false, "en"], [true, "en"], [false, "hi"], [true, "hi"], [false, "mr"], [true, "mr"],
  [false, "bn"], [true, "bn"], [false, "ta"], [true, "ta"], [false, "te"], [true, "te"],
] as const)("knowledge citations stay in the browser and voice excerpts require transfer approval (%s, %s)", async (approved, language) => {
  const env = setup();
  const provider = new DemoKnowledgeProvider();
  const knowledge = new Knowledge(env.conn, env.index, provider);
  await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  const doc = await knowledge.ingest(demoEngineer, demoManifest(), syntheticPdf(["The inventory label is on the blue folder."]));
  await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
  const { c, s } = env.make();
  c.cfg.ragTransferApproved = approved;
  const { Chaukas } = await import("../src/pipeline.js");
  const withKnowledge = new Chaukas(c.cfg, env.conn, env.index, c.sl, c.stats, knowledge);
  s.identity = demoReader;
  s.language = language;
  const events: Record<string, unknown>[] = [];
  const translationInputs: string[] = [];
  const publicQueries: string[] = [];
  const b = new LiveBridge(c.cfg, withKnowledge, s, (kind, payload) => {
    if (kind === "event" && !Buffer.isBuffer(payload)) events.push(payload);
  }, null, async (text, locale, _signal, labels, speech) => {
    translationInputs.push(text);
    const protectedReply = protectReply(text, locale, labels, speech);
    const prefix = { en: "Note", hi: "उत्तर", mr: "नोंद", bn: "নথি", ta: "பதிவு", te: "పత్రం" }[locale];
    return protectedReply.restore(`${prefix} ${protectedReply.masked}`);
  }, undefined, undefined, async question => {
    publicQueries.push(question);
    return { source: "web", status: "answer", text: "Public energy research is available.",
      citations: [{ title: "Public research", url: "https://example.org/research" }] };
  });
  const live = new FakeLive(); b.live = live;
  const config = b.liveConfig();
  expect(JSON.stringify(config.tools)).toContain("ask_plant_knowledge");
  b.sendText("Where is the label on press 4?");
  await b.onMessage(dialogueCall("knowledge", "ask_info", "ask_plant_knowledge",
    { machine: "press 4", query: "Where is the label?" }, language));
  await settle(b);
  expect(Object.keys(live.toolResponses[0].response).sort()).toEqual(["say", "status"]);
  expect(live.toolResponses[0].response.status).toBe(approved ? "answer" : "blocked");
  expect(JSON.stringify(live.toolResponses[0].response).includes("blue folder")).toBe(approved);
  expect(translationInputs.some(text => text.includes("blue folder"))).toBe(false);
  if (approved) {
    expect(String(live.toolResponses[0].response.say)).toContain("blue folder");
    const sources = events.filter(e => e.type === "answer_source").at(-1)?.components;
    expect(JSON.stringify(sources)).toContain("revision 2, page 1");
    if (language === "hi") {
      expect(String(live.toolResponses[0].response.say)).toContain("approve हुए doc में लिखा है: The inventory label is on the blue folder.");
      expect(String(live.toolResponses[0].response.say)).toContain("रिविज़न two, पेज one");
      expect(JSON.stringify(sources)).toContain('"quote":"The inventory label is on the blue folder."');
    }
  }
  expect(events.find((e) => e.type === "knowledge")).toMatchObject({ status: "success", evidence: [{ revision: "2", page_start: 1 }] });
  b.sendText("Check the label and latest public energy research");
  await b.onMessage(dialogueCall("mixed", "ask_info", "answer_with_sources", { action: "ask", requests: [
    { source: "documents", machine: "press 4", question: "Where is the label?" },
    { source: "web", question: "latest public energy research" },
  ] }, language));
  await settle(b);
  expect(live.toolResponses[1].response.status).toBe(approved ? "answer" : "partial");
  expect(publicQueries).toEqual(["latest public energy research"]);
  expect(JSON.stringify(live.toolResponses[1].response).includes("blue folder")).toBe(approved);
  b.sendText("Missing information for press 4?");
  await b.onMessage(dialogueCall("no-evidence", "ask_info", "ask_plant_knowledge",
    { machine: "press 4", query: "Missing information?" }, language));
  await settle(b);
  expect(live.toolResponses[2].response.status).toBe("blocked");
  expect(String(live.toolResponses[2].response.say)).toContain(language === "hi" ? "साफ़ जवाब नहीं मिला" : "sufficient");
  expect(String(live.toolResponses[2].response.say)).not.toContain("excerpts are available");
  b.onPlaybackDone();
  expect(s.readbackPlayed).toBe(false);
  expect(count(env.conn, "work_orders")).toBe(0);
  b.close();
  env.conn.close();
});

test("ASR fragments join with a separator only at a sentence end or a script switch", () => {
  expect(joinTranscript("What's the weather today?", "मोटर पार्ट से")).toBe("What's the weather today? मोटर पार्ट से");
  expect(joinTranscript("Hydraulic", "मोटर")).toBe("Hydraulic मोटर");
  expect(joinTranscript("Hydr", "aulic")).toBe("Hydraulic");
  expect(joinTranscript("Hydraulic", " Press")).toBe("Hydraulic Press");
  expect(joinTranscript("", "Press")).toBe("Press");
});

test("AUDIO a new utterance while a weather city prompt is pending is interpreted on its own, never glued", async () => {
  const { b, s, live, sent, conn } = makeBridge(undefined, undefined, automaticWeatherQuestions());
  s.requireAudioEvidence = true; s.utterance = null;
  const observe = (machine: string, description: string) => ({ action: "observe", symptom_type: "sound", machine, reply_language: "hi",
    turn: { kind: "observation", purpose: "information", observations: { description } } });
  try {
    await nativeWorker(b, "What's the weather today?");
    await b.onMessage(call("weather", "get_weather", { question: "What's the weather today?" }));
    await sleep(0);
    b.setWeatherLocation(null, locationRequest(sent));
    await settle(b);
    expect(live.toolResponses.at(-1)?.id).toBe("weather");
    const motor = "मोटर पार्ट से बहुत आवाज आ रही है। क्या करूं?";
    await nativeWorker(b, motor);
    await b.onMessage(call("motor", "discuss_fault", observe("मोटर पार्ट", "बहुत आवाज आ रही है"))); await settle(b);
    let response = live.toolResponses.at(-1)!.response;
    expect(response.status).toBe("clarify");
    expect(String(response.say)).not.toContain(voiceIntentFailure("hi"));
    expect(s.symptom).toMatchObject({ phase: "machine", lastInput: motor });
    const clarification = "मोटर पार्ट में से बहुत आवाज आ रही है।";
    await nativeWorker(b, clarification);
    await b.onMessage(call("motor-again", "discuss_fault", observe("मोटर पार्ट", "बहुत आवाज आ रही है"))); await settle(b);
    response = live.toolResponses.at(-1)!.response;
    expect(response.status).toBe("clarify");
    expect(String(response.say)).not.toContain(voiceIntentFailure("hi"));
    expect(s.symptom?.lastInput).toBe(clarification);
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test.each([["Hydraulic Press की कितनी यूनिट्स हैं?", "Hydraulic Press"], ["हाइड्रोलिक प्रेस की कितनी यूनिट्स हैं?", "हाइड्रोलिक प्रेस"]])(
  "a named group count resolves against record-derived groups: %s", async (question, group) => {
    const { b, live, conn } = makeBridge();
    try {
      b.sendText(question);
      await b.onMessage(call("count", "query_assets", { question, intent: "count", count_scope: "group", group, reply_language: "hi",
        turn: { kind: "question", purpose: "information" } })); await settle(b);
      const response = live.toolResponses.at(-1)!.response, say = String(response.say);
      expect(response.status).toBe("answer");
      expect(say).toContain("Hydraulic Press four"); expect(say).toContain("Hydraulic Press fourteen");
      expect(say).not.toContain("Drill"); expect(say).not.toContain("मोटर");
    } finally { b.close(); conn.close(); }
  });

test("an unregistered group count names the registered types and no notice suggests motors", async () => {
  const { b, live, conn } = makeBridge();
  try {
    const question = "How many robots are registered?";
    b.sendText(question);
    await b.onMessage(call("robots", "query_assets", { question, intent: "count", count_scope: "group", group: "robots",
      turn: { kind: "question", purpose: "information" } })); await settle(b);
    const say = String(live.toolResponses.at(-1)?.response.say);
    expect(say).toContain("No robots-type equipment"); expect(say).toContain("Hydraulic Press");
    for (const language of ["en", "hi", "mr", "bn", "ta", "te"] as const)
      expect(assetNotice("unsupported", language)).not.toMatch(/motor|मोटर|মোটর|மோட்டார்|మోటార్/iu);
  } finally { b.close(); conn.close(); }
});

test.each([["Hydraulic Press में से आवाज आ रही है, क्या करूं?", "Hydraulic Press"], ["हाइड्रोलिक प्रेस में से आवाज आ रही है।", "हाइड्रोलिक प्रेस"]])(
  "a registered group named in a fault turn asks which of all its members: %s", async (text, machine) => {
    const { b, s, live, conn } = makeBridge();
    try {
      b.sendText(text);
      await b.onMessage(call("group-fault", "discuss_fault", { action: "observe", symptom_type: "sound", machine, reply_language: "hi",
        turn: { kind: "observation", purpose: "information", observations: { description: "आवाज आ रही है" } } })); await settle(b);
      const say = String(live.toolResponses.at(-1)?.response.say);
      expect(s.symptom?.machineChoices).toEqual(["Hydraulic Press 4", "Hydraulic Press 14"]);
      expect(s.symptom?.machine).toBeUndefined(); expect(s.symptom?.machineCandidate).toBeUndefined();
      expect(say).toContain("Hydraulic Press four"); expect(say).toContain("Hydraulic Press fourteen");
      expect(say).not.toContain("Drill"); expect(say).not.toContain("रिकॉर्ड में नहीं मिला");
      expect(renderOperationalReply({ kind: "fault_help", phase: "machine", noise: true, heardMachine: machine,
        machineGroup: "Hydraulic Press", machineChoices: ["Hydraulic Press 4", "Hydraulic Press 14"] }, "hi"))
        .toBe("Hydraulic Press four या Hydraulic Press fourteen — किसमें आवाज आ रही है? पूरा नाम बताइए।");
      expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
    } finally { b.close(); conn.close(); }
  });

test("a single-member registered group is only proposed for confirmation, never selected", async () => {
  const { b, s, conn } = makeBridge();
  try {
    const text = "Cooling Tower में से आवाज आ रही है।";
    b.sendText(text);
    await b.onMessage(call("single", "discuss_fault", { action: "observe", symptom_type: "sound", machine: "Cooling Tower", reply_language: "hi",
      turn: { kind: "observation", purpose: "information", observations: { description: "आवाज आ रही है" } } })); await settle(b);
    expect(s.symptom?.machine).toBeUndefined();
    expect(s.symptom?.machineCandidate).toBe("Cooling Tower 1");
  } finally { b.close(); conn.close(); }
});

test("new speech during interpretation-recovery second listen drops the stale turn instead of crashing", async () => {
  const { b, c, s, live, conn } = makeBridge();
  const observe = (machine: string) => ({ action: "observe", symptom_type: "sound", machine, reply_language: "hi",
    turn: { kind: "observation", purpose: "information", observations: { description: "बहुत आवाजें आ रही है" } } });
  try {
    b.sendText("मोटर पांच से बहुत आवाजें आ रही है।");
    await b.onMessage(call("no-motors", "discuss_fault", observe("मोटर पांच"))); await settle(b);
    expect(s.symptom?.phase).toBe("machine");
    b.sendText("बहुत आवाजें आ रही है।");
    // An unsupported relation fails validation on both attempts, so the turn reaches interpretation recovery.
    const invalid = { ...observe("Press 99"), machine_relation: "maybe" };
    await b.onMessage(call("invented-1", "discuss_fault", invalid)); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    vi.spyOn(c, "discussionMachineHint").mockImplementation(async () => { b.sendText("अगला सवाल।"); return undefined; });
    const before = live.toolResponses.length;
    await b.onMessage(call("invented-2", "discuss_fault", invalid));
    await expect(settle(b)).resolves.toBeDefined();
    expect(live.toolResponses.length).toBe(before);
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("an unexpected tool-call failure is reported to the client and never rejects the call", async () => {
  const { b, sent, conn } = makeBridge();
  const failing = vi.spyOn(b as unknown as { handleCall: () => Promise<void> }, "handleCall").mockRejectedValue(new Error("boom"));
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    b.sendText("Hello.");
    await b.onMessage(call("crash", "converse", { topic: "greeting" }));
    await expect(settle(b)).resolves.toBeDefined();
    expect(failing).toHaveBeenCalled();
    expect(sent.map(([, value]) => value)).toContainEqual(expect.objectContaining({ type: "error" }));
  } finally { error.mockRestore(); b.close(); conn.close(); }
});

test("an all-assets count of a worker-named registered group is repaired to group scope, not answered as every machine", async () => {
  const { b, live, conn } = makeBridge();
  const ask = (id: string, question: string, scope: Record<string, unknown>) => b.onMessage(call(id, "query_assets", { question, intent: "count", ...scope,
    reply_language: "hi", turn: { kind: "question", purpose: "information" } }));
  try {
    const question = "हाइड्रोलिक प्रेस की कितनी यूनिट्स हैं?";
    b.sendText(question);
    await ask("all", question, { count_scope: "all_assets" }); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("repair_required");
    await ask("group", question, { count_scope: "group", group: "हाइड्रोलिक प्रेस" }); await settle(b);
    expect(String(live.toolResponses.at(-1)?.response.say)).toContain("Hydraulic Press fourteen");
    const total = "कुल कितनी मशीनें दर्ज हैं?";
    b.sendText(total);
    await ask("total", total, { count_scope: "all_assets" }); await settle(b);
    expect(live.toolResponses.at(-1)?.response.status).toBe("answer");
  } finally { b.close(); conn.close(); }
});

// Ported from PR #24 (safety escalation and language persistence).
test("a smoke report naming an exact machine responds immediately without waiting on document retrieval", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("press 4 is emitting smoke");
    await b.onMessage(call("known-smoke", "discuss_fault", { action: "observe", machine: "press 4",
      reply_language: "en", symptom_type: "other",
      turn: { kind: "observation", purpose: "information", observations: { description: "emitting smoke" } } }));
    await settle(b);
    const reply = String(live.toolResponses.at(-1)!.response.say);
    expect(reply).toContain("safe distance");
    expect(reply).toContain("immediately");
    expect(reply).not.toMatch(/first notice|continuous|intermittent|source failed/);
    expect(s.symptom?.evidence).toBeUndefined();
    expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test("smoke reported after a known machine's noise gets immediate safety guidance", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("Press 4 is making a rattling noise.");
    await b.onMessage(call("noise-first", "discuss_fault", { action: "observe", machine: "Press 4",
      machine_relation: "mention", reply_language: "en", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "rattling noise" } } }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    expect(s.symptom?.machine).toBe("Hydraulic Press 4");

    b.sendText("Smoke is coming out now.");
    await b.onMessage(call("smoke-next", "discuss_fault", { action: "observe", reply_language: "en", symptom_type: "other",
      turn: { kind: "observation", purpose: "information", observations: { description: "Smoke is coming out", onset: "now" } } }));
    await settle(b);
    const reply = String(live.toolResponses.at(-1)!.response.say);
    expect(reply).toContain("safe distance");
    expect(reply).toContain("immediately");
    expect(s.symptom?.evidence).toBeUndefined();
    await b.onMessage(content({ turnComplete: true }));

    b.sendText("It is black.");
    await b.onMessage(call("smoke-detail", "discuss_fault", { action: "observe", reply_language: "en", symptom_type: "other",
      turn: { kind: "observation", purpose: "information", observations: { description: "black" } } }));
    await settle(b);
    const followup = String(live.toolResponses.at(-1)!.response.say);
    expect(followup).toContain("urgent attention");
    expect(followup).not.toMatch(/first notice|continuous|intermittent|Plant documents/);
  } finally { b.close(); conn.close(); }
});

test("an unknown machine does not hide an affirmative Hindi smoke report", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("मशीन में आज से खड़खड़ हो रही है।");
    await b.onMessage(call("unknown-noise", "discuss_fault", { action: "observe", reply_language: "hi", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "खड़खड़", onset: "आज से" } } }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    expect(s.symptom?.phase).toBe("machine");

    b.sendText("मुझे नहीं पता किस मशीन से धुआं निकल रहा है।");
    await b.onMessage(call("unknown-smoke", "discuss_fault", { action: "observe", machine_relation: "unknown",
      reply_language: "hi", symptom_type: "other",
      turn: { kind: "observation", purpose: "information", observations: {} } }));
    await settle(b);
    const reply = String(live.toolResponses.at(-1)!.response.say);
    expect(reply).toContain("सुरक्षित दूरी");
    expect(reply).toContain("तुरंत सुपरवाइज़र");
  } finally { b.close(); conn.close(); }
});

test("a newly mentioned hazard takes precedence over a requested discussion summary", async () => {
  const { b, live, conn } = makeBridge();
  try {
    b.sendText("Press 4 is making a rattling noise.");
    await b.onMessage(call("noise-before-summary", "discuss_fault", { action: "observe", machine: "Press 4",
      machine_relation: "mention", reply_language: "en", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "rattling noise" } } }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));

    b.sendText("It is also smoking. Summarize that.");
    await b.onMessage(call("smoke-summary", "discuss_fault", { action: "summary", reply_language: "en", symptom_type: "other",
      turn: { kind: "question", purpose: "information", observations: { description: "smoking" } } }));
    await settle(b);
    expect(String(live.toolResponses.at(-1)!.response.say)).toContain("safe distance");
  } finally { b.close(); conn.close(); }
});

test("a distinct new fault on the same machine does not inherit an earlier emergency", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    b.sendText("Press 4 is emitting smoke.");
    await b.onMessage(call("old-smoke", "discuss_fault", { action: "observe", machine: "Press 4",
      machine_relation: "mention", reply_language: "en", symptom_type: "other",
      turn: { kind: "observation", purpose: "information", observations: { description: "emitting smoke" } } }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));

    b.sendText("A new problem: Press 4 has a rattling sound.");
    await b.onMessage(call("new-noise", "discuss_fault", { action: "observe", machine: "Press 4",
      machine_relation: "mention", task_relation: "new_fault", reply_language: "en", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "rattling sound" } } }));
    await settle(b);
    const reply = String(live.toolResponses.at(-1)!.response.say);
    expect(reply).not.toContain("urgent attention");
    expect(s.symptom?.description).toBe("rattling sound");
    expect(s.symptom?.phase).toBe("onset");
  } finally { b.close(); conn.close(); }
});

test("resuming an urgent discussion does not assume the previous safety advice was heard", async () => {
  const { b, c, s, conn } = makeBridge();
  let resumedBridge: LiveBridge | undefined;
  try {
    b.sendText("A machine is emitting smoke.");
    await b.onMessage(call("before-resume", "discuss_fault", { action: "observe", reply_language: "en", symptom_type: "other",
      turn: { kind: "observation", purpose: "information", observations: { description: "emitting smoke" } } }));
    await settle(b);
    const memory = snapshot(s);
    const resumed = new Session();
    restore(resumed, memory);
    const live = new FakeLive();
    resumedBridge = new LiveBridge(c.cfg, c, resumed, () => {}, null);
    resumedBridge.live = live;

    resumedBridge.sendText("I don't know.");
    await resumedBridge.onMessage(call("after-resume", "discuss_fault", { action: "observe", machine_relation: "unknown",
      reply_language: "en", symptom_type: "other",
      turn: { kind: "observation", purpose: "information", observations: {} } }));
    await settle(resumedBridge);
    expect(String(live.toolResponses.at(-1)!.response.say)).toContain("safe distance");
  } finally { resumedBridge?.close(); b.close(); conn.close(); }
});

test.each(["No smoke.", "No smoke or fire.", "The machine is not on fire.", "धुआं नहीं निकल रहा है।", "Synthetic demo smoke.", "टेस्ट में धुआं दिखाया गया।",
  "Fire Pump has a leak.", "The smoke detector has a fault.", "आगे मशीन से आवाज आ रही है।"])(
  "negated and demonstration smoke is not treated as a live emergency: %s", text => {
    expect(urgentFault(text)).toBe(false);
  });

test.each(["No flames, but smoke is coming out.", "आग नहीं है लेकिन धुआं निकल रहा है।",
  "मुझे नहीं पता किस मशीन से धुआं निकल रहा है।", "The machine is not running and smoke is coming out.",
  "The test pump is emitting smoke."])(
  "negating one hazard does not hide another reported hazard: %s", text => {
    expect(urgentFault(text)).toBe(true);
  });

test("a registered part name and numeric reply cannot change Hindi prose language", async () => {
  const { b, s, conn } = makeBridge();
  try {
    s.language = "hi";
    for (const text of ["Bearing 6205", "6205", "six two zero five"]) {
      b.sendText(text);
      await b.onMessage(call(text, "check_stock", { part: text, reply_language: "en" }));
      await settle(b);
      expect(s.language).toBe("hi");
    }
  } finally { b.close(); conn.close(); }
});

 

test("an urgent fault keeps its safety reply in the conversation language and never asks routine questions", async () => {
  const { b, s, live, conn } = makeBridge();
  try {
    s.language = "hi";
    b.sendText("Hydraulic press 4 से धुआं निकल रहा है।");
    await b.onMessage(call("hi-smoke", "discuss_fault", { action: "observe", machine: "Hydraulic press 4", reply_language: "hi",
      symptom_type: "other", turn: { kind: "observation", purpose: "information", observations: { description: "धुआं निकल रहा है" } } }));
    await settle(b);
    const reply = String(live.toolResponses.at(-1)!.response.say);
    expect(reply).toContain("सुरक्षित दूरी");
    expect(reply).not.toMatch(/कब|पहली बार/);
    expect(s.symptom?.urgent).toBe(true);
    expect(s.pending).toBeNull();
  } finally { b.close(); conn.close(); }
});

test.each(["आगे पढ़ो", "आगे बताओ"])("a continuation request is not a hazard or a fault observation: %s", text => {
  expect(urgentFault(text)).toBe(false);
  expect(symptomObservation(`मशीन ${text}`)).toBe(false);
});

test("आगे पढ़ो after the fault check continues the verbatim excerpt instead of re-summarising it", async () => {
  // Live incident (395c2fe): Live routed "आगे पढ़ो" to answer_with_sources continue with a turn. The re-fetched request
  // went through the summariser, its text differed from what was read, and continue failed as "source changed".
  const { b: unused, c, s, conn, live } = makeBridge();
  conn.prepare("INSERT INTO machines(id,name,type) VALUES(?,?,?)").run("SYN-PUMP-1", "Process Pump 1", "pump");
  conn.prepare("INSERT INTO aliases(kind,record_id,alias,status) VALUES('machine',?,?,'approved')").run("SYN-PUMP-1", "Process Pump 1");
  bumpDataVersion(conn);
  const knowledge = new Knowledge(conn, c.index, new DemoKnowledgeProvider());
  vi.spyOn(knowledge, "prepareQuestion").mockImplementation(() => {});
  const quote = (n: number) => `Step ${n}: check the oil level at the sight glass, tighten the fitting by hand and wipe the drip area clean before restarting the cycle.`;
  const citations = [1, 2, 3, 4].map(n => ({ chunk_id: `chunk-${n}`, document_id: "doc-1", revision: "2", title: "Pump troubleshooting",
    page_start: n, page_end: n, source_ref: `doc-1#${n}`, quote: quote(n), source: "synthetic" }));
  vi.spyOn(knowledge, "source").mockImplementation(async (_identity, id) => citations.find(item => item.chunk_id === id) ?? citations[0]);
  const ask = vi.spyOn(knowledge, "ask").mockImplementation(async () => ({ request_id: "offline", status: "success", answer: quote(1),
    say: quote(1), evidence: citations, resolved_machine: { asset_id: "SYN-PUMP-1", model: "pump" }, retrieved_at: new Date().toISOString() }));
  const gateway = new Chaukas(c.cfg, conn, c.index, c.sl, c.stats, knowledge);
  c.cfg.ragTransferApproved = true; c.cfg.ragQueryAssistance = true;
  s.identity = demoReader;
  const compose = vi.fn<GroundedAnswerer>(async () => { throw new Error("summary refused"); });
  const b = new LiveBridge(c.cfg, gateway, s, () => {}, null, async text => text, undefined, undefined, undefined, compose);
  b.live = live;
  const send = async (text: string, name: string, args: Record<string, unknown>) => {
    b.sendText(text);
    await b.onMessage(call(text, name, args));
    await settle(b);
    const reply = live.toolResponses.at(-1)!.response;
    await b.onMessage(content({ turnComplete: true }));
    b.onPlaybackDone();
    return reply;
  };
  try {
    await send("प्रोसेस पंप 1 में खटखट की आवाज आ रही है।", "discuss_fault", { text: "प्रोसेस पंप 1 में खटखट की आवाज आ रही है।", machine: "प्रोसेस पंप 1", reply_language: "hi",
      action: "observe", symptom_type: "sound", turn: { kind: "observation", purpose: "physical_work", observations: { description: "खटखट की आवाज" } } });
    const first = await send("आज सुबह से।", "discuss_fault", { text: "आज सुबह से।", reply_language: "hi",
      action: "observe", symptom_type: "other", turn: { kind: "observation", purpose: "physical_work", observations: { onset: "आज सुबह से" } } });
    expect(String(first.say)).toContain("Step one");
    expect(String(first.say)).toContain("आगे पढ़ो");
    const next = await send("आगे पढ़ो।", "answer_with_sources", { action: "continue", reply_language: "hi",
      turn: { kind: "question", purpose: "information", observations: {} } });
    expect(String(next.say)).toMatch(/Step (?:two|three|four)/);
    expect(String(next.say)).not.toContain("Step one");
    expect(next.status).not.toBe("error");
    expect(compose).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(s.pending).toBeNull(); expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); unused.close(); conn.close(); }
});

const replyAudio = () => content({ modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] } });

test("a tool reply Live never speaks is re-requested once with its exact words, then stops once audio arrives", async () => {
  // Recorded on live voice: the reply text appeared on screen, Live ended the turn without speaking it, and the worker waited.
  const { b, live, sent, conn } = makeBridge();
  b.replyAudioWaitMs = 20;
  try {
    b.sendText("तुम कौन हो?");
    await b.onMessage(call("identity", "converse", { reply_language: "hi" })); await settle(b);
    const say = String(live.toolResponses.at(-1)?.response.say);
    // Live answers the re-request immediately, so the re-armed 20 ms deadline cannot win on a slow runner.
    let answered: Promise<void> | undefined;
    const request = live.sendClientContent.bind(live);
    live.sendClientContent = p => { request(p); answered = b.onMessage(replyAudio()); };
    const before = live.textIn.length;
    await b.onMessage(content({ turnComplete: true }));
    await vi.waitFor(() => expect(answered).toBeDefined(), { timeout: 2000, interval: 5 });
    await answered;
    expect(live.textIn.length).toBe(before + 1);
    expect(live.textIn.at(-1)!.turns[0].parts[0].text).toContain(say);
    await sleep(60);
    expect(live.textIn.length).toBe(before + 1);
    expect(sent.some(([, e]) => (e as { type?: string }).type === "reply_voice_missing")).toBe(false);
    expect(sent.some(([kind]) => kind === "audio")).toBe(true);
  } finally { b.close(); conn.close(); }
});

test("a tool reply that stays silent after the retry is reported to the worker and audited, not left hanging", async () => {
  const { b, live, sent, conn } = makeBridge();
  b.replyAudioWaitMs = 20;
  try {
    b.sendText("Who are you?");
    await b.onMessage(call("identity", "converse", { reply_language: "en" })); await settle(b);
    const say = String(live.toolResponses.at(-1)?.response.say);
    await sleep(70);
    await b.onMessage(content({ turnComplete: true }));
    const missing = sent.find(([, e]) => (e as { type?: string }).type === "reply_voice_missing")?.[1] as { text?: string } | undefined;
    expect(missing?.text).toBe(say);
    expect(sent.some(([, e]) => (e as { type?: string; output?: string }).output === "voice_missing")).toBe(true);
    expect(conn.prepare("SELECT kind FROM audit WHERE kind LIKE 'reply_audio_%' ORDER BY id").all())
      .toEqual([{ kind: "reply_audio_retry" }, { kind: "reply_audio_missing" }]);
    expect(count(conn, "work_orders")).toBe(0);
  } finally { b.close(); conn.close(); }
});

test("a spoken tool reply, or new worker speech, needs no retry", async () => {
  const { b, live, conn } = makeBridge();
  b.replyAudioWaitMs = 20;
  try {
    b.sendText("Who are you?");
    await b.onMessage(call("spoken", "converse", { reply_language: "en" })); await settle(b);
    await b.onMessage(replyAudio());
    b.sendText("what can u do");
    await b.onMessage(call("next", "converse", { reply_language: "en" })); await settle(b);
    const before = live.textIn.length;
    await b.onMessage(content({ inputTranscription: { text: "रुको", finished: true } }));
    await sleep(60);
    expect(live.textIn.length).toBe(before);
  } finally { b.close(); conn.close(); }
});

test("reply echo through the speaker does not reach Live, but a worker talking over the reply still barges in", async () => {
  const { b, live, conn } = makeBridge();
  const heard = () => live.audioIn.slice(-1)[0] ? Buffer.from(live.audioIn.at(-1)!.data, "base64") : Buffer.alloc(0);
  try {
    b.sendText("एक मशीन से आग निकल रहा है।");
    await b.onMessage(call("echo-safety", "dialogue_turn", { act: "emergency", confidence: .9, reply_language: "hi",
      purpose: "information", observations: { description: "आग निकल रहा है" }, slots: {} }));
    await settle(b);
    await b.onMessage(content({ modelTurn: { parts: [{ inlineData: { data: pcm(2, .3).toString("base64") } }] } }));
    b.sendAudio(pcm(.02, .1));
    expect(heard().equals(Buffer.alloc(640))).toBe(true);
    const worker = pcm(.02, .5);
    for (let i = 0; i < 15; i++) b.sendAudio(worker);
    expect(heard().equals(worker)).toBe(true);
    expect(live.audioIn.slice(-15).every(audio => Buffer.from(audio.data, "base64").equals(worker))).toBe(true);
    b.sendAudio(pcm(.02, .1));
    expect(heard().equals(pcm(.02, .1))).toBe(true);
    b.onPlaybackDone();
  } finally { b.close(); conn.close(); }
});

test("asking what to do about a noisy machine gives safe first steps, then continues the same discussion", async () => {
  const { b, live, conn } = makeBridge();
  try {
    b.sendText("बताइए मैं क्या करूँ? मशीन से घरघराहट की आवाज आ रही है।");
    await b.onMessage(call("advice-noise", "discuss_fault", { action: "advice", reply_language: "hi", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "घरघराहट की आवाज" } } }));
    await settle(b);
    const first = String(live.toolResponses.at(-1)!.response.say);
    expect(first).toContain("चलते हिस्सों से दूर रहिए");
    expect(first).not.toMatch(/माफ़ कीजिए|साफ़ नहीं/u);
    await b.onMessage(content({ turnComplete: true }));

    b.sendText("बताइए।");
    await b.onMessage(call("advice-bare", "discuss_fault", { action: "advice", reply_language: "hi", symptom_type: "other",
      turn: { kind: "follow_up", purpose: "information", observations: {} } }));
    await settle(b);
    const second = String(live.toolResponses.at(-1)!.response.say);
    expect(second).toContain("चलते हिस्सों से दूर रहिए");
    expect(second).not.toMatch(/माफ़ कीजिए|साफ़ नहीं|अधूरा/u);
  } finally { b.close(); conn.close(); }
});

test("a bare 'बताइए' that the model cannot plan still gets first steps during an open fault, not an apology", async () => {
  const { b, live, conn } = makeBridge();
  try {
    b.sendText("मशीन से घरघराहट की आवाज आ रही है।");
    await b.onMessage(call("noise-open", "discuss_fault", { action: "observe", reply_language: "hi", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "घरघराहट की आवाज" } } }));
    await settle(b);
    await b.onMessage(content({ turnComplete: true }));
    b.sendText("बताइए।");
    for (const id of ["bad-1", "bad-2"]) {
      await b.onMessage(call(id, "discuss_fault", { action: "bogus", reply_language: "hi", symptom_type: "other",
        turn: { kind: "follow_up", purpose: "information", observations: {} } }));
      await settle(b);
    }
    const say = String(live.toolResponses.at(-1)!.response.say);
    expect(say).toContain("चलते हिस्सों से दूर रहिए");
    expect(say).not.toMatch(/माफ़ कीजिए|साफ़ नहीं/u);
  } finally { b.close(); conn.close(); }
});

test("asking what to do again after the onset question is dropped still gives first steps with the document check", async () => {
  const { b, live, conn } = makeBridge();
  try {
    const turn = async (id: string, text: string, args: Record<string, unknown>) => {
      b.sendText(text);
      await b.onMessage(call(id, "dialogue_turn", { confidence: 1, reply_language: "hi", observations: {}, slots: {}, ...args }));
      await settle(b); await b.onMessage(content({ turnComplete: true }));
      return String(live.toolResponses.at(-1)!.response.say);
    };
    await turn("f1", "Compressor 2 में से घरघराहट की आवाज आ रही है।", { act: "discuss_fault", purpose: "information",
      observations: { description: "घरघराहट की आवाज" }, slots: { machine: "Compressor 2", symptom_type: "sound" } });
    await turn("f2", "बताइए।", { act: "dont_know", purpose: "information" });
    const last = await turn("f3", "बताइए।", { act: "dont_know", purpose: "information" });
    expect(last).toContain("चलते हिस्सों से दूर रहिए");
  } finally { b.close(); conn.close(); }
});

test("a machine name the worker said is used when the model's fault plan is rejected twice, instead of re-asking", async () => {
  const { b, live, conn } = makeBridge();
  try {
    b.sendText("मशीन से घिसने जैसी आवाज़ आ रही है।");
    await b.onMessage(call("open", "discuss_fault", { action: "observe", reply_language: "hi", symptom_type: "sound",
      turn: { kind: "observation", purpose: "information", observations: { description: "घिसने जैसी आवाज़" } } }));
    await settle(b); await b.onMessage(content({ turnComplete: true }));
    b.sendText("Compressor two की बात कर रहा हूँ।");
    for (const id of ["bad-1", "bad-2"]) {
      await b.onMessage(call(id, "discuss_fault", { action: "observe", reply_language: "hi", machine_relation: "confirm",
        turn: { kind: "follow_up", purpose: "information", reference: "fault", observations: {} } }));
      await settle(b);
    }
    const say = String(live.toolResponses.at(-1)!.response.say);
    expect(say).not.toMatch(/माफ़ कीजिए|साफ़ नहीं|कौन सी मशीन/u);
    expect(say).toContain("Compressor two");
    expect(conn.prepare("SELECT count(*) n FROM audit WHERE kind='fault_words_recovered'").get()).toEqual({ n: 1 });
  } finally { b.close(); conn.close(); }
});

test("a first fault turn whose plan is rejected twice still starts the fault discussion with first steps", async () => {
  const { b, live } = makeBridge();
  try {
    b.sendText("देख, एक मोटर से घड़-घड़-घड़ की आवाज़ आ रही है, मैं क्या करूँ?");
    for (const id of ["bad-1", "bad-2"]) {
      await b.onMessage(call(id, "discuss_fault", { action: "bogus", reply_language: "hi",
        turn: { kind: "observation", purpose: "information", observations: { description: "घड़-घड़-घड़ की आवाज़" } } }));
      await settle(b);
    }
    const say = String(live.toolResponses.at(-1)!.response.say);
    expect(say).toContain("चलते हिस्सों से दूर रहिए");
    expect(say).not.toMatch(/माफ़ कीजिए|समझ नहीं पाई/u);
  } finally { b.close(); }
});
