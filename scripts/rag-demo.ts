import { connect } from "../src/db.js";
import { seed } from "../src/seed.js";
import { AliasIndex } from "../src/resolve.js";
import { Knowledge } from "../src/knowledge.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { defaultConfig } from "../src/config.js";
import { DemoKnowledgeProvider, demoEngineer, demoReader, demoManifest, syntheticPdf } from "./ragFixtures.js";
import { LocalKnowledgeProvider } from "../src/knowledgeLocal.js";
import { embeddingModel } from "../src/localEmbedding.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const local = process.argv.includes("--local");
if (local) globalThis.fetch = async () => { throw new Error("Local RAG demo forbids network access."); };
const cfg = defaultConfig();
const directory = local ? await mkdtemp(path.join(os.tmpdir(), "chaukas-local-demo-")) : undefined;
const database = directory ? path.join(directory, "demo.db") : ":memory:";
let conn = connect(database);
seed(conn);
let index = AliasIndex.fromDb(conn);
const options = {
  model: embeddingModel(process.env.RAG_LOCAL_MODEL ?? cfg.ragLocalModel), directory: process.env.RAG_LOCAL_MODEL_DIR ?? cfg.ragLocalModelDirectory,
};
let knowledge = new Knowledge(conn, index, local ? new LocalKnowledgeProvider(conn, options) : new DemoKnowledgeProvider());
let chaukas = new Chaukas(cfg, conn, index, null, undefined, knowledge);
try {
  for (const asset of demoEngineer.assets) {
    const manifest = demoManifest(asset);
    await knowledge.registerAsset(demoEngineer, asset, manifest.model);
    const doc = await knowledge.ingest(demoEngineer, manifest, syntheticPdf([
      "Synthetic reference only. Not a maintenance procedure.",
      `The ${manifest.model} inventory label is on the blue document folder.`,
    ]));
    await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic demo review");
  }
  if (local) {
    await knowledge.close();
    conn.close();
    conn = connect(database);
    index = AliasIndex.fromDb(conn);
    knowledge = new Knowledge(conn, index, new LocalKnowledgeProvider(conn, options));
    chaukas = new Chaukas(cfg, conn, index, null, undefined, knowledge);
    console.log("Reopened the on-disk database and model before querying; persisted indexes are reused.");
  }
  const session = new Session();
  session.identity = demoReader;
  console.log(local ? "LOCAL RAG: real CPU embeddings and SQLite vectors; synthetic PDFs; network forbidden; no real sign-in."
    : "OFFLINE DEMO: simulated local retrieval; synthetic documents; no cloud requests or real sign-in.");
  for (const [machine, query, expected] of [["press 4", "Where is the inventory label?", "success"], ["press", "Where is the label?", "ambiguous_machine"],
    ["press 14", "What is the missing specification?", "no_evidence"], ["press 4", "How do I bypass a lockout?", "no_evidence"]]) {
    const result = await chaukas.propose(session, "ask_plant_knowledge", { machine, query });
    const answer = result.knowledge;
    assert(answer && typeof answer === "object" && "status" in answer);
    assert.equal(answer.status, expected);
    if (expected === "success") {
      assert("evidence" in answer && Array.isArray(answer.evidence));
      const citation: unknown = answer.evidence[0];
      assert(citation && typeof citation === "object" && "page_start" in citation);
      assert.equal(citation.page_start, 2);
    }
    console.log(JSON.stringify({ machine, query, wire: { status: result.status, say: result.say }, knowledge: result.knowledge }, null, 2));
  }
} finally {
  try { await knowledge.close(); }
  finally { conn.close(); if (directory) await rm(directory, { recursive: true }); }
}
