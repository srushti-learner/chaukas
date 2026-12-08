import { existsSync } from "node:fs";
import path from "node:path";
import { configFromEnv, defaultConfig } from "../src/config.js";
import { connect } from "../src/db.js";
import { createLocalDemoAccounts } from "../src/localAccounts.js";
import { createApp } from "../src/server.js";
import { AUDIT_TRAIL_DIR, AuditTrail } from "./auditTrail.js";
import { demoEngineer, demoHistoryReader, demoObservationDocument, demoTroubleshootingDocument } from "./ragFixtures.js";

for (const file of ["secrets.env", ".env"]) if (existsSync(file)) process.loadEnvFile(file);
const port = Number(process.env.DEMO_PORT ?? 8111);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || port >= 8097 && port <= 8100)
  throw new Error("Choose an unused DEMO_PORT above 1023, excluding preserved ports 8097-8100.");
const inherited = configFromEnv();
const cfg = defaultConfig({
  dbPath: ":memory:", environment: "development", deploymentMode: "local",
  cmmsProvider: "local", maintainxWritesEnabled: false, webAnswersEnabled: false,
  ragEnabled: true, ragTransferApproved: true,
  // Indexed English guidance needs a literal English search translation for romanised Hinglish fault descriptions.
  ragQueryAssistance: process.argv.includes("--index-documents"),
  plantTenant: demoEngineer.tenant, plantSite: demoEngineer.site,
  voicePlanDiagnosticsEnabled: true, secondListenHintDiagnosticsEnabled: true,
  secondListenEnabled: !process.argv.includes("--without-second-listen"),
  useVertex: inherited.useVertex, vertexProject: inherited.vertexProject, vertexLocation: inherited.vertexLocation,
  liveModel: inherited.liveModel, secondListenModel: inherited.secondListenModel,
  generalAnswerModel: inherited.generalAnswerModel, replyTranslationModel: inherited.replyTranslationModel,
  ragLocalModel: inherited.ragLocalModel, ragLocalModelDirectory: inherited.ragLocalModelDirectory,
  voice: inherited.voice, voiceStyle: inherited.voiceStyle,
});
const conn = connect(":memory:");
// Sign in as worker/engineer/admin@plant.example like production; no browser-only sample playback.
const localAccounts = await createLocalDemoAccounts(cfg, conn);
const app = createApp({ cfg, conn, localDemo: true, localDemoLive: true, secondListener: "auto", localAccounts });
app.chaukas.executor.cmmsRead = demoHistoryReader(conn);
// The in-memory audit would vanish with the process; mirror it to a gitignored file for `npm run audit-view`.
const auditTrail = new AuditTrail(conn, path.join(AUDIT_TRAIL_DIR,
  `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.env.DEMO_SOURCE_REVISION ?? "working-tree"}-${port}.jsonl`));
auditTrail.start();
const close = async () => {
  try { await app.close(); } finally {
    try { await app.chaukas.flushAudit(); } catch { /* the trail still keeps every row already written */ }
    auditTrail.stop();
    conn.close();
  }
};
try {
  for (const asset of demoEngineer.assets) {
    await app.chaukas.knowledge!.registerAsset(demoEngineer, asset, demoObservationDocument(asset).manifest.model);
    for (const { manifest, bytes } of [demoObservationDocument(asset), demoTroubleshootingDocument(asset)]) {
      const doc = await app.chaukas.knowledge!.ingest(demoEngineer, manifest, bytes);
      if (process.argv.includes("--index-documents")) await app.chaukas.knowledge!.decide(demoEngineer, doc.id,
        doc.checksum, "approved", "Synthetic fixture author reviewed this exact reference; no real plant approval is asserted.");
    }
  }
  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(port, "127.0.0.1", resolve);
  });
  console.log(JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid,
    revision: process.env.DEMO_SOURCE_REVISION ?? "working-tree",
    synthetic: true, database: "disposable memory", cmmsWrites: "local store only",
    signIn: "Home → Sign in → Sign in as Worker / Engineer / Admin (sample @plant.example aliases)",
    secondListen: cfg.secondListenEnabled, redactedHintTrace: true,
    indexedDocuments: process.argv.includes("--index-documents"),
    auditTrail: auditTrail.file, auditView: "npm run audit-view -- --follow" }));
  console.log("Gemini calls bill to the configured account/project. No live plant records or cloud deployment are used.");
  console.log("Documents are synthetic. Without --index-documents, retrieval is deliberately unqualified/unapproved.");
  process.once("SIGTERM", () => void close().then(() => process.exit(0)));
  process.once("SIGINT", () => void close().then(() => process.exit(0)));
} catch (error) {
  await close();
  throw error;
}
