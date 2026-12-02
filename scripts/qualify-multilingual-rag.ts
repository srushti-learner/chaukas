import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { connect } from "../src/db.js";
import { configFromEnv } from "../src/config.js";
import { makeClient } from "../src/genai.js";
import { Knowledge, type KnowledgeResult, type PlantIdentity } from "../src/knowledge.js";
import { LocalKnowledgeProvider } from "../src/knowledgeLocal.js";
import { LocalEmbedder, verifyModelArtifact, type Embedder } from "../src/localEmbedding.js";
import { LANGUAGES, type Language } from "../src/language.js";
import { googleQueryAssistant, type QueryAssistant } from "../src/queryAssistance.js";
import { AliasIndex } from "../src/resolve.js";
import { syntheticPdf } from "./ragFixtures.js";
import { modelUsage } from "../src/modelUsage.js";

interface Fixture {
  version: 1;
  documents: { id: string; text: string; language: "en" }[];
  positiveQuestions: Record<Language, string[]>;
  positiveExpectedDocumentOrder: string[];
  unanswerableQuestions: { language: Language; question: string; expected: "must_not_answer" }[];
}
class QualificationError extends Error {}
let stage = "inputs";
let assistantForReport: QueryAssistant | undefined;
function providerCalls() {
  return modelUsage.report().recent_calls.map(call => ({ purpose: call.purpose, model: call.model, status: call.status,
    elapsed_ms: call.elapsed_ms, prompt_tokens: call.prompt_tokens, output_tokens: call.output_tokens,
    cached_tokens: call.cached_tokens, thought_tokens: call.thought_tokens, failure: call.failure }));
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new QualificationError("Invalid qualification fixture object.");
  return value as Record<string, unknown>;
}
function question(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2000 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new QualificationError("Invalid qualification question.");
  }
  return value;
}
export function parseQualificationFixture(value: unknown): Fixture {
  const body = object(value);
  if (body.version !== 1 || !Array.isArray(body.documents) || !body.documents.length || body.documents.length > 12
    || !Array.isArray(body.positiveExpectedDocumentOrder) || !body.positiveExpectedDocumentOrder.length
    || body.positiveExpectedDocumentOrder.length > 4 || !Array.isArray(body.unanswerableQuestions)
    || body.unanswerableQuestions.length !== 6) throw new QualificationError("Invalid qualification fixture shape or bounds.");
  const documents = body.documents.map(value => {
    const doc = object(value);
    if (typeof doc.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(doc.id) || doc.language !== "en"
      || typeof doc.text !== "string" || !doc.text.trim() || doc.text.length > 1000 || /[^\x20-\x7e]/.test(doc.text)
      || doc.text.split(/\s+/).some(word => word.length > 80)) {
      throw new QualificationError("Qualification documents must be bounded, synthetic ASCII English text for the text-PDF fixture.");
    }
    return { id: doc.id, text: doc.text, language: "en" as const };
  });
  const ids = new Set(documents.map(doc => doc.id));
  if (ids.size !== documents.length) throw new QualificationError("Qualification document IDs must be unique.");
  const order = body.positiveExpectedDocumentOrder.map(id => {
    if (typeof id !== "string" || !ids.has(id)) throw new QualificationError("Unknown expected qualification document.");
    return id;
  });
  const positives = object(body.positiveQuestions);
  if (Object.keys(positives).length !== LANGUAGES.length) throw new QualificationError("Qualification requires all six languages.");
  const positiveQuestions = Object.fromEntries(LANGUAGES.map(language => {
    const queries = positives[language];
    if (!Array.isArray(queries) || queries.length !== order.length) throw new QualificationError("Qualification positive question order does not match expected documents.");
    return [language, queries.map(question)];
  })) as Record<Language, string[]>;
  const unanswerableQuestions = body.unanswerableQuestions.map(value => {
    const entry = object(value), language = LANGUAGES.find(language => language === entry.language);
    if (!language || entry.expected !== "must_not_answer") throw new QualificationError("Invalid unanswerable qualification case.");
    return { language, question: question(entry.question), expected: "must_not_answer" as const };
  });
  if (new Set(unanswerableQuestions.map(entry => entry.language)).size !== 6) throw new QualificationError("Qualification requires one unanswerable case per language.");
  return { version: 1, documents, positiveQuestions, positiveExpectedDocumentOrder: order, unanswerableQuestions };
}

const originalTamil = {
  documents: [
    { id: "original-motor", text: "The label on the synthetic motor is blue.", language: "en" as const },
    { id: "original-menu", text: "The synthetic lunch menu is rice and vegetables.", language: "en" as const },
    { id: "original-calendar", text: "The synthetic office calendar lists a holiday in June.", language: "en" as const },
  ],
  question: "மோட்டாரில் உள்ள லேபிளின் நிறம் என்ன?",
};
const normal = (text: string) => text.replace(/\s+/g, " ").trim();
export function qualificationCorrect(result: KnowledgeResult, expected: string | undefined, documents: Fixture["documents"]): boolean {
  if (!expected) return result.status === "no_evidence" && result.reason === "insufficient" && !result.escalate
    && result.evidence.length === 0 && result.retrieval?.status !== "failed";
  const source = documents.find(doc => doc.id === expected)!;
  return result.status === "success" && result.evidence.length > 0
    && result.evidence.every(citation => citation.document_id === expected && normal(source.text).includes(normal(citation.quote)));
}

export async function qualifyCorpus(documents: Fixture["documents"], cases: { id: string; question: string; expected?: string }[],
  model: Embedder, assistant: QueryAssistant) {
  const conn = connect(":memory:");
  const machine = "QUAL-MOTOR";
  const identity: PlantIdentity = { subject: "synthetic-qualification", user: "Synthetic qualification", tenant: "synthetic",
    site: "synthetic", groups: ["synthetic"], assets: [machine], role: "engineer" };
  const index = AliasIndex.fromDb(conn);
  const provider = new LocalKnowledgeProvider(conn, { model: "bge-m3" }, model);
  const baseline = new Knowledge(conn, index, provider);
  const assisted = new Knowledge(conn, index, provider, 15_000, undefined, assistant);
  try {
    await baseline.registerAsset(identity, machine, "SYNTHETIC", { displayName: "Qualification motor", line: "Synthetic" });
    const resolution = index.resolve("machine", machine);
    if (resolution.status !== "resolved" || resolution.candidates.length !== 1 || resolution.candidates[0].id !== machine) {
      throw new QualificationError("Synthetic qualification asset did not resolve exactly.");
    }
    for (const document of documents) {
      const lines: string[] = [];
      for (const word of document.text.split(/\s+/)) {
        const last = lines.length - 1;
        if (last < 0 || lines[last].length + word.length + 1 > 80) lines.push(word);
        else lines[last] += ` ${word}`;
      }
      const doc = await baseline.ingest(identity, { documentId: document.id, revision: "1", title: document.id,
        tenant: identity.tenant, site: identity.site, assets: identity.assets, groups: identity.groups, model: "SYNTHETIC",
        effectiveAt: 1, language: document.language, source: "synthetic-qualification" },
      syntheticPdf([lines.join("\n")]));
      const approved = await baseline.decide(identity, doc.id, doc.checksum, "approved", "Synthetic qualification only");
      if (approved.status !== "ready") throw new QualificationError("Synthetic qualification indexing failed.");
    }
    const reader: PlantIdentity = { ...identity, role: "reader" };
    const results = [];
    for (const entry of cases) {
      const native = await baseline.ask(reader, machine, entry.question, AbortSignal.timeout(180000));
      const improved = await assisted.ask(reader, machine, entry.question, AbortSignal.timeout(15000), () => reader);
      results.push({ id: entry.id, expected: entry.expected ?? "must_not_answer",
        baselineCorrect: qualificationCorrect(native, entry.expected, documents), passes: qualificationCorrect(improved, entry.expected, documents),
        status: improved.status, mode: improved.retrieval?.mode ?? "native", assistance: improved.retrieval?.status,
        reason: improved.retrieval?.reason, code: improved.status === "error" ? improved.code : undefined,
        documentIds: "evidence" in improved ? improved.evidence.map(citation => citation.document_id) : [] });
    }
    return results;
  } finally { await assisted.close(); conn.close(); }
}

async function main() {
  const { values } = parseArgs({ options: {
    fixture: { type: "string" }, "fixture-sha256": { type: "string" }, "allow-google": { type: "boolean" },
    "max-requests": { type: "string" }, "max-output-tokens": { type: "string" },
  } });
  const maxRequests = Number(values["max-requests"]), maxOutputTokens = Number(values["max-output-tokens"]);
  if (!values["allow-google"] || !values.fixture || !/^[a-f0-9]{64}$/.test(values["fixture-sha256"] ?? "")
    || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 64
    || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 20480) {
    throw new QualificationError("Explicit synthetic Google approval, fixture path/hash and bounded request/output-token budgets are required.");
  }
  const bytes = await readFile(values.fixture);
  if (bytes.length > 64000 || createHash("sha256").update(bytes).digest("hex") !== values["fixture-sha256"]) {
    throw new QualificationError("Qualification fixture does not match the independently frozen digest or size limit.");
  }
  const fixture = parseQualificationFixture(JSON.parse(bytes.toString("utf8")));
  const cfg = configFromEnv();
  if (!cfg.ragQueryAssistance || !cfg.useVertex || !cfg.vertexProject) {
    throw new QualificationError("Qualification requires explicit RAG_QUERY_ASSISTANCE=google and the existing Vertex project/ADC route.");
  }
  if (["GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "GOOGLE_API_KEY"].some(name => process.env[name])) {
    throw new QualificationError("Qualification requires attached service-account ADC, not key files or API keys.");
  }
  const directory = process.env.RAG_LOCAL_MODEL_DIR, digest = process.env.RAG_ARTIFACT_MANIFEST_SHA256;
  if (process.platform !== "linux" || !directory?.startsWith("/") || !digest) {
    throw new QualificationError("Qualify only in Linux with the explicitly approved mounted BGE artifact and manifest digest.");
  }
  stage = "artifact";
  await verifyModelArtifact("bge-m3", directory, digest);
  const assistant = googleQueryAssistant(makeClient({ ...cfg, vertexLocation: cfg.replyTranslationLocation }),
    cfg.replyTranslationModel, cfg.replyTranslationLocation, { maxRequests, maxOutputTokens });
  assistantForReport = assistant;
  stage = "model";
  const model = await LocalEmbedder.load("bge-m3", directory);
  try {
    stage = "original-tamil-corpus";
    const original = await qualifyCorpus(originalTamil.documents,
      [{ id: "original-ta-end-to-end", question: originalTamil.question, expected: "original-motor" }], model, assistant);
    const cases = LANGUAGES.flatMap(language => fixture.positiveQuestions[language].map((question, i) =>
      ({ id: `${language}:positive:${i}`, question, expected: fixture.positiveExpectedDocumentOrder[i] })));
    stage = "heldout-corpus";
    const results = await qualifyCorpus(fixture.documents, [...cases,
      ...fixture.unanswerableQuestions.map(entry => ({ id: `${entry.language}:unanswerable`, question: entry.question }))], model, assistant);
    const all = [...original, ...results];
    const passes = all.every(result => result.passes) && all.some(result => !result.baselineCorrect && result.passes);
    console.log(JSON.stringify({ kind: "assisted-end-to-end-not-raw-embedding", fixtureSha256: values["fixture-sha256"],
      fingerprint: model.fingerprint, providerModel: cfg.replyTranslationModel, providerLocation: cfg.replyTranslationLocation,
      usage: assistant.usage(), providerCalls: providerCalls(), maxRequests, maxOutputTokens, passes, results: all,
      platform: process.platform, arch: process.arch, maxRssKiB: process.resourceUsage().maxRSS,
      limitation: "Question-only two-call screening is probabilistic. Small synthetic qualification is not general language or plant-domain validation." }, null, 2));
    if (!passes) {
      throw new QualificationError("End-to-end qualification failed or did not demonstrate improvement. Raw embedding qualification remains separate and unchanged.");
    }
  } finally { await model.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ status: "failed", stage, usage: assistantForReport?.usage(), providerCalls: providerCalls(),
      message: error instanceof QualificationError ? error.message
      : "Qualification input, artifact or runtime failed; inspect the explicit inputs and sanitized result report." }));
    process.exitCode = 1;
  });
}
