import { afterEach, expect, test, vi } from "vitest";
import { FinishReason, GenerateContentResponse, GoogleGenAI } from "@google/genai";
import { type Db } from "../src/db.js";
import { freshDb } from "./helpers.js";
import { AliasIndex } from "../src/resolve.js";
import { Knowledge, type Manifest, type PlantIdentity } from "../src/knowledge.js";
import { LocalKnowledgeProvider } from "../src/knowledgeLocal.js";
import { googleQueryAssistant } from "../src/queryAssistance.js";
import { demoEngineer, demoManifest, demoReader, syntheticPdf } from "../scripts/ragFixtures.js";

const databases: Db[] = [];
afterEach(() => { for (const conn of databases.splice(0)) conn.close(); vi.restoreAllMocks(); });
const tamil = "மோட்டாரில் உள்ள லேபிளின் நிறம் என்ன?";
const english = "What color is the label on the motor?";
async function setup(enabled = true, timeout = 1000) {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network access"));
  const conn = freshDb(); databases.push(conn);
  const index = AliasIndex.fromDb(conn);
  const client = new GoogleGenAI({ apiKey: "synthetic-test-key" });
  let step = 0;
  const call = vi.spyOn(client.models, "generateContent").mockImplementation(async () => {
    const result = new GenerateContentResponse();
    result.candidates = [{ finishReason: FinishReason.STOP, content: { parts: [{ text: JSON.stringify(step++ % 2
      ? { verdict: "equivalent" } : { language: "ta", query: english }) }] } }];
    return result;
  });
  const provider = new LocalKnowledgeProvider(conn, { model: "bge-m3" }, {
    fingerprint: "synthetic-assistance-test", dimensions: 3,
    embed: async (texts, kind) => texts.map(text => {
      if (kind === "passage") return /label/.test(text) ? [1, 0, 0] : [0, 0, 1];
      return /label/.test(text) ? [1, 0, 0] : /[^\x00-\x7f]/.test(text) ? [.58, Math.sqrt(1 - .58 ** 2), 0] : [0, 1, 0];
    }),
  });
  const k = new Knowledge(conn, index, provider, timeout, undefined, enabled ? googleQueryAssistant(client, "synthetic-model") : undefined);
  await k.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  await k.registerAsset(demoEngineer, "MCH-014", "DEMO-B");
  const add = async (manifest: Manifest = demoManifest(), content = "The label on the synthetic motor is blue.") => {
    const doc = await k.ingest(demoEngineer, manifest, syntheticPdf([content]));
    await k.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic review");
    return doc;
  };
  const authorise = vi.fn(async (): Promise<PlantIdentity> => demoReader);
  return { k, conn, call, provider, add, authorise };
}
test.each([
  ["en", english], ["hi", "मोटर पर लगे लेबल का रंग क्या है?"], ["mr", "मोटरवरील लेबलचा रंग कोणता आहे?"],
  ["bn", "মোটরের লেবেলের রং কী?"], ["ta", tamil], ["te", "మోటారుపై ఉన్న లేబుల్ రంగు ఏమిటి?"],
])("Knowledge preserves %s original questions and real source quotes while using bounded assistance only after native abstention", async (language, question) => {
  const { k, call, add, authorise, provider } = await setup();
  await add();
  const selection = vi.spyOn(provider, "select");
  const result = await k.ask(demoReader, "press 4", question, undefined, authorise);
  expect(result).toMatchObject({ status: "success", evidence: [{ document_id: "manual-MCH-004", quote: "The label on the synthetic motor is blue." }],
    resolved_machine: { asset_id: "MCH-004", model: "DEMO-A" }, retrieval: { original_question: question, mode: language === "en" ? "native" : "assisted" } });
  expect(call).toHaveBeenCalledTimes(language === "en" ? 0 : 2);
  expect(selection.mock.calls[0][0]).toBe(question);
  if (language !== "en") expect(authorise.mock.calls.length).toBeGreaterThanOrEqual(4);
});
test("disabled assistance preserves native abstention without any metadata, Google calls or new authorisation callback", async () => {
  const { k, call, add, authorise } = await setup(false);
  await add();
  const result = await k.ask(demoReader, "press 4", tamil, undefined, authorise);
  expect(result).toMatchObject({ status: "no_evidence", reason: "insufficient" });
  expect(result.retrieval).toBeUndefined();
  expect(call).not.toHaveBeenCalled();
  expect(authorise).not.toHaveBeenCalled();
});
test("a negation-changing translation is rejected by independent screening before assisted retrieval", async () => {
  const { k, call, add, authorise } = await setup();
  await add();
  call.mockImplementationOnce(async () => {
    const result = new GenerateContentResponse();
    result.candidates = [{ finishReason: FinishReason.STOP, content: { parts: [{ text: JSON.stringify({ language: "ta", query: english }) }] } }];
    return result;
  }).mockImplementationOnce(async () => {
    const result = new GenerateContentResponse();
    result.candidates = [{ finishReason: FinishReason.STOP, content: { parts: [{ text: JSON.stringify({ verdict: "different" }) }] } }];
    return result;
  });
  expect(await k.ask(demoReader, "press 4", "மோட்டாரில் இல்லாத லேபிள் எது?", undefined, authorise))
    .toMatchObject({ status: "no_evidence", retrieval: { status: "not_used", reason: "meaning_unverified" } });
  expect(call).toHaveBeenCalledTimes(2);
});
test("known concurrent approved revisions abstain and escalate without remote assistance transfers", async () => {
  const { k, call, add, authorise, provider } = await setup();
  await add({ ...demoManifest(), revision: "1" });
  await add({ ...demoManifest(), revision: "2" }, "The label on the synthetic motor is red.");
  const retrieve = vi.spyOn(provider, "retrieve");
  expect(await k.ask(demoReader, "press 4", tamil, undefined, authorise)).toMatchObject({
    status: "no_evidence", reason: "insufficient", escalate: true,
    retrieval: { mode: "native", status: "not_used", reason: "source_conflict" },
  });
  expect(retrieve).toHaveBeenCalledTimes(1);
  expect(call).not.toHaveBeenCalled();
  expect(authorise).not.toHaveBeenCalled();
});
test("a concurrent approved revision appearing after translation fences the next remote transfer", async () => {
  const { k, call, add, authorise } = await setup();
  await add({ ...demoManifest(), revision: "1" });
  const translate = call.getMockImplementation()!;
  call.mockImplementationOnce(async (...args) => {
    await add({ ...demoManifest(), revision: "2" }, "The label on the synthetic motor is red.");
    return translate(...args);
  });
  expect(await k.ask(demoReader, "press 4", tamil, undefined, authorise))
    .toMatchObject({ status: "error", code: "query_assistance_context_changed" });
  expect(call).toHaveBeenCalledTimes(1);
});
test.each(["wrong_asset", "wrong_model", "wrong_tenant", "wrong_group", "revoked", "superseded"] as const)(
  "assistance cannot discover or transfer questions for %s sources", async kind => {
    const { k, call, add, authorise, conn } = await setup();
    const manifest = kind === "wrong_asset" ? demoManifest("MCH-014") : demoManifest();
    const doc = await add(manifest);
    if (kind === "wrong_model") conn.prepare("UPDATE knowledge_assets SET model='OTHER' WHERE asset='MCH-004'").run();
    if (kind === "wrong_group") conn.prepare("UPDATE knowledge_documents SET manifest=? WHERE id=?")
      .run(JSON.stringify({ ...manifest, groups: ["engineers"] }), doc.id);
    if (kind === "revoked") await k.decide(demoEngineer, doc.id, doc.checksum, "revoked", "Synthetic revocation");
    if (kind === "superseded") conn.prepare("UPDATE knowledge_documents SET status='superseded' WHERE id=?").run(doc.id);
    const identity = kind === "wrong_tenant" ? { ...demoReader, tenant: "other" } : demoReader;
    expect(await k.ask(identity, "press 4", tamil, undefined, authorise)).toMatchObject({ status: "no_evidence" });
    expect(call).not.toHaveBeenCalled();
  });
test.each([1, 2])("source revocation during generation call %s fences the next transfer/retrieval", async revokeAt => {
  const { k, call, add, authorise } = await setup();
  const doc = await add(), normal = call.getMockImplementation()!;
  let calls = 0;
  call.mockImplementation(async (...args) => {
    if (++calls === revokeAt) await k.decide(demoEngineer, doc.id, doc.checksum, "revoked", "Synthetic revocation during generation");
    return normal(...args);
  });
  expect(await k.ask(demoReader, "press 4", tamil, undefined, authorise))
    .toMatchObject({ status: "error", code: "query_assistance_context_changed", retrieval: { status: "failed" } });
  expect(call).toHaveBeenCalledTimes(revokeAt);
});
test("assistance refuses to transfer any question without a live caller-authorization hook", async () => {
  const { k, call, add } = await setup();
  await add();
  expect(await k.ask(demoReader, "press 4", tamil)).toMatchObject({ status: "error", code: "query_assistance_context_changed" });
  expect(call).not.toHaveBeenCalled();
});
test.each([1, 2, 3, 4])("caller policy withdrawal on check %s fences the next transfer/retrieval/output", async revokeAt => {
  const { k, call, add, authorise, provider } = await setup();
  await add();
  const retrieve = vi.spyOn(provider, "retrieve");
  let checks = 0;
  authorise.mockImplementation(async () => ++checks >= revokeAt ? { ...demoReader, assets: [] } : demoReader);
  expect(await k.ask(demoReader, "press 4", tamil, undefined, authorise))
    .toMatchObject({ status: "error", code: "query_assistance_context_changed" });
  expect(call).toHaveBeenCalledTimes(Math.min(revokeAt - 1, 2));
  expect(retrieve).toHaveBeenCalledTimes(revokeAt <= 3 ? 1 : 2);
});
test("source revocation during assisted local retrieval and during selection cannot escape final source checks", async () => {
  for (const stage of ["retrieve", "select"] as const) {
    const { k, call, add, authorise, provider } = await setup();
    const doc = await add();
    if (stage === "retrieve") {
      const retrieve = provider.retrieve.bind(provider);
      vi.spyOn(provider, "retrieve").mockImplementation(async (question, files, signal) => {
        const evidence = await retrieve(question, files, signal);
        if (question === english) await k.decide(demoEngineer, doc.id, doc.checksum, "revoked", "Synthetic late revocation");
        return evidence;
      });
    } else {
      const select = provider.select.bind(provider);
      vi.spyOn(provider, "select").mockImplementation(async (...args) => {
        const selected = await select(...args);
        await k.decide(demoEngineer, doc.id, doc.checksum, "revoked", "Synthetic selection revocation");
        return selected;
      });
    }
    expect(await k.ask(demoReader, "press 4", tamil, undefined, authorise)).toMatchObject({ status: "error", code: "invalid_citation" });
    expect(call).toHaveBeenCalledTimes(2);
  }
});
test("final authorization cannot return a revoked citation merely because another English source remains eligible", async () => {
  const { k, add, authorise } = await setup();
  const doc = await add();
  await add({ ...demoManifest(), documentId: "other-manual" }, "The synthetic lunch menu is rice.");
  let checks = 0;
  authorise.mockImplementation(async () => {
    if (++checks === 4) await k.decide(demoEngineer, doc.id, doc.checksum, "revoked", "Synthetic final-check revocation");
    return demoReader;
  });
  expect(await k.ask(demoReader, "press 4", tamil, undefined, authorise))
    .toMatchObject({ status: "error", code: "query_assistance_context_changed" });
});
test("an unrelated assisted query remains no-evidence, and candidate errors never become apparent success", async () => {
  const { k, call, add, authorise, conn } = await setup();
  await add();
  call.mockImplementationOnce(async () => {
    const result = new GenerateContentResponse();
    result.candidates = [{ finishReason: FinishReason.STOP, content: { parts: [{ text: JSON.stringify({ language: "ta", query: "Where is the synthetic lunch menu?" }) }] } }];
    return result;
  });
  call.mockImplementationOnce(async () => {
    const result = new GenerateContentResponse();
    result.candidates = [{ finishReason: FinishReason.STOP, content: { parts: [{ text: '{"verdict":"equivalent"}' }] } }];
    return result;
  });
  expect(await k.ask(demoReader, "press 4", tamil, undefined, authorise))
    .toMatchObject({ status: "no_evidence", retrieval: { mode: "assisted", status: "used" } });
  call.mockRejectedValue(new Error(`PRIVATE ${tamil} fabricated model output`));
  const result = await k.ask(demoReader, "press 4", tamil, undefined, authorise);
  expect(result).toMatchObject({ status: "error", code: "query_assistance_unavailable", retrieval: { status: "failed" } });
  expect(JSON.stringify(result.status === "error" ? result.message : "")).not.toContain("PRIVATE");
  expect(JSON.stringify(conn.prepare("SELECT payload FROM audit").all())).not.toMatch(/PRIVATE|மோட்டாரில்|fabricated model output/);
});
test("a nonresponding translation shares the Knowledge deadline; aborting the caller cancels without producing a result", async () => {
  const { k, call, add, authorise } = await setup(true, 20);
  await add();
  call.mockImplementation(() => new Promise(() => {}));
  const result = await k.ask(demoReader, "press 4", tamil, undefined, authorise);
  expect(result).toMatchObject({ status: "error", code: "timeout", retrieval: { status: "failed" } });
  expect(call).toHaveBeenCalledTimes(1);
  const controller = new AbortController();
  const pending = k.ask(demoReader, "press 4", tamil, controller.signal, authorise);
  controller.abort();
  await expect(pending).rejects.toThrow();
});
test("a prepared question translation is reused by the later ask, which still retrieves and cites current sources", async () => {
  const { k, call, add, authorise } = await setup(true, 50);
  await add();
  k.prepareQuestion(demoReader, "press 4", tamil, authorise);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
  // The prepared work did not cost this ask its own deadline: the translation is not repeated.
  const result = await k.ask(demoReader, "press 4", tamil, undefined, authorise);
  expect(result).toMatchObject({ status: "success", evidence: [{ quote: "The label on the synthetic motor is blue." }],
    retrieval: { original_question: tamil, mode: "assisted" } });
  expect(call).toHaveBeenCalledTimes(2);
  // A preparation is used once; a repeated question is translated afresh.
  await k.ask(demoReader, "press 4", tamil, undefined, authorise);
  expect(call).toHaveBeenCalledTimes(4);
});
