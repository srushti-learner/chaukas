import { afterEach, expect, test, vi } from "vitest";
import { FinishReason, GenerateContentResponse, GoogleGenAI } from "@google/genai";
import { googleQueryAssistant, type AssistanceBudget } from "../src/queryAssistance.js";
import { parseQualificationFixture, qualificationCorrect, qualifyCorpus } from "../scripts/qualify-multilingual-rag.js";
import { configFromEnv } from "../src/config.js";
import { spawnSync } from "node:child_process";
import { AliasIndex } from "../src/resolve.js";
import type { KnowledgeResult } from "../src/knowledge.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const tamil = "மோட்டாரில் உள்ள லேபிளின் நிறம் என்ன?";
const english = "What color is the label on the motor?";
function response(text: string) {
  const result = new GenerateContentResponse();
  result.candidates = [{ finishReason: FinishReason.STOP, content: { role: "model", parts: [{ text }] } }];
  return result;
}
function setup(replies: unknown[] = [{ language: "ta", query: english }, { verdict: "equivalent" }], budget?: AssistanceBudget) {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network access"));
  const client = new GoogleGenAI({ apiKey: "synthetic-test-key" });
  const call = vi.spyOn(client.models, "generateContent").mockImplementation(async () => response(JSON.stringify(replies.shift())));
  return { assistant: googleQueryAssistant(client, "synthetic-model", undefined, budget), call };
}
test("question-only translation and separate screening share cancellation, strict output caps and no SDK retries", async () => {
  const { assistant, call } = setup(), beforeTransfer = vi.fn(async () => {});
  const signal = new AbortController().signal;
  expect(await assistant.assist(tamil, signal, beforeTransfer)).toEqual({ status: "ready", query: english, language: "ta" });
  expect(beforeTransfer).toHaveBeenCalledTimes(2);
  expect(call).toHaveBeenCalledTimes(2);
  expect(call.mock.calls[0][0].contents).toBe(JSON.stringify({ question: tamil }));
  for (const [parameters] of call.mock.calls) {
    expect(parameters.config).toMatchObject({ abortSignal: signal, httpOptions: { retryOptions: { attempts: 1 } },
      automaticContinuation: false, automaticFunctionCalling: { disable: true }, candidateCount: 1 });
    expect(JSON.stringify(parameters)).not.toMatch(/tenant|chunk|document_text|asset_id/);
  }
  expect(assistant.usage()).toEqual({ requests: 2, reservedOutputTokens: 640 });
});
test("SDK transport actually makes only one attempt on retryable failure and hides provider error bodies", async () => {
  let attempts = 0;
  const fetch = vi.fn(async () => { attempts++; return new Response('{"error":{"message":"private question and model output"}}', { status: 503 }); });
  const client = new GoogleGenAI({ apiKey: "synthetic-test-key", httpOptions: { fetch } });
  const assistant = googleQueryAssistant(client, "synthetic-model");
  await expect(assistant.assist(tamil, new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ reason: "unavailable", message: "Question retrieval assistance could not be completed safely." });
  expect(attempts).toBe(1);
});
test("SDK transport cannot silently continue a resumable response beyond the reserved generation request", async () => {
  let attempts = 0;
  const fetch = vi.fn(async () => new Response(JSON.stringify({
    candidates: [{ finishReason: ++attempts === 1 ? "CONTINUATION" : "STOP", continuationToken: attempts === 1 ? "opaque-test-token" : undefined,
      content: { role: "model", parts: [{ text: JSON.stringify({ language: "ta", query: english }) }] } }],
  }), { status: 200, headers: { "content-type": "application/json" } }));
  const client = new GoogleGenAI({ apiKey: "synthetic-test-key", httpOptions: { fetch } });
  const assistant = googleQueryAssistant(client, "synthetic-model");
  await expect(assistant.assist(tamil, new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ reason: "invalid_output" });
  expect(attempts).toBe(1);
});
test.each([undefined, FinishReason.MAX_TOKENS, FinishReason.SAFETY, FinishReason.CONTINUATION])(
  "missing or non-STOP finish reason %s cannot pass as a complete question translation", async finishReason => {
    const { assistant, call } = setup();
    call.mockImplementationOnce(async () => {
      const incomplete = response(JSON.stringify({ language: "ta", query: english }));
      incomplete.candidates![0].finishReason = finishReason;
      return incomplete;
    });
    await expect(assistant.assist(tamil, new AbortController().signal, async () => {}))
      .rejects.toMatchObject({ reason: "invalid_output" });
    expect(call).toHaveBeenCalledTimes(1);
  });
test("recognised English questions keep native retrieval without a remote transfer", async () => {
  const { assistant, call } = setup(), check = vi.fn(async () => {});
  expect(await assistant.assist("What color is the label?", new AbortController().signal, check))
    .toMatchObject({ status: "not_used", reason: "english_question" });
  expect(call).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
});
test("a verbatim worker question in Latin script is classified by meaning, so romanized Hinglish is translated", async () => {
  const hinglish = "Press se khat khat ki awaaz aa rahi hai aur oil bhi tapak raha hai";
  const search = "Why is the press making a knocking sound and leaking oil?";
  const { assistant, call } = setup([{ language: "hi", query: search }, { verdict: "equivalent" }]);
  expect(await assistant.assist(hinglish, new AbortController().signal, async () => {}))
    .toMatchObject({ status: "not_used", reason: "english_question" });
  expect(call).not.toHaveBeenCalled();
  expect(await assistant.assist(hinglish, new AbortController().signal, async () => {}, { romanized: true }))
    .toEqual({ status: "ready", query: search, language: "hi" });
  expect(call).toHaveBeenCalledTimes(2);
});
test("romanized opt-in keeps English questions native and fails closed on native script labelled English", async () => {
  const { assistant } = setup([{ language: "en", query: english }, { language: "en", query: english }]);
  expect(await assistant.assist(english, new AbortController().signal, async () => {}, { romanized: true }))
    .toEqual({ status: "not_used", reason: "english_question" });
  await expect(assistant.assist(tamil, new AbortController().signal, async () => {}, { romanized: true }))
    .rejects.toMatchObject({ reason: "invalid_output" });
});
test.each([
  "मोटर का लेबल नीला नहीं है?", "மோட்டாரில் இல்லாத லேபிள் எது?",
  "మోటారు లేబుల్ నీలం కాదు?", "লেবেল নীল নয়?", "जर मोटर बंद असेल तर लेबल कुठे आहे?",
  "மற்ற மோட்டாரை விட இந்த லேபிள் பெரியதா?", "अगर मोटर बंद है तो लेबल कहाँ है?",
])("semantic screening can decline a native question without retrieval: %s", async question => {
  const { assistant, call } = setup([{ language: "hi", query: "" }]), check = vi.fn(async () => {});
  expect(await assistant.assist(question, new AbortController().signal, check))
    .toMatchObject({ status: "not_used", reason: "unsupported_question" });
  expect(call).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(1);
});
test("negation does not itself prohibit a factual question, but changed meaning is independently rejected", async () => {
  const question = "मोटर का लेबल नीला नहीं है?";
  const preserved = setup([{ language: "hi", query: "Is the motor label not blue?" }, { verdict: "equivalent" }]);
  expect(await preserved.assistant.assist(question, new AbortController().signal, async () => {}))
    .toMatchObject({ status: "ready", query: "Is the motor label not blue?" });
  const changed = setup([{ language: "hi", query: "Is the motor label blue?" }, { verdict: "different" }]);
  expect(await changed.assistant.assist(question, new AbortController().signal, async () => {}))
    .toEqual({ status: "not_used", reason: "meaning_unverified" });
  expect(changed.call).toHaveBeenCalledTimes(2);
});
test("protected identifiers, units and native numerals survive exact-count markers without disclosure", async () => {
  const { assistant, call } = setup([
    { language: "ta", query: "What is the label on ZXQAXZ at ZXQBXZ ZXQCXZ?" }, { verdict: "equivalent" },
  ]);
  expect(await assistant.assist("MOTOR-04 இல் ௧௮௦ kWh லேபிள் எது?", new AbortController().signal, async () => {}))
    .toMatchObject({ query: "What is the label on MOTOR-04 at ௧௮௦ kWh?" });
  for (const [parameters] of call.mock.calls) expect(String(parameters.contents)).not.toMatch(/MOTOR-04|௧௮௦|kWh/);
});
test.each([
  "What is the label on MOTOR-99?", "What is the label on ZXQAXZ at 200?",
  "What is the label on ZXQAXZ ZXQAXZ?", "What is the label?",
  "What is the label on ZXQAXZ at seven?", "What is the label on ZXQAXZ at rpm?",
  "What is the label on ZXQAXZ at twenty-four?",
  "What is the label on ZXQAXZ ZXQZZXZ?", "The label on ZXQAXZ is blue.",
])("fabricated or missing values/markers and answer-shaped outputs cannot trigger assisted retrieval: %s", async query => {
  const { assistant, call } = setup([{ language: "ta", query }]);
  await expect(assistant.assist("MOTOR-04 லேபிள் எது?", new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ reason: "invalid_output" });
  expect(call).toHaveBeenCalledTimes(1);
});
test("signed decimals and identifier/value ordering are protected rather than independently regenerated", async () => {
  const { assistant } = setup([
    { language: "ta", query: "What is the label on ZXQAXZ at ZXQBXZ ZXQCXZ?" }, { verdict: "equivalent" },
  ]);
  expect(await assistant.assist("MOTOR-04 இல் -12.50 °C லேபிள் எது?", new AbortController().signal, async () => {}))
    .toMatchObject({ query: "What is the label on MOTOR-04 at -12.50 °C?" });
  const swapped = setup([{ language: "ta", query: "What is the label on ZXQBXZ at ZXQAXZ?" }]);
  await expect(swapped.assistant.assist("MOTOR-04 இல் 12 லேபிள் எது?", new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ reason: "invalid_output" });
});
test.each(["different", "uncertain"])("semantic screening verdict %s declines assistance, never becomes evidence", async verdict => {
  const { assistant } = setup([{ language: "ta", query: english }, { verdict }]);
  expect(await assistant.assist(tamil, new AbortController().signal, async () => {}))
    .toEqual({ status: "not_used", reason: "meaning_unverified" });
});
test.each([
  { language: "de", query: english }, { language: "ta", query: english, confidence: 1 },
  { language: "ta", query: "x".repeat(2001) }, { language: "ta", query: 42 },
])("invalid structured translation fails with sanitized errors", async body => {
  const { assistant, call } = setup([body]);
  await expect(assistant.assist(tamil, new AbortController().signal, async () => {})).rejects.toMatchObject({ reason: "invalid_output" });
  expect(call).toHaveBeenCalledTimes(1);
});
test("screening cannot begin after authority is withdrawn or after the total call/token budget is spent", async () => {
  const { assistant, call } = setup();
  let checks = 0;
  await expect(assistant.assist(tamil, new AbortController().signal, async () => {
    if (++checks > 1) throw new Error("Authority withdrawn");
  })).rejects.toThrow("Authority withdrawn");
  expect(call).toHaveBeenCalledTimes(1);
  for (const budget of [{ maxRequests: 1, maxOutputTokens: 640 }, { maxRequests: 2, maxOutputTokens: 512 }]) {
    const limited = setup(undefined, budget);
    await expect(limited.assistant.assist(tamil, new AbortController().signal, async () => {}))
      .rejects.toMatchObject({ reason: "budget_exceeded" });
    expect(limited.call).toHaveBeenCalledTimes(1);
  }
});
test("cancellation after translation prevents the verification transfer", async () => {
  const { assistant, call } = setup(), controller = new AbortController();
  let checks = 0;
  await expect(assistant.assist(tamil, controller.signal, async () => { if (++checks === 2) controller.abort(); }))
    .rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(1);
});
test("independently frozen qualification fixtures preserve six-language ordering and enforce synthetic bounds", () => {
  const fixture = { version: 1, documents: [{ id: "label", text: "The synthetic label is blue.", language: "en" }],
    positiveQuestions: Object.fromEntries(["en", "hi", "mr", "bn", "ta", "te"].map(language => [language, [tamil]])),
    positiveExpectedDocumentOrder: ["label"],
    unanswerableQuestions: ["en", "hi", "mr", "bn", "ta", "te"].map(language => ({ language, question: tamil, expected: "must_not_answer" })) };
  expect(parseQualificationFixture(fixture).positiveQuestions.ta).toEqual([tamil]);
  expect(() => parseQualificationFixture({ ...fixture, positiveExpectedDocumentOrder: ["unknown"] })).toThrow();
  expect(() => parseQualificationFixture({ ...fixture, positiveQuestions: { en: [english] } })).toThrow();
  expect(() => parseQualificationFixture({ ...fixture, unanswerableQuestions: [] })).toThrow();
});
const qualificationModel = () => ({
  fingerprint: "synthetic-qualification-regression", dimensions: 2,
  embed: vi.fn(async (texts: string[]) => texts.map(text => /label/.test(text) ? [1, 0] : [0, 1])),
});
test("qualification asks the registered exact asset ID through production PDF/index/retrieval, not its unapproved display label", async () => {
  const { assistant, call } = setup(), resolve = vi.spyOn(AliasIndex.prototype, "resolve");
  const results = await qualifyCorpus([{ id: "label", text: "The label on the synthetic motor is blue.", language: "en" }],
    [{ id: "positive", question: english, expected: "label" },
      { id: "negative", question: "Where is the synthetic menu?" }], qualificationModel(), assistant);
  expect(results).toMatchObject([{ baselineCorrect: true, passes: true, status: "success" },
    { baselineCorrect: true, passes: true, status: "no_evidence" }]);
  expect(resolve.mock.calls.every(([kind, machine]) => kind === "machine" && machine === "QUAL-MOTOR")).toBe(true);
  expect(call).not.toHaveBeenCalled();
});
test("qualification fails before indexing or generation if its registered asset cannot resolve exactly", async () => {
  const { assistant, call } = setup(), model = qualificationModel();
  vi.spyOn(AliasIndex.prototype, "resolve").mockReturnValue({ status: "unknown", query: "qual motor", candidates: [] });
  await expect(qualifyCorpus([{ id: "label", text: "The synthetic label is blue.", language: "en" }],
    [{ id: "positive", question: english, expected: "label" }], model, assistant)).rejects.toThrow("asset did not resolve exactly");
  expect(model.embed).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
});
test.each(["unknown_machine", "missing", "unsupported_safety", "insufficient"] as const)(
  "negative qualification accepts only genuine insufficient evidence, not %s context/refusal outcomes", reason => {
    const result: KnowledgeResult = { request_id: "synthetic", say: "No evidence.", status: "no_evidence", reason, evidence: [], escalate: false };
    expect(qualificationCorrect(result, undefined, [])).toBe(reason === "insufficient");
    expect(qualificationCorrect({ ...result, escalate: true }, undefined, [])).toBe(false);
    expect(qualificationCorrect({ ...result, retrieval: {
      mode: "native", status: "failed", original_question: english, reason: "unavailable",
    } }, undefined, [])).toBe(false);
  });
test("remote question assistance is default-off, explicit and requires enabled local retrieval", () => {
  vi.stubEnv("DEPLOYMENT_MODE", "local"); vi.stubEnv("CHAUKAS_ENV", "development");
  vi.stubEnv("RAG_QUERY_ASSISTANCE", ""); vi.stubEnv("RAG_ENABLED", "true");
  expect(configFromEnv().ragQueryAssistance).toBe(false);
  vi.stubEnv("RAG_QUERY_ASSISTANCE", "google");
  expect(configFromEnv().ragQueryAssistance).toBe(true);
  vi.stubEnv("RAG_ENABLED", "false");
  expect(() => configFromEnv()).toThrow("RAG_ENABLED");
  vi.stubEnv("RAG_QUERY_ASSISTANCE", "true");
  expect(() => configFromEnv()).toThrow("off or google");
});
test.each([{ args: [] }, { args: ["--allow-google", "--fixture=synthetic-not-opened.json", `--fixture-sha256=${"a".repeat(64)}`,
  "--max-requests=65", "--max-output-tokens=19840"] }])(
  "qualification CLI refuses unapproved or excessive inputs before file/model/provider access", ({ args }) => {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx",
      "scripts/qualify-multilingual-rag.ts", ...args], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ status: "failed", stage: "inputs", providerCalls: [] });
    expect(result.stderr).toContain("budgets are required");
  });
test("a translation that only drops the final question mark is still verified and used; declaratives stay rejected", async () => {
  const hinglish = "zor se khatkhat ki awaaz aa rahi hai aur niche oil tapak raha hai, iska kaaran kya ho sakta hai?";
  const unmarked = "Loud knocking sound and oil dripping underneath, what could be the cause";
  const { assistant, call } = setup([{ language: "hi", query: unmarked }, { verdict: "equivalent" }]);
  expect(await assistant.assist(hinglish, new AbortController().signal, async () => {}, { romanized: true }))
    .toEqual({ status: "ready", query: `${unmarked}?`, language: "hi" });
  expect(call).toHaveBeenCalledTimes(2);
  vi.restoreAllMocks();
  const declarative = setup([{ language: "hi", query: "Oil is dripping." }]);
  await expect(declarative.assistant.assist(hinglish, new AbortController().signal, async () => {}, { romanized: true }))
    .rejects.toMatchObject({ reason: "invalid_output" });
});
