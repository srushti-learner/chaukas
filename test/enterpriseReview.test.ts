import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { REVIEW_ENGINE, REVIEW_ASSISTANT, GoogleEnterpriseReviewer, parseReviewFrames, parseReviewQualification,
  reviewHash, type ReviewQualification, type ReviewContext, type ReviewHttp, type ReviewDraft } from "../src/enterpriseReview.js";
import { migrations } from "../src/storage/migrations.js";
import { asStorage, type Storage } from "../src/storage.js";
import { bootstrapPlant, PlantMemberships, statement } from "../src/plantMembership.js";
import { PlantWorkflow } from "../src/plantWorkflow.js";
import { PlantReview } from "../src/plantReview.js";
import { Knowledge } from "../src/knowledge.js";
import { KnowledgeRepository } from "../src/knowledgeStorage.js";
import { AliasIndex } from "../src/resolve.js";
import { newAction } from "../src/actions.js";
import { defaultConfig, validateDeploymentConfig } from "../src/config.js";

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

const instruction = "Operator-reviewed synthetic-only review instruction\n";
const qualification: ReviewQualification = { version: 1, syntheticOnly: true, tenant: "synthetic", site: "qualification",
  rootPolicySha256: "a".repeat(64), plantVersion: 1,
  runtimeServiceAccount: "chaukas-pilot-runtime@project-9b338242-e38a-43db-820.iam.gserviceaccount.com",
  instructionSha256: reviewHash(instruction), requests: [{ id: 1, payloadSha256: "b".repeat(64) }],
  documents: [{ id: "document-row", documentId: "synthetic-label", revision: "1-synthetic", sha256: reviewHash("synthetic original") }] };
const draft: ReviewDraft = { status: "no_evidence", summary: "Condition and bearing compatibility remain unverified.",
  reportedFacts: ["A damaged label was reported, not independently verified."],
  supportedFacts: [{ text: "The synthetic model's inspection label is blue.", evidenceIds: ["chunk-1"] }],
  missingEvidence: ["No condition inspection, compatibility evidence or stock read was supplied."],
  conflicts: [], cautions: ["A label reference is not an operating procedure or authority to work."] };
const context: ReviewContext = { schemaVersion: 1, language: "en", plant: "synthetic-qualification", question: "Review this request.",
  equipment: { id: "A", model: "synthetic-model" }, request: { id: 1, kind: "request_part", reportedIssue: "synthetic damaged label", parts: [["P", 1]] },
  evidence: [{ id: "chunk-1", kind: "approved_document", documentId: "synthetic-label", revision: "1-synthetic",
    sha256: qualification.documents[0].sha256, chunkId: "chunk-1", page: 1, model: "synthetic-model",
    quote: "This synthetic model has a blue inspection label. Not an operating procedure." }] };
function frames(value: unknown = draft): unknown[] {
  const json = JSON.stringify(value);
  const deltas = Array.from({ length: 11 }, (_, i) => json.slice(Math.floor(json.length * i / 11), Math.floor(json.length * (i + 1) / 11)));
  return [...deltas.map(text => ({ answer: { state: "IN_PROGRESS", replies: [{ groundedContent: { content: { text } } }] },
    diagnosticInfo: { text: "DO NOT EXPOSE PLANNER" }, assistToken: "DO NOT EXPOSE TOKEN" })),
  { answer: { state: "SUCCEEDED", replies: [{ groundedContent: {} }] }, sessionInfo: { session: "DO NOT EXPOSE SESSION" } }];
}
function transport(response: unknown = frames()) {
  const engine: Record<string, unknown> = { name: REVIEW_ENGINE, appType: "APP_TYPE_INTRANET" };
  const assistant: Record<string, unknown> = { name: REVIEW_ASSISTANT, webGroundingType: "WEB_GROUNDING_TYPE_DISABLED",
    enabledActions: {}, enabledTools: {},
    generationConfig: { systemInstruction: { additionalSystemInstruction: instruction } } };
  const http = vi.fn<ReviewHttp>(async request => ({ status: 200,
    data: request.method === "POST" ? response : request.url.endsWith(REVIEW_ENGINE) ? engine : assistant }));
  return { engine, assistant, http };
}
test("qualified 12-frame JSON array preserves conservative no_evidence and never returns thought/planner/token/session data", () => {
  const response = frames();
  response.unshift({ answer: { state: "IN_PROGRESS", replies: [{ groundedContent: { content: { text: "SECRET THOUGHT", thought: true } } }] } });
  const result = parseReviewFrames(response, new Set(["chunk-1"]));
  expect(result).toEqual(draft);
  expect(JSON.stringify(result)).not.toMatch(/SECRET|DO NOT EXPOSE/);
  expect(parseReviewFrames([{ answer: { state: "IN_PROGRESS", replies: [{ groundedContent: { content: { text: " " } } }] } }, ...frames()],
    new Set(["chunk-1"]))).toEqual(draft);
});
test("documented metadata-only frames preserve fragmented strict grounded JSON without publishing metadata", () => {
  const evidenceId = "53565c84-055d-4623-96c5-5ee7e577bfa5";
  const grounded: ReviewDraft = { ...draft, status: "grounded",
    summary: "The synthetic inspection label is blue and reads BLUE ORBIT; condition remains unverified.",
    supportedFacts: [{ text: "The synthetic inspection label is blue and reads BLUE ORBIT.", evidenceIds: [evidenceId] }] };
  const response = frames(grounded);
  const metadata = { assistToken: "DO NOT EXPOSE TOKEN", invocationTools: [], invokedSkills: [], connectorAuthErrors: [] };
  response.unshift(metadata);
  response.splice(6, 0, metadata);
  const result = parseReviewFrames(response, new Set([evidenceId]));
  expect(result).toEqual(grounded);
  expect(JSON.stringify(result)).not.toMatch(/DO NOT EXPOSE|assistToken|sessionInfo|diagnosticInfo/);
});
test("metadata never substitutes for terminal success or permits frames after terminal", () => {
  const metadata = { assistToken: "DO NOT EXPOSE TOKEN" };
  for (const response of [[metadata], [metadata, metadata], [...frames().slice(0, -1), metadata]]) {
    expect(() => parseReviewFrames(response, new Set(["chunk-1"]))).toThrow(expect.objectContaining({ code: "enterprise_incomplete" }));
  }
  expect(() => parseReviewFrames([...frames(), metadata], new Set(["chunk-1"])))
    .toThrow(expect.objectContaining({ code: "enterprise_terminal_failure" }));
});
test.each([null, undefined, false, 1, "invalid", [], {}, { replies: [] }])(
  "present malformed answer %j is not treated as metadata-only", answer => {
    expect(() => parseReviewFrames([{ answer, assistToken: "DO NOT EXPOSE TOKEN" }, ...frames()], new Set(["chunk-1"]))).toThrow();
  });
test.each(["connectorAuthErrors", "invocationTools", "invokedSkills"])(
  "metadata-only frames still reject nonempty or unknown %s activity before skipping", field => {
    for (const activity of [["PRIVATE PROVIDER DETAIL"], { private: "PRIVATE PROVIDER DETAIL" }, "PRIVATE PROVIDER DETAIL", null, false, 1]) {
      for (const response of [[{ [field]: activity }, ...frames()], [...frames(), { [field]: activity }]]) {
        expect(() => parseReviewFrames(response, new Set(["chunk-1"])))
          .toThrow(expect.objectContaining({ code: "enterprise_unexpected_tool_activity" }));
      }
    }
    for (const activity of [[], {}]) {
      expect(parseReviewFrames([{ [field]: activity }, ...frames()], new Set(["chunk-1"]))).toEqual(draft);
    }
  });
test.each(["FAILED", "SKIPPED", "CANCELLED", "UNKNOWN"])("terminal %s never publishes partial output", state => {
  expect(() => parseReviewFrames([...frames().slice(0, -1), { answer: { state } }], new Set(["chunk-1"]))).toThrow();
});
test("incomplete, malformed, oversized, invented citations, extra keys and inconsistent drafts fail closed", () => {
  expect(() => parseReviewFrames(frames().slice(0, -1), new Set(["chunk-1"]))).toThrow();
  expect(() => parseReviewFrames(frames(), new Set(["different-source"]))).toThrow();
  expect(() => parseReviewFrames([...frames(), ...frames()], new Set(["chunk-1"]))).toThrow();
  expect(() => parseReviewFrames({ answer: { state: "SUCCEEDED" } }, new Set())).toThrow();
  expect(() => parseReviewFrames(frames({ ...draft, summary: "x".repeat(65000) }), new Set(["chunk-1"]))).toThrow();
  expect(() => parseReviewFrames(frames({ ...draft, missingEvidence: [] }), new Set(["chunk-1"]))).toThrow();
  expect(() => parseReviewFrames(frames({ ...draft, status: "grounded", conflicts: ["Conflicting revisions"] }), new Set(["chunk-1"]))).toThrow();
  expect(() => parseReviewFrames(frames({ ...draft, extra: "untrusted action" }), new Set(["chunk-1"]))).toThrow();
});
test.each(["connectorAuthErrors", "invocationTools", "invokedSkills"])("context-only frames reject nonempty %s without exposing diagnostics", field => {
  const reply = { groundedContent: {} };
  for (const activity of [["PRIVATE PROVIDER DETAIL"], { private: "PRIVATE PROVIDER DETAIL" }, "PRIVATE PROVIDER DETAIL", null]) {
    const terminals = [
      { answer: { state: "SUCCEEDED", replies: [reply] }, [field]: activity },
      { answer: { state: "SUCCEEDED", replies: [reply], [field]: activity } },
      { answer: { state: "SUCCEEDED", replies: [{ ...reply, [field]: activity }] } },
    ];
    for (const terminal of terminals) {
      try {
        parseReviewFrames([...frames().slice(0, -1), terminal], new Set(["chunk-1"]));
        expect.unreachable("Tool/connector-bearing response must be rejected");
      } catch (error) {
        expect(error).toMatchObject({ code: "enterprise_unexpected_tool_activity",
          message: "Gemini Enterprise review is unavailable. No draft or maintenance action was published." });
      }
    }
  }
  expect(parseReviewFrames([...frames().slice(0, -1),
    { answer: { state: "SUCCEEDED", replies: [reply] }, [field]: [] }], new Set(["chunk-1"]))).toEqual(draft);
});
test("transport pins Google Engine/Assistant, live context-only settings and exact instruction before fresh-session POST", async () => {
  const { http } = transport(), beforeSubmit = vi.fn(async () => {});
  const review = new GoogleEnterpriseReviewer(qualification, http);
  expect(await review.review(context, new AbortController().signal, beforeSubmit)).toEqual(draft);
  expect(beforeSubmit).toHaveBeenCalledOnce();
  expect(http.mock.calls.map(([r]) => [r.method, r.url])).toEqual([
    ["GET", `https://discoveryengine.googleapis.com/v1/${REVIEW_ENGINE}`],
    ["GET", `https://discoveryengine.googleapis.com/v1/${REVIEW_ASSISTANT}`],
    ["POST", `https://discoveryengine.googleapis.com/v1/${REVIEW_ASSISTANT}:streamAssist`],
  ]);
  expect(http.mock.calls[2][0].data).toEqual({ query: { text: JSON.stringify(context) },
    userMetadata: { timeZone: "Asia/Kolkata", preferredLanguageCode: "en" } });
  expect(http.mock.calls[2][0].data).not.toHaveProperty("session");
});
test("review transport accepts documented metadata frames without retrying or returning private metadata", async () => {
  const { http } = transport([{ assistToken: "DO NOT EXPOSE TOKEN" }, ...frames()]);
  const result = await new GoogleEnterpriseReviewer(qualification, http).review(context, new AbortController().signal, async () => {});
  expect(result).toEqual(draft);
  expect(http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(1);
});
test.each([
  { code: "enterprise_invalid_response", reason: "frames", response: null },
  { code: "enterprise_invalid_response", reason: "frame_structure", response: [null] },
  { code: "enterprise_invalid_response", reason: "answer_structure", response: [{ answer: null, assistToken: "PRIVATE TOKEN" }, ...frames()] },
  { code: "enterprise_incomplete", reason: "terminal_required", response: [{ assistToken: "PRIVATE TOKEN" }] },
  { code: "enterprise_terminal_failure", reason: "answer_state", response: [{ answer: { state: "FAILED" } }] },
  { code: "enterprise_invalid_response", reason: "content_structure", response: [{ answer: { state: "SUCCEEDED",
    replies: [{ groundedContent: { content: "PRIVATE CONTENT" } }] } }] },
  { code: "enterprise_invalid_response", reason: "draft_fields", response: frames({ ...draft, PRIVATE_KEY: "PRIVATE VALUE" }) },
  { code: "enterprise_invalid_response", reason: "draft_status", response: frames({ ...draft, status: "PRIVATE STATUS" }) },
  { code: "enterprise_invalid_response", reason: "summary", response: frames({ ...draft, summary: "" }) },
  { code: "enterprise_invalid_response", reason: "draft_consistency", response: frames({ ...draft, missingEvidence: [] }) },
  { code: "enterprise_invalid_citation", reason: "citation", response: frames({ ...draft,
    supportedFacts: [{ text: "PRIVATE TEXT", evidenceIds: ["PRIVATE EVIDENCE"] }] }) },
  { code: "enterprise_unexpected_tool_activity", reason: "activity", response: [{ invocationTools: ["PRIVATE TOOL"] }, ...frames()] },
])("response rejection logs only the fixed $reason predicate and code, without retry", async ({ code, reason, response }) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { http } = transport(response);
    await expect(new GoogleEnterpriseReviewer(qualification, http).review(context, new AbortController().signal, async () => {}))
      .rejects.toMatchObject({ code, httpStatus: 503,
        message: "Gemini Enterprise review is unavailable. No draft or maintenance action was published." });
    expect(log.mock.calls).toEqual([["[chaukas] enterprise response rejected:", { stage: "response_frames", code, reason }]]);
    expect(http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(1);
  } finally { log.mockRestore(); }
});
test.each([
  { format: "empty", content: " \n " },
  { format: "json_like", content: '{"summary":"PRIVATE CONTENT"' },
  { format: "markdown_fenced", content: "```json\n" + JSON.stringify(draft) + "\n```" },
  { format: "other", content: "PRIVATE CONTENT" },
])("malformed JSON logs only the fixed $format category, never its text or a repaired draft", async ({ format, content }) => {
  const { http } = transport([{ answer: { state: "SUCCEEDED", replies: [{ groundedContent: { content: { text: content } } }] },
    assistToken: "PRIVATE TOKEN", sessionInfo: { session: "PRIVATE SESSION" } }]);
  await expect(new GoogleEnterpriseReviewer(qualification, http).review(context, new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ code: "enterprise_invalid_response", httpStatus: 503,
      message: "Gemini Enterprise review is unavailable. No draft or maintenance action was published." });
  expect(vi.mocked(console.error).mock.calls).toEqual([["[chaukas] enterprise response rejected:",
    { stage: "response_frames", code: "enterprise_invalid_response", reason: "json_parse", format }]]);
  expect(http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(1);
});
test("actual empty Assistant action/tool maps and omitted maps allow context-only review", async () => {
  for (const value of [{}, undefined]) {
    const { assistant, http } = transport();
    assistant.enabledActions = assistant.enabledTools = value;
    await expect(new GoogleEnterpriseReviewer(qualification, http).review(context, new AbortController().signal, async () => {}))
      .resolves.toEqual(draft);
    expect(http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(1);
  }
});
test.each(["enabledActions", "enabledTools"])("Assistant %s rejects arrays, nonobjects and nonempty maps", async field => {
  for (const value of [[], ["write"], { write: {} }, null, false, "", new Date(0)]) {
    const { assistant, http } = transport();
    assistant[field] = value;
    await expect(new GoogleEnterpriseReviewer(qualification, http).review(context, new AbortController().signal, async () => {}))
      .rejects.toMatchObject({ code: "enterprise_policy_changed" });
    expect(http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
  }
});
test.each(["corpus", "appType", "engineName", "web", "actions", "tools", "instruction", "assistantName"])(
  "changed %s policy prevents context submission", async mutation => {
    const { engine, assistant, http } = transport();
    if (mutation === "corpus") engine.dataStoreIds = ["private-corpus"];
    if (mutation === "appType") engine.appType = "APP_TYPE_SEARCH";
    if (mutation === "engineName") engine.name = "other";
    if (mutation === "web") assistant.webGroundingType = "WEB_GROUNDING_TYPE_ALL";
    if (mutation === "actions") assistant.enabledActions = { write: {} };
    if (mutation === "tools") assistant.enabledTools = { search: {} };
    if (mutation === "instruction") assistant.generationConfig = { systemInstruction: { additionalSystemInstruction: instruction.trim() } };
    if (mutation === "assistantName") assistant.name = "other";
    await expect(new GoogleEnterpriseReviewer(qualification, http).review(context, new AbortController().signal, async () => {}))
      .rejects.toMatchObject({ code: "enterprise_policy_changed" });
    expect(http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
  });
test("HTTP errors, provider exceptions, cancellation and before-submit revocation never become fallback success or automatic retry", async () => {
  const denied = vi.fn<ReviewHttp>(async () => ({ status: 403, data: { private: "provider diagnostics" } }));
  await expect(new GoogleEnterpriseReviewer(qualification, denied).review(context, new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ code: "enterprise_permission_denied" });
  expect(denied).toHaveBeenCalledOnce();
  const throwing = vi.fn<ReviewHttp>(async () => { throw new Error("sensitive provider details"); });
  await expect(new GoogleEnterpriseReviewer(qualification, throwing).review(context, new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ code: "enterprise_provider_failed" });
  const { http } = transport();
  await expect(new GoogleEnterpriseReviewer(qualification, http).review(context, new AbortController().signal,
    async () => { throw new Error("revoked"); })).rejects.toThrow();
  expect(http.mock.calls).toHaveLength(2);
  const cancelled = new AbortController();
  const hanging = vi.fn<ReviewHttp>(() => new Promise(() => {}));
  const pending = new GoogleEnterpriseReviewer(qualification, hanging).review(context, cancelled.signal, async () => {});
  cancelled.abort();
  await expect(pending).rejects.toMatchObject({ code: "enterprise_timeout" });
  expect(hanging).toHaveBeenCalledOnce();
});
test("qualification configuration is explicit, synthetic-only and not enabled by legacy RAG/Vertex settings", () => {
  expect(defaultConfig().enterpriseReviewEnabled).toBe(false);
  expect(parseReviewQualification(JSON.stringify(qualification))).toEqual(qualification);
  for (const invalid of [{ ...qualification, syntheticOnly: false }, { ...qualification, documents: [] },
    { ...qualification, requests: [{ id: 1 }] }, { ...qualification, providerUrl: "https://attacker.example" },
    { ...qualification, runtimeServiceAccount: "other@example.com" }]) expect(() => parseReviewQualification(JSON.stringify(invalid))).toThrow();
  expect(() => validateDeploymentConfig(defaultConfig({ enterpriseReviewEnabled: true }))).toThrow();
});
test("real attached-identity transport uses only pinned hosts, bounded metadata ADC and no redirects", async () => {
  const { http } = transport();
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.endsWith("/default/email")) return new Response(qualification.runtimeServiceAccount, { headers: { "Metadata-Flavor": "Google" } });
    if (target.endsWith("/default/token")) return new Response(JSON.stringify({
      access_token: "offline-synthetic-token", expires_in: 3600, token_type: "Bearer",
    }), { headers: { "Metadata-Flavor": "Google" } });
    if (!init?.signal || init.method !== "GET" && init.method !== "POST") throw new Error("Unexpected offline Google request");
    const response = await http({ url: target, method: init.method,
      data: init.body ? JSON.parse(String(init.body)) : undefined, signal: init.signal });
    return new Response(JSON.stringify(response.data), { status: response.status });
  });
  vi.stubGlobal("fetch", fetcher);
  expect(await new GoogleEnterpriseReviewer(qualification).review(context, new AbortController().signal, async () => {})).toEqual(draft);
  expect(fetcher).toHaveBeenCalledTimes(9);
  for (const [url, init] of fetcher.mock.calls) {
    expect(String(url)).toMatch(/^(http:\/\/169\.254\.169\.254\/computeMetadata\/v1\/instance\/service-accounts\/default\/(email|token)|https:\/\/discoveryengine\.googleapis\.com\/v1\/projects\/453264103690\/)/);
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeDefined();
    if (String(url).startsWith("https:")) expect(init?.headers).toHaveProperty("Authorization", "Bearer offline-synthetic-token");
  }
});
test("wrong attached identity fails before acquiring a token or sending any Google context", async () => {
  const fetcher = vi.fn(async () => new Response("wrong-runtime@example.com", { headers: { "Metadata-Flavor": "Google" } }));
  vi.stubGlobal("fetch", fetcher);
  await expect(new GoogleEnterpriseReviewer(qualification).review(context, new AbortController().signal, async () => {}))
    .rejects.toMatchObject({ code: "enterprise_runtime_identity" });
  expect(fetcher).toHaveBeenCalledOnce();
});

const stores: Storage[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const db of stores.splice(0)) await db.close(); });
async function fixture(normal = false, aliases = false) {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(migration.sql.replaceAll("INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT"));
  const db = asStorage(sqlite); stores.push(db);
  const policy = JSON.stringify({ version: 1, bindings: {} }), root = reviewHash(policy);
  await db.run(statement("INSERT INTO cloud_policy VALUES(1,?,?)", ""), [root, policy]);
  sqlite.exec("INSERT INTO machines(id,name) VALUES('A','Synthetic model'); INSERT INTO parts(id,name,stock) VALUES('P','Synthetic part',5);");
  const adminEmail = aliases ? "admin@plant.example" : "admin@example.com";
  await bootstrapPlant(db, JSON.stringify({ version: 1, tenant: "synthetic", site: "qualification", assets: ["A"], parts: ["P"],
    groups: ["operators"], adminEmail }));
  const members = new PlantMemberships(db, "synthetic", "qualification", aliases);
  const grant = (email: string) => db.run(statement("UPDATE plant_admissions SET applied_version=desired_version,state='granted' WHERE email=?", ""), [email]);
  if (aliases) await db.run(statement("UPDATE plant_members SET issuer='urn:chaukas:prototype',subject='prototype:'||id WHERE email=?", ""), [adminEmail]);
  else await grant(adminEmail);
  const admin = aliases ? await members.authenticateAlias(adminEmail)
    : await members.authenticate("https://cloud.google.com/iap", "accounts.google.com:admin", adminEmail);
  async function add(email: string, role: "worker" | "engineer") {
    if (aliases) email = email.replace("@example.com", "@plant.example");
    await members.save(admin, { email, role, engineer: false });
    if (aliases) return members.authenticateAlias(email);
    await grant(email);
    return members.authenticate("https://cloud.google.com/iap", `accounts.google.com:${role}`, email);
  }
  const worker = await add("worker@example.com", "worker"), engineer = await add("engineer@example.com", "engineer");
  const workflow = new PlantWorkflow(db, members);
  const created = await workflow.create(worker, newAction("request_part", { machineId: "A", issue: normal ? "Pump vibration reported" : "Synthetic damaged label",
    parts: [{ partId: "P", partLabel: "Synthetic part", qty: 1 }] }), "a".repeat(20));
  if (typeof created.id !== "number") throw new Error("Expected one synthetic internal request ID");
  const requestId = created.id;
  const repository = new KnowledgeRepository(db);
  await repository.register(engineer, "A", "synthetic-model");
  await repository.insert("document-row", { documentId: "synthetic-label", revision: "1-synthetic", title: "Synthetic qualification only",
    tenant: "synthetic", site: "qualification", assets: ["A"], model: "synthetic-model", groups: ["operators"],
    effectiveAt: 0, language: "en", source: "synthetic reference" }, qualification.documents[0].sha256,
  [{ id: "chunk-1", page: 1, text: context.evidence[0].quote }], Buffer.from("synthetic original"), null);
  await repository.decision("document-row", "awaiting_approval", "ready");
  const knowledgeProvider = { upload: vi.fn(async () => { throw new Error("No RAG/provider invocation allowed"); }),
    retrieve: vi.fn(async () => { throw new Error("No RAG/provider invocation allowed"); }),
    select: vi.fn(async () => { throw new Error("No RAG/provider invocation allowed"); }) };
  const knowledge = new Knowledge(db, await AliasIndex.fromStorage(db), knowledgeProvider);
  const request = await workflow.reviewRequest(engineer, requestId);
  const pins: ReviewQualification = { ...qualification, rootPolicySha256: root,
    ...(normal ? { version: 2, syntheticOnly: false, transferApproved: true,
      assistant: "projects/operator-project/locations/global/collections/default_collection/engines/plant-review/assistants/default_assistant",
      runtimeServiceAccount: "plant-runtime@operator-project.iam.gserviceaccount.com" } : {}),
    requests: [{ id: requestId, payloadSha256: reviewHash(JSON.stringify(request.payload)) }] };
  const cfg = defaultConfig({ cloudAuthMode: aliases ? "prototype" : "iap", enterpriseReviewEnabled: true, ragTransferApproved: normal, enterpriseReviewAssistant: pins.assistant ?? REVIEW_ASSISTANT,
    enterpriseReviewQualification: JSON.stringify(pins) });
  const { engine, assistant, http } = transport();
  if (normal) {
    assistant.name = pins.assistant;
    engine.name = pins.assistant!.split("/assistants/")[0];
    http.mockImplementation(async request => ({ status: 200,
      data: request.method === "POST" ? frames() : request.url.endsWith(String(engine.name)) ? engine : assistant }));
  }
  const service = new PlantReview(cfg, members, workflow, knowledge, http);
  return { db, members, workflow, knowledge, knowledgeProvider, request, requestId, pins, cfg, service, admin, engineer, worker, http, engine, assistant };
}
test.each([false, true])("normal plant transfer uses operator pins and fresh confirmation (alias sign-in=%s)", async aliases => {
  const f = await fixture(true, aliases), signal = new AbortController().signal;
  expect(await f.service.status(f.engineer)).toMatchObject({ status: "normal_pinned", syntheticOnly: false, draftOnly: true, liveVerified: false });
  const preview = await f.service.preview(f.engineer, f.requestId);
  expect(preview.context.request.reportedIssue).toBe("pump vibration reported");
  expect(f.http).not.toHaveBeenCalled();
  for (const confirmation of [undefined, { digest: "old", confirmed: true as const }]) {
    await expect(f.service.review(async () => f.engineer, f.requestId, signal, confirmation))
      .rejects.toMatchObject({ code: "enterprise_confirmation_required" });
  }
  expect(f.http).not.toHaveBeenCalled();
  const result = await f.service.review(async () => f.engineer, f.requestId, signal, { digest: preview.digest, confirmed: true });
  expect(result).toMatchObject({ scope: "normal_pinned", draftOnly: true, draft });
  expect(f.http.mock.calls.map(([r]) => r.url)).toEqual([
    `https://discoveryengine.googleapis.com/v1/${f.pins.assistant!.split("/assistants/")[0]}`,
    `https://discoveryengine.googleapis.com/v1/${f.pins.assistant}`,
    `https://discoveryengine.googleapis.com/v1/${f.pins.assistant}:streamAssist`,
  ]);
  expect((await f.workflow.list(f.engineer)).requests[0]).toMatchObject({ status: "pending", version: 1 });
  const audit = await f.db.all<{ kind: string }>(statement("SELECT kind FROM audit ORDER BY id", ""));
  expect(audit.map(row => row.kind)).toContain("enterprise_transfer_attempt");
});
test("normal transfer rejects missing consent, unapproved sources, changed context and off-mode without remote activity", async () => {
  const f = await fixture(true), signal = new AbortController().signal;
  for (const pins of [{ ...f.pins, transferApproved: false }, { ...f.pins, assistant: "https://attacker.test" },
    { ...f.pins, version: 1 }, { ...f.pins, requests: [] }]) {
    expect(() => parseReviewQualification(JSON.stringify(pins))).toThrow();
  }
  expect(() => new PlantReview({ ...f.cfg, ragTransferApproved: false }, f.members, f.workflow, f.knowledge, f.http)).toThrow();
  const preview = await f.service.preview(f.engineer, f.requestId);
  await f.db.run(statement("UPDATE plant_requests SET version=version+1 WHERE id=?", ""), [f.requestId]);
  await expect(f.service.review(async () => f.engineer, f.requestId, signal, { digest: preview.digest, confirmed: true }))
    .rejects.toMatchObject({ code: "enterprise_confirmation_required" });
  await f.db.run(statement("UPDATE knowledge_documents SET status='revoked' WHERE id=?", ""), ["document-row"]);
  await expect(f.service.preview(f.engineer, f.requestId)).rejects.toMatchObject({ code: "enterprise_transfer_not_approved" });
  await expect(f.service.preview(f.worker, f.requestId)).rejects.toMatchObject({ code: "forbidden" });
  expect(f.http).not.toHaveBeenCalled();
});
test("normal assistant policy drift prevents plant evidence POST even after valid preview consent", async () => {
  const f = await fixture(true), preview = await f.service.preview(f.engineer, f.requestId);
  f.assistant.enabledActions = { action: {} };
  await expect(f.service.review(async () => f.engineer, f.requestId, new AbortController().signal,
    { digest: preview.digest, confirmed: true })).rejects.toMatchObject({ code: "enterprise_policy_changed" });
  expect(f.http.mock.calls.filter(([r]) => r.method === "POST")).toHaveLength(0);
});
test("real scoped request/evidence assembly exports only consented synthetic context and returns a draft with exact immutable provenance", async () => {
  const f = await fixture();
  expect(await f.service.status(f.engineer)).toMatchObject({ status: "synthetic_qualification", syntheticOnly: true, liveVerified: false });
  const result = await f.service.review(async () => f.engineer, f.requestId, new AbortController().signal);
  expect(result).toMatchObject({ draftOnly: true, scope: "synthetic_qualification", requestId: f.requestId, requestVersion: 1, draft });
  expect(result.evidence[0]).toMatchObject({ documentId: "synthetic-label", revision: "1-synthetic",
    sha256: qualification.documents[0].sha256, chunkId: "chunk-1", page: 1, quote: context.evidence[0].quote });
  const posted = JSON.stringify(f.http.mock.calls.find(([r]) => r.method === "POST")![0].data);
  expect(posted).not.toMatch(/accounts\.google|example\.com|requester|stockQuantity|availableQuantity/);
  expect(posted).toContain("Stock was not fetched");
  expect(f.knowledgeProvider.retrieve).not.toHaveBeenCalled();
  expect((await f.workflow.list(f.engineer)).requests[0]).toMatchObject({ status: "pending", version: 1, vendor_ticket_id: null });
});
test("local-only eligibility admits only the pinned pending payload and applicable sources without exposing pins or contacting a provider", async () => {
  const f = await fixture();
  const other = await f.workflow.create(f.worker, newAction("report_breakdown", {
    machineId: "A", issue: "Private report, not approved for transfer" }), "d".repeat(20));
  const requests = (await f.workflow.list(f.engineer)).requests;
  const result = await f.service.eligibility(f.engineer, requests);
  expect(result.get(f.requestId)).toMatchObject({ eligible: true });
  expect(result.get(Number(other.id))).toMatchObject({ eligible: false, message: expect.stringContaining("not operator-pinned") });
  const response = JSON.stringify(Array.from(result));
  expect(response).not.toContain(f.pins.rootPolicySha256);
  expect(response).not.toContain(f.pins.requests[0].payloadSha256);
  expect(response).not.toContain(f.pins.documents[0].id);
  expect(response).not.toContain(f.pins.runtimeServiceAccount);
  await f.db.run(statement("UPDATE knowledge_documents SET status='revoked'", ""));
  expect((await f.service.eligibility(f.engineer, requests)).get(f.requestId)?.eligible).toBe(false);
  expect(f.http).not.toHaveBeenCalled();
  await expect(f.service.eligibility(f.worker, requests)).rejects.toMatchObject({ code: "forbidden" });
});
test("eligibility rejects changed text/decided requests and surfaces unexpected storage failures", async () => {
  const f = await fixture(), requests = (await f.workflow.list(f.engineer)).requests;
  await f.db.run(statement("UPDATE plant_requests SET payload=? WHERE id=?", ""), [JSON.stringify({
    ...f.request.payload, issue: "Unconsented changed text" }), f.requestId]);
  expect((await f.service.eligibility(f.engineer, requests)).get(f.requestId)?.eligible).toBe(false);
  await f.db.run(statement("UPDATE plant_requests SET payload=? WHERE id=?", ""), [JSON.stringify(f.request.payload), f.requestId]);
  vi.spyOn(f.knowledge, "reviewEvidence").mockRejectedValueOnce(new Error("storage unavailable"));
  await expect(f.service.eligibility(f.engineer, requests)).rejects.toThrow("storage unavailable");
  await f.workflow.decide(f.engineer, f.requestId, { decision: "approved", reason: "Human review", version: 1 });
  expect((await f.service.eligibility(f.engineer, (await f.workflow.list(f.engineer)).requests)).get(f.requestId)?.eligible).toBe(false);
  expect(f.http).not.toHaveBeenCalled();
});
test("prototype self-approval does not admit an unpinned payload to Enterprise or rewrite its qualification", async () => {
  const f = await fixture(), qualification = f.cfg.enterpriseReviewQualification;
  f.cfg.deploymentMode = "cloud-run"; f.cfg.plantDemoEnabled = true; f.cfg.plantPrototypeSelfApprovalEnabled = true;
  const workflow = new PlantWorkflow(f.db, f.members, f.cfg);
  const request = Number((await workflow.create(f.engineer, newAction("report_breakdown", {
    machineId: "A", issue: "test noise" }), "d".repeat(20))).id);
  expect((await f.service.eligibility(f.engineer, (await workflow.list(f.engineer)).requests)).get(request))
    .toMatchObject({ eligible: false });
  await expect(f.service.review(async () => f.engineer, request, new AbortController().signal)).rejects.toBeInstanceOf(Error);
  await workflow.decide(f.engineer, request, { decision: "approved", reason: "Prototype only", version: 1 });
  expect((await f.service.eligibility(f.engineer, (await workflow.list(f.engineer)).requests)).get(request))
    .toMatchObject({ eligible: false });
  expect(f.cfg.enterpriseReviewQualification).toBe(qualification);
  expect(f.http).not.toHaveBeenCalled();
});
test("worker/admin/disabled configuration and unapproved request text fail before any Google call", async () => {
  const f = await fixture(), signal = new AbortController().signal;
  for (const actor of [f.worker, f.admin]) {
    await expect(f.service.status(actor)).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.service.review(async () => actor, f.requestId, signal)).rejects.toMatchObject({ code: "forbidden" });
  }
  const disabled = new PlantReview(defaultConfig(), f.members, f.workflow, f.knowledge, f.http);
  expect(await disabled.status(f.engineer)).toMatchObject({ status: "unconfigured" });
  await expect(disabled.review(async () => f.engineer, f.requestId, signal)).rejects.toMatchObject({ code: "enterprise_unconfigured" });
  await f.db.run(statement("UPDATE plant_requests SET payload=? WHERE id=?", ""), [JSON.stringify({ ...f.request.payload, issue: "private new issue" }), f.requestId]);
  await expect(f.service.review(async () => f.engineer, f.requestId, signal)).rejects.toMatchObject({ code: "enterprise_transfer_not_approved" });
  expect(f.http).not.toHaveBeenCalled();
});
test.each(["revoked", "expired", "group", "model", "checksum", "root", "plantVersion", "tenant", "partScope"])(
  "changed %s source/plant authority prevents synthetic transfer", async mutation => {
    const f = await fixture();
    if (mutation === "revoked") await f.db.run(statement("UPDATE knowledge_documents SET status='revoked'", ""));
    if (["expired", "group", "model"].includes(mutation)) {
      const row = (await new KnowledgeRepository(f.db).documents(f.engineer))[0], manifest = JSON.parse(row.manifest);
      if (mutation === "expired") manifest.expiresAt = Date.now() - 1;
      if (mutation === "group") manifest.groups = ["other"];
      if (mutation === "model") manifest.model = "different-model";
      await f.db.run(statement("UPDATE knowledge_documents SET manifest=?", ""), [JSON.stringify(manifest)]);
    }
    if (mutation === "checksum") await f.db.run(statement("UPDATE knowledge_documents SET checksum=?", ""), ["f".repeat(64)]);
    if (mutation === "root") await f.db.run(statement("UPDATE cloud_policy SET version=?", ""), ["f".repeat(64)]);
    if (mutation === "plantVersion") await f.db.run(statement("UPDATE plant_access SET version=version+1", ""));
    const actor = mutation === "tenant" ? { ...f.engineer, tenant: "foreign" }
      : mutation === "partScope" ? { ...f.engineer, parts: [] } : f.engineer;
    await expect(f.service.review(async () => actor, f.requestId, new AbortController().signal)).rejects.toThrow();
    expect(f.http).not.toHaveBeenCalled();
  });
test.each(["membership", "decision", "document", "payload", "chunks"])("in-flight %s changes suppress a completed draft", async mutation => {
  const f = await fixture(), original = f.http.getMockImplementation()!;
  f.http.mockImplementation(async request => {
    const result = await original(request);
    if (request.method === "POST") {
      if (mutation === "membership") await f.members.save(f.admin, { role: "engineer", engineer: false, enabled: false,
        version: f.engineer.membershipVersion }, f.engineer.membershipId);
      if (mutation === "decision") await f.workflow.decide(f.engineer, f.requestId, { decision: "rejected", reason: "Synthetic only", version: 1 });
      if (mutation === "document") await f.db.run(statement("UPDATE knowledge_documents SET status='revoked'", ""));
      if (mutation === "payload") await f.db.run(statement("UPDATE plant_requests SET version=version+1", ""));
      if (mutation === "chunks") await f.db.run(statement("UPDATE knowledge_documents SET chunks=?", ""),
        [JSON.stringify([{ id: "chunk-1", page: 1, text: "Changed after provider submission" }])]);
    }
    return result;
  });
  await expect(f.service.review(async () => f.engineer, f.requestId, new AbortController().signal)).rejects.toThrow();
  expect(f.http.mock.calls.filter(([r]) => r.method === "POST")).toHaveLength(1);
});
test("pre-submit source change, concurrent review and shutdown have explicit fail-closed outcomes", async () => {
  const f = await fixture(), original = f.http.getMockImplementation()!;
  f.http.mockImplementation(async request => {
    const result = await original(request);
    if (request.url.endsWith(REVIEW_ASSISTANT)) await f.db.run(statement("UPDATE knowledge_documents SET status='revoked'", ""));
    return result;
  });
  await expect(f.service.review(async () => f.engineer, f.requestId, new AbortController().signal)).rejects.toThrow();
  expect(f.http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
  const other = await fixture();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  other.http.mockImplementation(() => { started(); return new Promise(() => {}); });
  const pending = other.service.review(async () => other.engineer, other.requestId, new AbortController().signal);
  await ready;
  await expect(other.service.review(async () => other.engineer, other.requestId, new AbortController().signal)).rejects.toMatchObject({ code: "enterprise_busy" });
  other.service.close();
  await expect(pending).rejects.toMatchObject({ code: "enterprise_cancelled" });
});
test.each([false, true])("disconnect during final applicability read (stalled=%s) suppresses a completed provider draft", async stalled => {
  const f = await fixture(), controller = new AbortController(), originalHttp = f.http.getMockImplementation()!;
  let answered = false;
  f.http.mockImplementation(async request => {
    const result = await originalHttp(request);
    if (request.method === "POST") answered = true;
    return result;
  });
  const evidence = f.knowledge.reviewEvidence.bind(f.knowledge);
  vi.spyOn(f.knowledge, "reviewEvidence").mockImplementation(async (...args) => {
    const result = await evidence(...args);
    if (answered) {
      controller.abort();
      if (stalled) return new Promise(() => {});
    }
    return result;
  });
  await expect(f.service.review(async () => f.engineer, f.requestId, controller.signal)).rejects.toMatchObject({ code: "enterprise_cancelled" });
});
