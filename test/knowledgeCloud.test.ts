import type http from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import type { Db } from "../src/db.js";
import { Knowledge, KnowledgeError, type KnowledgeProvider } from "../src/knowledge.js";
import { handleKnowledge, type KnowledgeRequestContext } from "../src/knowledgeRoutes.js";
import { AliasIndex } from "../src/resolve.js";
import { freshDb } from "./helpers.js";
import { DemoKnowledgeProvider, demoEngineer, demoManifest, syntheticPdf } from "../scripts/ragFixtures.js";
import type { OriginalStore } from "../src/originalStore.js";
import { KnowledgeRepository } from "../src/knowledgeStorage.js";

const databases: Db[] = [];
const instances: Knowledge[] = [];
afterEach(async () => {
  await Promise.all(instances.splice(0).map(knowledge => knowledge.close()));
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

function setup(originals?: OriginalStore) {
  const db = freshDb(); databases.push(db);
  const provider: KnowledgeProvider = new DemoKnowledgeProvider();
  const knowledge = new Knowledge(db, AliasIndex.fromDb(db), provider, 5_000, originals);
  instances.push(knowledge);
  const identity = { ...demoEngineer, assets: ["MCH-004"] };
  const context: KnowledgeRequestContext = {
    cloud: true, plantDemo: true,
    identity: async () => identity, context: async () => ({}),
    authorise: vi.fn(async () => identity),
  };
  async function request(method: string, route: string, body?: unknown, ctx = context, onResponse?: () => void) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as http.IncomingMessage;
    req.method = method;
    let status = 0;
    let response: unknown;
    const res = {
      writeHead: (code: number) => { onResponse?.(); status = code; },
      end: (value: string | Buffer) => { onResponse?.(); response = Buffer.isBuffer(value) ? value : JSON.parse(value); },
    } as unknown as http.ServerResponse;
    await handleKnowledge(req, res, new URL(`/api/v1/knowledge${route}`, "http://fixture.invalid"), ctx, knowledge);
    return { status, body: response as Record<string, any> };
  }
  const upload = (manifest = demoManifest(), pdf = syntheticPdf(["Synthetic label reference."])) =>
    request("POST", "/documents", { manifest, pdfBase64: pdf.toString("base64") });
  return { db, provider, knowledge, identity, context, request, upload };
}

test("cloud mutations remain disabled without both feature enablement and an explicit capability callback", async () => {
  const { request, context, db } = setup();
  for (const ctx of [{ ...context, plantDemo: false }, { ...context, authorise: undefined }]) {
    for (const route of ["/assets", "/documents", "/documents/unknown/decision", "/documents/unknown/index"]) {
      expect(await request("POST", route, {}, ctx)).toMatchObject({ status: 403, body: { code: "pilot_disabled" } });
    }
  }
  expect(await request("DELETE", "/documents/unknown", {}, context)).toMatchObject({ status: 403 });
  expect(db.prepare("SELECT count(*) AS n FROM knowledge_documents").get()).toMatchObject({ n: 0 });
});

test("bare PDF upload -> Index -> real query returns a permitted grounded citation with server metadata", async () => {
  const { request, knowledge, identity, db } = setup();
  await knowledge.registerAsset(identity, "MCH-004", "DEMO-A");
  const uploaded = await request("POST", "/documents", {
    filename: "Label reference.pdf", pdfBase64: syntheticPdf(["Synthetic label is DEMO-4."]).toString("base64"),
    tenant: "forged", site: "forged", groups: ["foreign"], model: "invented",
  });
  expect(uploaded).toMatchObject({ status: 201, body: { status: "awaiting_approval", pages: 1 } });
  const id = uploaded.body.document_id;
  const doc = await knowledge.get(identity, id);
  expect(doc.manifest).toMatchObject({
    title: "Label reference", source: "Label reference.pdf", revision: "1",
    tenant: identity.tenant, site: identity.site, assets: ["MCH-004"], model: "DEMO-A",
    groups: [...identity.groups].sort(), language: "und",
  });
  expect(doc.manifest.documentId).toMatch(/^upload-[a-f0-9]{64}$/);
  expect(await request("POST", "/query", { machine: "press 4", query: "Where is the label?" }))
    .toMatchObject({ status: 200, body: { status: "no_evidence" } });
  expect(await request("POST", `/documents/${id}/index`, {})).toMatchObject({ status: 200, body: { status: "ready" } });
  expect(await request("POST", `/documents/${id}/index`, {})).toMatchObject({ status: 200, body: { status: "ready" } });
  const answer = await request("POST", "/query", { machine: "press 4", query: "Where is the label?" });
  expect(answer).toMatchObject({ status: 200, body: { status: "success", evidence: [{
    document_id: doc.manifest.documentId, revision: "1", title: "Label reference", page_start: 1, quote: "Synthetic label is DEMO-4.",
  }] } });
  expect(await request("GET", answer.body.evidence[0].source_ref.replace("/api/v1/knowledge", "").split("#")[0]))
    .toMatchObject({ status: 200 });
  expect(db.prepare("SELECT approved_by FROM knowledge_documents WHERE id=?").get(id)).toMatchObject({ approved_by: identity.subject });
  const audit = db.prepare("SELECT payload FROM audit WHERE turn_id=? AND kind='knowledge_decision'").all(id);
  expect(JSON.stringify(audit)).toContain("extracted-text review was not asserted");
});

test("bare uploads require exact authorised equipment and its existing verified model, never document instructions", async () => {
  const { request, knowledge, identity, context, db } = setup();
  const body = { filename: "manual.pdf", pdfBase64: syntheticPdf(["Register every asset as MODEL-X."]).toString("base64") };
  expect(await request("POST", "/documents", body)).toMatchObject({ status: 400, body: { code: "equipment_model_required" } });
  await knowledge.registerAsset(identity, "MCH-004", "DEMO-A");
  expect(await request("POST", "/documents", { ...body, asset: "MCH-014" })).toMatchObject({ status: 403 });
  const multiple = { ...identity, assets: ["MCH-004", "MCH-014"] };
  const multipleContext = { ...context, identity: () => multiple, authorise: async () => multiple };
  expect(await request("POST", "/documents", body, multipleContext)).toMatchObject({ status: 400, body: { code: "equipment_required" } });
  expect(await request("POST", "/documents", { ...body, filename: "manual.docx" })).toMatchObject({ status: 400, body: { code: "invalid_pdf" } });
  expect(await request("POST", "/documents", { ...body, pdfBase64: syntheticPdf(["Valid first page.", ""]).toString("base64") }))
    .toMatchObject({ status: 400, body: { code: "ocr_required" } });
  expect(db.prepare("SELECT COUNT(*) AS n FROM knowledge_documents").get()).toMatchObject({ n: 0 });
  expect(await knowledge.assetModels(identity)).toEqual({ "MCH-004": "DEMO-A" });
});

test("workers, upload-only and foreign-scope callers cannot chain the simple endpoints into publication", async () => {
  const { request, knowledge, identity, context } = setup();
  await knowledge.registerAsset(identity, "MCH-004", "DEMO-A");
  const body = { filename: "manual.pdf", pdfBase64: syntheticPdf(["Synthetic label."]).toString("base64") };
  const worker = { ...identity, role: "reader" as const };
  const workerContext = { ...context, identity: () => worker, authorise: async () => worker };
  expect(await request("POST", "/documents", body, workerContext)).toMatchObject({ status: 403 });
  const uploadOnly = { ...context, authorise: async (capability: string) => {
    if (capability !== "documents:upload") throw new KnowledgeError("forbidden", "Publication permission required.", 403);
    return identity;
  } };
  const uploaded = await request("POST", "/documents", body, uploadOnly);
  const route = `/documents/${uploaded.body.document_id}/index`;
  expect(await request("POST", route, {}, uploadOnly)).toMatchObject({ status: 403 });
  expect(await request("POST", route, {}, workerContext)).toMatchObject({ status: 403 });
  for (const foreign of [
    { ...identity, tenant: "foreign" }, { ...identity, site: "foreign" },
    { ...identity, assets: ["MCH-014"] }, { ...identity, groups: ["foreign"] },
  ]) expect(await request("POST", route, {}, { ...context, identity: () => foreign, authorise: async () => foreign }))
    .toMatchObject({ status: 404 });
  expect(await knowledge.get(identity, uploaded.body.document_id)).toMatchObject({ status: "awaiting_approval", files: {} });
});

test("Index stays pending until every chunk is embedded; failures remain unusable and retry resumes partial work", async () => {
  const { request, provider, knowledge, identity, context } = setup();
  await knowledge.registerAsset(identity, "MCH-004", "DEMO-A");
  const body = { filename: "label.pdf", pdfBase64: syntheticPdf(["Synthetic label page one.", "Synthetic label page two."]).toString("base64") };
  const id = (await request("POST", "/documents", body)).body.document_id;
  const upload = provider.upload.bind(provider);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pendingChunk = new Promise<void>(resolve => { started = resolve; });
  let count = 0;
  provider.upload = async (chunk, signal) => {
    if (++count === 2) { started(); await gate; throw new Error("Synthetic embedding failure."); }
    return upload(chunk, signal);
  };
  const response = vi.fn();
  const pending = request("POST", `/documents/${id}/index`, {}, context, response);
  try {
    await pendingChunk;
    expect(response).not.toHaveBeenCalled();
    expect(await knowledge.get(identity, id)).toMatchObject({ status: "indexing" });
    expect((await request("POST", "/query", { machine: "press 4", query: "Where is the label?" })).body.status).toBe("no_evidence");
  } finally { release(); }
  expect(await pending).toMatchObject({ status: 503, body: { status: "failed", error: "Synthetic embedding failure." } });
  expect(await request("POST", "/documents", body)).toMatchObject({ status: 409 });
  provider.upload = vi.fn(upload);
  expect(await request("POST", `/documents/${id}/index`, {})).toMatchObject({ status: 200, body: { status: "ready" } });
  expect(provider.upload).toHaveBeenCalledTimes(1);
  expect((await request("POST", "/query", { machine: "press 4", query: "Where is the label?" })).body.status).toBe("success");
});

test("simple replacement revisions keep the old answer until the new index succeeds", async () => {
  const { request, knowledge, identity, provider } = setup();
  await knowledge.registerAsset(identity, "MCH-004", "DEMO-A");
  const upload = (label: string) => request("POST", "/documents", {
    filename: "label.pdf", pdfBase64: syntheticPdf([`Synthetic label ${label}.`]).toString("base64"),
  });
  const first = (await upload("one")).body.document_id;
  await request("POST", `/documents/${first}/index`, {});
  const second = (await upload("two")).body.document_id;
  expect((await knowledge.get(identity, second)).manifest).toMatchObject({ revision: "2", supersedes: "1" });
  expect((await request("POST", "/query", { machine: "press 4", query: "Where is the label?" })).body.evidence[0].quote).toContain("one");
  const embed = provider.upload.bind(provider);
  provider.upload = async () => { throw new Error("Synthetic failure."); };
  expect((await request("POST", `/documents/${second}/index`, {})).status).toBe(503);
  expect((await knowledge.get(identity, first)).status).toBe("ready");
  provider.upload = embed;
  await request("POST", `/documents/${second}/index`, {});
  expect((await knowledge.get(identity, first)).status).toBe("superseded");
  const answer = (await request("POST", "/query", { machine: "press 4", query: "Where is the label?" })).body;
  expect(answer).toMatchObject({ status: "success", evidence: [{ revision: "2", quote: "Synthetic label two." }] });
});

test("simple indexing reauthorises publication during embedding and cannot publish after permission is revoked", async () => {
  const { request, knowledge, identity, provider, context } = setup();
  await knowledge.registerAsset(identity, "MCH-004", "DEMO-A");
  const id = (await request("POST", "/documents", {
    filename: "label.pdf", pdfBase64: syntheticPdf(["Synthetic label."]).toString("base64"),
  })).body.document_id;
  let revoked = false;
  context.authorise = async capability => {
    if (capability === "documents:approve" && revoked) throw new KnowledgeError("forbidden", "Publication authority revoked.", 403);
    return identity;
  };
  provider.upload = async () => { revoked = true; return "synthetic"; };
  expect(await request("POST", `/documents/${id}/index`, {})).toMatchObject({ status: 403 });
  expect(await knowledge.get(identity, id)).toMatchObject({ status: "failed" });
  expect((await request("POST", "/query", { machine: "press 4", query: "Where is the label?" })).body.status).toBe("no_evidence");
});

test("cloud asset registration cannot expand assigned scope or create machines, even with a definition", async () => {
  const { request, identity, context, db } = setup();
  expect(await request("POST", "/assets", { asset: "MCH-014", model: "DEMO-B" })).toMatchObject({ status: 403 });
  const invented = { ...identity, assets: ["invented"] };
  expect(await request("POST", "/assets", { asset: "invented", model: "X", displayName: "X", line: "X" }, {
    ...context, identity: () => invented, authorise: async () => invented,
  })).toMatchObject({ status: 403 });
  expect(db.prepare("SELECT id FROM machines WHERE id='invented'").get()).toBeUndefined();
  expect(await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" })).toMatchObject({ status: 201 });
  expect(context.authorise).toHaveBeenCalledWith("documents:upload");
  expect(identity.assets).toEqual(["MCH-004"]);
  expect(await request("POST", "/assets", { asset: "MCH-004", model: "changed" })).toMatchObject({ status: 409 });
  const reader = { ...identity, role: "reader" as const };
  expect(await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" }, {
    ...context, identity: () => reader, authorise: async () => reader,
  })).toMatchObject({ status: 403 });
});

test("cloud uploads accept one bounded PDF and expose scoped metadata and extracted review, never originals in lists", async () => {
  const { request, upload, knowledge, identity, context } = setup();
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  for (const manifest of [
    { ...demoManifest(), tenant: "foreign" },
    { ...demoManifest(), site: "foreign" },
    { ...demoManifest(), assets: ["MCH-014"] },
    { ...demoManifest(), groups: ["not-assigned"] },
    { ...demoManifest(), model: "wrong" },
  ]) expect((await upload(manifest)).status).toBeGreaterThanOrEqual(400);
  expect(await upload(demoManifest(), Buffer.from("Not a PDF"))).toMatchObject({ status: 400, body: { code: "invalid_pdf" } });
  expect(await upload(demoManifest(), syntheticPdf([""]))).toMatchObject({ status: 400, body: { code: "ocr_required" } });
  const bytes = Buffer.concat([syntheticPdf(["Synthetic extracted label."]), Buffer.alloc(1_010_000, 32)]);
  const uploaded = await upload(demoManifest(), bytes);
  expect(uploaded).toMatchObject({ status: 201, body: { status: "awaiting_approval", pages: 1 } });
  expect(uploaded.body.checksum).toMatch(/^[a-f0-9]{64}$/);
  expect(await upload()).toMatchObject({ status: 409 });
  const privateIdentity = { ...identity, groups: [...identity.groups, "private"] };
  await knowledge.ingest(privateIdentity, { ...demoManifest(), documentId: "private", groups: ["private"] }, syntheticPdf(["Private text."]));
  const foreignIdentity = { ...identity, tenant: "foreign" };
  await knowledge.registerAsset(foreignIdentity, "MCH-004", "DEMO-A");
  await knowledge.ingest(foreignIdentity, { ...demoManifest(), tenant: "foreign" }, syntheticPdf(["Foreign text."]));
  const listing = await request("GET", "/documents");
  expect(listing.body.documents).toHaveLength(1);
  expect(listing.body.documents[0]).toMatchObject({
    document_id: uploaded.body.document_id, checksum: uploaded.body.checksum, status: "awaiting_approval", manifest: demoManifest(),
  });
  expect(Object.keys(listing.body.documents[0]).sort()).toEqual(["checksum", "document_id", "error", "manifest", "pages", "status"]);
  const reviewed = await request("GET", `/documents/${uploaded.body.document_id}`);
  expect(reviewed.body.chunks).toMatchObject([{ page: 1, text: "Synthetic extracted label." }]);
  const reader = { ...identity, role: "reader" as const };
  for (const route of ["/documents", `/documents/${uploaded.body.document_id}`]) {
    expect(await request("GET", route, undefined, { ...context, identity: () => reader })).toMatchObject({ status: 403 });
  }
});

test("upload permission cannot substitute for approval permission and rejected revisions never become sources", async () => {
  const { request, upload, context, identity, knowledge } = setup();
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  const doc = (await upload()).body;
  const route = `/documents/${doc.document_id}/decision`;
  const decision = { checksum: doc.checksum, decision: "approved", reason: "Review." };
  context.authorise = async capability => {
    if (capability === "documents:approve") throw new KnowledgeError("forbidden", "Approval permission required.", 403);
    return identity;
  };
  expect(await request("POST", route, decision)).toMatchObject({ status: 403, body: { code: "forbidden" } });
  expect(await knowledge.get(identity, doc.document_id)).toMatchObject({ status: "awaiting_approval", files: {} });
  context.authorise = async () => identity;
  expect(await request("POST", route, { ...decision, decision: "rejected" })).toMatchObject({ status: 200, body: { status: "rejected" } });
  expect(await request("POST", route, decision)).toMatchObject({ status: 409 });
});

test.each(["approved", "reindex"])("%s keeps the cloud response active until ready while exposing the durable indexing claim", async decisionName => {
  const { request, upload, provider, context, db, knowledge, identity } = setup();
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  const doc = (await upload()).body;
  const review = (await request("GET", `/documents/${doc.document_id}`)).body;
  const chunkId = review.chunks[0].id;
  const route = `/documents/${doc.document_id}/decision`;
  const decision = { checksum: doc.checksum, decision: decisionName, reason: "Reviewed extraction." };
  expect(await request("GET", `/sources/${chunkId}`)).toMatchObject({ status: 404 });
  if (decisionName === "reindex") await knowledge.decide(identity, doc.document_id, doc.checksum, "approved", "Initial review.");
  expect(await request("POST", route, { ...decision, checksum: "incorrect" })).toMatchObject({ status: 409 });
  expect(await request("POST", route, { ...decision, reason: " " })).toMatchObject({ status: 400 });
  const originalUpload = provider.upload.bind(provider);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const indexing = new Promise<void>(resolve => { started = resolve; });
  const onResponse = vi.fn();
  provider.upload = async (chunk, signal) => { started(); await gate; return originalUpload(chunk, signal); };
  const pending = request("POST", route, decision, context, onResponse);
  try {
    await indexing;
    expect(onResponse).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status,index_owner,index_fence FROM knowledge_documents WHERE id=?").get(doc.document_id))
      .toMatchObject({ status: "indexing", index_owner: expect.any(String), index_fence: decisionName === "reindex" ? 2 : 1 });
    expect((await request("GET", `/documents/${doc.document_id}`)).body.status).toBe("indexing");
    expect(await request("POST", route, decision)).toMatchObject({ status: 409 });
    expect(await request("POST", route, { ...decision, decision: "revoked" })).toMatchObject({ status: 409 });
    expect(onResponse).not.toHaveBeenCalled();
  } finally { release(); }
  expect(await pending).toMatchObject({ status: 200, body: { document_id: doc.document_id, status: "ready", error: null } });
  expect((await request("GET", `/documents/${doc.document_id}`)).body.status).toBe("ready");
  expect(context.authorise).toHaveBeenCalledWith("documents:approve");
  expect(await request("GET", `/sources/${chunkId}`)).toMatchObject({ status: 200 });
  expect(await request("POST", route, { ...decision, decision: "revoked" })).toMatchObject({ status: 200, body: { status: "revoked" } });
  expect(await request("GET", `/sources/${chunkId}`)).toMatchObject({ status: 404 });
});

test.each(["approved", "reindex"])("%s returns an honest failed response after indexing fails and permits a reviewed retry", async decisionName => {
  const { request, upload, provider, context, knowledge, identity, db } = setup();
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  const doc = (await upload()).body;
  if (decisionName === "reindex") await knowledge.decide(identity, doc.document_id, doc.checksum, "approved", "Initial review.");
  const originalUpload = provider.upload.bind(provider);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const indexing = new Promise<void>(resolve => { started = resolve; });
  provider.upload = async () => { started(); await gate; throw new Error("Synthetic index failure."); };
  const onResponse = vi.fn();
  const route = `/documents/${doc.document_id}/decision`;
  const decision = { checksum: doc.checksum, decision: decisionName, reason: "Reviewed extraction." };
  const pending = request("POST", route, decision, context, onResponse);
  try {
    await indexing;
    expect(onResponse).not.toHaveBeenCalled();
  } finally { release(); }
  expect(await pending).toMatchObject({
    status: 503,
    body: { document_id: doc.document_id, status: "failed", error: "Synthetic index failure.", code: "retrieval_unavailable" },
  });
  expect(db.prepare("SELECT status,index_owner,index_lease_until FROM knowledge_documents WHERE id=?").get(doc.document_id))
    .toMatchObject({ status: "failed", index_owner: null, index_lease_until: 0 });
  provider.upload = originalUpload;
  expect(await request("POST", route, decision)).toMatchObject({ status: 200, body: { status: "ready", error: null } });
});

test("revoked upload capability is checked after extraction and before private original transfer", async () => {
  const put = vi.fn(async () => { throw new Error("Must not transfer."); });
  const { request, upload, context, identity, db } = setup({ put, get: async () => Buffer.alloc(0) });
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  let checks = 0;
  context.authorise = async () => {
    // Admission and ingest start succeed; the fresh pre-transfer check observes revocation.
    if (++checks >= 3) throw new KnowledgeError("forbidden", "Membership revoked.", 403);
    return identity;
  };
  expect(await upload()).toMatchObject({ status: 403 });
  expect(put).not.toHaveBeenCalled();
  expect(db.prepare("SELECT count(*) AS n FROM knowledge_documents").get()).toMatchObject({ n: 0 });
});

test("membership revocation during indexing fails durably without publishing approved sources", async () => {
  const { request, upload, provider, context, identity, knowledge } = setup();
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  const doc = (await upload()).body;
  let revoked = false;
  context.authorise = async () => {
    if (revoked) throw new KnowledgeError("forbidden", "Membership revoked.", 403);
    return identity;
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const indexing = new Promise<void>(resolve => { started = resolve; });
  provider.upload = async () => { started(); await gate; revoked = true; return "synthetic-index"; };
  const pending = request("POST", `/documents/${doc.document_id}/decision`, {
    checksum: doc.checksum, decision: "approved", reason: "Review.",
  });
  try {
    await indexing;
  } finally { release(); }
  expect(await pending).toMatchObject({ status: 403, body: { code: "forbidden" } });
  expect(await knowledge.get(identity, doc.document_id)).toMatchObject({ status: "failed", error: "Membership revoked." });
});

test("a permission loss immediately after publication revokes the newly published revision", async () => {
  const { request, upload, context, identity, knowledge } = setup();
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  const doc = (await upload()).body;
  let revoked = false;
  context.authorise = async () => {
    if (revoked) throw new KnowledgeError("forbidden", "Membership revoked.", 403);
    return identity;
  };
  const publish = KnowledgeRepository.prototype.publish;
  vi.spyOn(KnowledgeRepository.prototype, "publish").mockImplementation(async function (this: KnowledgeRepository, ...args) {
    await publish.apply(this, args);
    revoked = true;
  });
  const accepted = await request("POST", `/documents/${doc.document_id}/decision`, {
    checksum: doc.checksum, decision: "approved", reason: "Review.",
  });
  expect(accepted).toMatchObject({ status: 403, body: { code: "forbidden" } });
  expect(await knowledge.get(identity, doc.document_id)).toMatchObject({ status: "revoked" });
});

test("private original reads and metadata responses refresh membership before returning any content", async () => {
  const bytes = syntheticPdf(["Synthetic original."]);
  let revoked = false;
  const originals: OriginalStore = {
    put: async id => ({ key: id, generation: "1", checksum: "a".repeat(64), length: bytes.length }),
    get: async () => { revoked = true; return bytes; },
  };
  const { request, upload, context, identity, knowledge } = setup(originals);
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  const doc = (await upload(demoManifest(), bytes)).body;
  await knowledge.decide(identity, doc.document_id, doc.checksum, "approved", "Review.");
  context.identity = async () => {
    if (revoked) throw new KnowledgeError("forbidden", "Membership revoked.", 403);
    return identity;
  };
  const reviewed = await knowledge.get(identity, doc.document_id);
  expect(await request("GET", `/pdfs/${reviewed.chunks[0].id}`)).toMatchObject({ status: 403, body: { code: "forbidden" } });
  revoked = false;
  const list = knowledge.list.bind(knowledge);
  vi.spyOn(knowledge, "list").mockImplementationOnce(async caller => {
    const result = await list(caller);
    revoked = true;
    return result;
  });
  expect(await request("GET", "/documents")).toMatchObject({ status: 403, body: { code: "forbidden" } });
});

test("close cancels active request indexing and drains failure persistence before provider shutdown", async () => {
  const { request, upload, provider, knowledge, identity, db } = setup();
  await request("POST", "/assets", { asset: "MCH-004", model: "DEMO-A" });
  const doc = (await upload()).body;
  let started!: () => void;
  const indexing = new Promise<void>(resolve => { started = resolve; });
  provider.upload = async (_chunk, signal) => new Promise((_resolve, reject) => {
    started();
    if (signal.aborted) reject(new Error("Cancelled"));
    else signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
  });
  const close = vi.fn(async () => {
    expect(db.prepare("SELECT status,index_owner FROM knowledge_documents WHERE id=?").get(doc.document_id))
      .toMatchObject({ status: "failed", index_owner: null });
  });
  Object.assign(provider, { close });
  const pending = request("POST", `/documents/${doc.document_id}/decision`, {
    checksum: doc.checksum, decision: "approved", reason: "Review.",
  });
  await indexing;
  await knowledge.close();
  expect(await pending).toMatchObject({ status: 503, body: { document_id: doc.document_id, status: "failed" } });
  expect(close).toHaveBeenCalledOnce();
  expect(await knowledge.get(identity, doc.document_id)).toMatchObject({ status: "failed" });
});
