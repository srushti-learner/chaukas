import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { connect, type Db } from "../src/db.js";
import { freshDb } from "./helpers.js";
import { Knowledge } from "../src/knowledge.js";
import { AliasIndex } from "../src/resolve.js";
import { LocalKnowledgeProvider, splitExcerpts } from "../src/knowledgeLocal.js";
import { LocalEmbedder, type Embedder } from "../src/localEmbedding.js";
import { demoEngineer, demoReader, demoManifest, syntheticPdf } from "../scripts/ragFixtures.js";
import { configFromEnv } from "../src/config.js";

const databases: Db[] = [];
afterEach(() => { for (const conn of databases.splice(0)) conn.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const signal = () => AbortSignal.timeout(10000);
function embedder(fingerprint = "fixture-v1"): Embedder {
  return {
    fingerprint, dimensions: 3,
    embed: vi.fn(async (texts: string[], _kind, abort) => {
      abort.throwIfAborted();
      return texts.map((text) => /label|blue folder/i.test(text) ? [1, 0, 0] : /reference/i.test(text) ? [0, 1, 0] : [0, 0, 1]);
    }),
  };
}
const options = { model: "bge-m3" as const };

test("manifest-free upload and Index feed the real local vector retrieval path with exact page citations", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network forbidden"));
  const conn = freshDb(); databases.push(conn);
  const knowledge = new Knowledge(conn, AliasIndex.fromDb(conn), new LocalKnowledgeProvider(conn, options, embedder()));
  try {
    await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
    const doc = await knowledge.ingestFile(demoEngineer, "Inventory label.pdf", "MCH-004",
      syntheticPdf(["Synthetic reference.", "The inventory label is on the blue folder."]));
    expect(await knowledge.ask(demoReader, "press 4", "Where is the label?")).toMatchObject({ status: "no_evidence" });
    await knowledge.indexDocument(demoEngineer, doc.id);
    const result = await knowledge.ask(demoReader, "press 4", "Where is the label?");
    expect(result).toMatchObject({ status: "success", evidence: [{
      document_id: doc.manifest.documentId, title: "Inventory label", revision: "1", page_start: 2,
      quote: "The inventory label is on the blue folder.",
    }] });
    expect(Number(conn.prepare("SELECT count(*) AS n FROM knowledge_local_vectors").get()?.n)).toBeGreaterThan(0);
    expect(network).not.toHaveBeenCalled();
  } finally { await knowledge.close(); }
});

test("obsolete cloud RAG selection fails explicitly rather than silently falling back", () => {
  vi.stubEnv("RAG_ENABLED", "true");
  vi.stubEnv("RAG_PROVIDER", "google");
  expect(() => configFromEnv()).toThrow("Google/cloud RAG has been removed");
  vi.stubEnv("RAG_PROVIDER", "local");
  expect(configFromEnv().ragLocalModel).toBe("bge-m3");
});

test("local approval/query uses only scoped persisted vectors, supports abstention and revocation without network", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network forbidden"));
  const conn = freshDb(); databases.push(conn);
  const provider = new LocalKnowledgeProvider(conn, options, embedder());
  const knowledge = new Knowledge(conn, AliasIndex.fromDb(conn), provider);
  for (const asset of demoEngineer.assets) {
    const manifest = demoManifest(asset);
    await knowledge.registerAsset(demoEngineer, asset, manifest.model);
    const doc = await knowledge.ingest(demoEngineer, manifest, syntheticPdf(["Synthetic reference.", "The inventory label is on the blue folder."]));
    await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Reviewed");
  }
  expect((await knowledge.ask(demoReader, "press 4", "Where is the label?")).status).toBe("success");
  expect((await knowledge.ask({ ...demoReader, tenant: "other" }, "press 4", "Where is the label?")).status).toBe("no_evidence");
  expect((await knowledge.ask(demoReader, "press 4", "Unrelated question?")).status).toBe("no_evidence");
  const result = await knowledge.ask(demoReader, "press 4", "Where is the label?");
  if (result.status !== "success") throw new Error("Expected cited answer");
  expect(result.evidence[0]).toMatchObject({ document_id: "manual-MCH-004", page_start: 2 });
  const doc = conn.prepare("SELECT id,checksum FROM knowledge_documents WHERE document_id='manual-MCH-004'").get()!;
  await knowledge.decide(demoEngineer, String(doc.id), String(doc.checksum), "revoked", "No longer approved");
  expect((await knowledge.ask(demoReader, "press 4", "Where is the label?")).status).toBe("no_evidence");
  expect(network).not.toHaveBeenCalled();
});

test("local vectors survive reopening SQLite; mixed models/providers and corrupt vectors fail closed", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "chaukas-vector-test-"));
  let conn = connect(path.join(directory, "index.db"));
  try {
    const model = embedder();
    let provider = new LocalKnowledgeProvider(conn, options, model);
    const file = await provider.upload({ id: "chunk-a", page: 1, text: "The label is on the blue folder." }, signal());
    await provider.upload({ id: "private", page: 1, text: "The private label is hidden." }, signal());
    conn.close();
    conn = connect(path.join(directory, "index.db"));
    provider = new LocalKnowledgeProvider(conn, options, model);
    expect(await provider.retrieve("Where is the label?", { "chunk-a": file }, signal())).toMatchObject([{ chunkId: "chunk-a" }]);
    expect((await provider.retrieve("Where is the label?", { "chunk-a": file }, signal())).some((e) => e.chunkId === "private")).toBe(false);
    await expect(new LocalKnowledgeProvider(conn, options, embedder("changed-model"))
      .retrieve("label", { "chunk-a": file }, signal())).rejects.toMatchObject({ code: "index_mismatch" });
    await expect(provider.retrieve("label", { "chunk-a": "1234" }, signal())).rejects.toMatchObject({ code: "index_mismatch" });
    await expect(provider.upload({ id: "chunk-a", page: 1, text: "Altered immutable text." }, signal())).rejects.toMatchObject({ code: "index_mismatch" });
    conn.prepare("UPDATE knowledge_local_vectors SET vector=? WHERE chunk_id='chunk-a'").run(Buffer.alloc(4));
    await expect(provider.retrieve("label", { "chunk-a": file }, signal())).rejects.toMatchObject({ code: "index_mismatch" });
    await provider.upload({ id: "chunk-a", page: 1, text: "The label is on the blue folder." }, signal(), true);
    expect((await provider.retrieve("label", { "chunk-a": file }, signal()))[0].chunkId).toBe("chunk-a");
  } finally { conn.close(); await rm(directory, { recursive: true }); }
});

test("model changes require engineer-reviewed re-indexing without inventing a document revision", async () => {
  const conn = freshDb(); databases.push(conn);
  const index = AliasIndex.fromDb(conn);
  const original = new Knowledge(conn, index, new LocalKnowledgeProvider(conn, options, embedder()));
  await original.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  const doc = await original.ingest(demoEngineer, demoManifest(), syntheticPdf(["The label is on the blue folder."]));
  await original.decide(demoEngineer, doc.id, doc.checksum, "approved", "Reviewed");
  const changed = new Knowledge(conn, index, new LocalKnowledgeProvider(conn, options, embedder("fixture-v2")));
  expect(await changed.ask(demoReader, "press 4", "label?")).toMatchObject({ status: "error", code: "index_mismatch" });
  await expect(changed.decide(demoReader, doc.id, doc.checksum, "reindex", "New encoder")).rejects.toMatchObject({ code: "forbidden" });
  await expect(changed.decide(demoEngineer, doc.id, "wrong", "reindex", "New encoder")).rejects.toMatchObject({ code: "conflict" });
  const ready = await changed.decide(demoEngineer, doc.id, doc.checksum, "reindex", "Reviewed for the new encoder");
  expect(ready).toMatchObject({ status: "ready", checksum: doc.checksum, manifest: { revision: "2" } });
  expect((await changed.ask(demoReader, "press 4", "label?")).status).toBe("success");
  await changed.decide(demoEngineer, doc.id, doc.checksum, "revoked", "Withdrawn");
  await expect(changed.decide(demoEngineer, doc.id, doc.checksum, "reindex", "Try to reactivate")).rejects.toMatchObject({ code: "conflict" });
});

test("local extraction selects exact bounded excerpts and escalates ambiguous distinct sources", async () => {
  const conn = freshDb(); databases.push(conn);
  const provider = new LocalKnowledgeProvider(conn, options, embedder());
  const source = "A".repeat(900) + ". The label is in the blue folder.";
  const quotes = splitExcerpts(source);
  expect(quotes.every((q) => q.length <= 500 && source.includes(q))).toBe(true);
  const selected = await provider.select("label", [
    { chunkId: "a", quote: "The label is in the blue folder.", score: .91 },
    { chunkId: "b", quote: "The label is in the red folder.", score: .90 },
  ], signal());
  expect(selected.status).toBe("conflicting_source");
  const multiple = await provider.select("label", [
    { chunkId: "a", quote: "The label is in the blue folder.", score: .91 },
    { chunkId: "duplicate", quote: "The label is in the blue folder.", score: .90 },
    { chunkId: "b", quote: "The directory is in the cabinet.", score: .89 },
    { chunkId: "c", quote: "The folder is marked Inventory.", score: .88 },
    { chunkId: "d", quote: "A further reference.", score: .87 },
    { chunkId: "weak", quote: "Low relevance.", score: .2 },
  ], signal(), true);
  expect(multiple).toMatchObject({ status: "success",
    evidence: [{ chunkId: "a" }, { chunkId: "b" }, { chunkId: "c" }] });
  expect(multiple.evidence).toHaveLength(3);
  expect((await provider.select("label", [{ chunkId: "a", quote: "Low relevance.", score: .2 }], signal())).status).toBe("no_evidence");
  await expect(provider.select("label", [{ chunkId: "a", quote: "Invalid score.", score: NaN }], signal())).rejects.toMatchObject({ code: "invalid_embedding" });
});

test("missing model cache and cancelled inference fail explicitly without downloading weights", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network forbidden"));
  await expect(LocalEmbedder.load("bge-m3", ".cache/nonexistent-model-test")).rejects.toMatchObject({ code: "local_model_unavailable" });
  const conn = freshDb(); databases.push(conn);
  const provider = new LocalKnowledgeProvider(conn, options, embedder());
  const abort = new AbortController(); abort.abort();
  await expect(provider.upload({ id: "a", page: 1, text: "label" }, abort.signal)).rejects.toThrow();
  expect(conn.prepare("SELECT count(*) AS n FROM knowledge_local_vectors").get()?.n).toBe(0);
  expect(network).not.toHaveBeenCalled();
});
