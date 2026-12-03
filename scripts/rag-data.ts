import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { connect } from "../src/db.js";
import { seed } from "../src/seed.js";
import { AliasIndex } from "../src/resolve.js";
import { Knowledge, KnowledgeError, parseManifest, extractPdf } from "../src/knowledge.js";
import { LocalKnowledgeProvider } from "../src/knowledgeLocal.js";
import { syntheticPdf, demoEngineer, demoReader } from "./ragFixtures.js";

const datasetName = process.argv[3] ?? "plant-knowledge";
assert(/^[a-z0-9-]+$/.test(datasetName), "Choose a dataset folder name under demo-data.");
const directory = path.resolve("demo-data", datasetName);
const mode = process.argv[2];
assert(mode === "build" || mode === "demo", "Use npm run rag-data-build or npm run rag-data-demo.");
const dataset: unknown = JSON.parse(await readFile(path.join(directory, "dataset.json"), "utf8"));
assert(dataset && typeof dataset === "object" && "synthetic" in dataset && dataset.synthetic === true
  && "documents" in dataset && Array.isArray(dataset.documents) && "questions" in dataset && Array.isArray(dataset.questions));
const documents = [];
for (const entry of dataset.documents) {
  assert(entry && typeof entry === "object" && typeof entry.name === "string" && /^[a-z0-9-]+$/.test(entry.name));
  const name: string = entry.name;
  const error: unknown = entry.expectedIngestError;
  assert(error === undefined || typeof error === "string");
  const manifest = parseManifest(JSON.parse(await readFile(path.join(directory, name + ".manifest.json"), "utf8")));
  const pages = (await readFile(path.join(directory, name + ".txt"), "utf8")).trim().split(/\n\s*\n/);
  assert(pages.every((p) => p.split("\n").length <= 45 && p.split("\n").every((line) => /^[\x20-\x7e]{1,78}$/.test(line))),
    "Demo PDF pages must contain at most 45 short ASCII lines.");
  const bytes = mode === "build" ? syntheticPdf(pages) : await readFile(path.join(directory, name + ".pdf"));
  const extracted = await extractPdf(bytes);
  assert.deepEqual(extracted.map((p) => p.text), pages, `PDF page text differs from ${name}.txt`);
  if (mode === "build") {
    await writeFile(path.join(directory, name + ".pdf"), bytes);
    console.log(`Created ${name}.pdf (${pages.length} pages).`);
  }
  documents.push({ name, manifest, bytes, error });
}
if (mode === "demo") {
  globalThis.fetch = async () => { throw new Error("Synthetic local RAG demo forbids network access."); };
  const conn = connect(":memory:");
  seed(conn);
  const knowledge = new Knowledge(conn, AliasIndex.fromDb(conn), new LocalKnowledgeProvider(conn, { model: "bge-m3" }));
  try {
    const [header, ...rows] = (await readFile(path.join(directory, "assets.csv"), "utf8")).trim().split("\n");
    assert.equal(header, "tenant_id,site_id,asset_id,display_name,manufacturer,model,line");
    for (const line of rows) {
      const [tenant, site, asset, , , model] = line.split(",");
      assert.equal(tenant, demoEngineer.tenant);
      assert.equal(site, demoEngineer.site);
      await knowledge.registerAsset(demoEngineer, asset, model);
    }
    for (const document of documents) {
      if (document.error) {
        await assert.rejects(knowledge.ingest(demoEngineer, document.manifest, document.bytes),
          (e: unknown) => e instanceof KnowledgeError && e.code === document.error);
        console.log(`Rejected ${document.name}: expected asset/model mismatch.`);
      } else {
        const stored = await knowledge.ingest(demoEngineer, document.manifest, document.bytes);
        await knowledge.decide(demoEngineer, stored.id, stored.checksum, "approved", "Reviewed synthetic reference.");
        if (document.manifest.expiresAt !== undefined && document.manifest.expiresAt <= Date.now()) {
          for (const chunk of stored.chunks) {
            await assert.rejects(knowledge.source(demoReader, chunk.id),
              (e: unknown) => e instanceof KnowledgeError && e.code === "not_found");
          }
          console.log(`Excluded ${document.name}: expired sources cannot be cited.`);
        }
      }
    }
    for (const question of dataset.questions) {
      assert(question && typeof question === "object" && typeof question.machine === "string" && typeof question.query === "string"
        && typeof question.expectedStatus === "string");
      const result = await knowledge.ask(demoReader, question.machine, question.query);
      assert.equal(result.status, question.expectedStatus, question.query);
      if (result.status === "success") {
        assert.equal(result.evidence[0].page_start, question.expectedPage);
        assert(result.answer.includes(question.expectedQuote));
        if (question.expectedDocument) assert.equal(result.evidence[0].document_id, question.expectedDocument);
        if (question.expectedRevision) assert.equal(result.evidence[0].revision, question.expectedRevision);
      }
      if (question.expectedReason) {
        assert(result.status === "no_evidence");
        assert.equal(result.reason, question.expectedReason);
      }
      console.log(`${question.machine}: ${question.query}\n  ${result.status}: ${result.say}`);
    }
    console.log("All dataset checks passed with real BGE-M3; no cloud calls, real sign-in or persistent database changes.");
  } finally {
    try { await knowledge.close(); } finally { conn.close(); }
  }
}
