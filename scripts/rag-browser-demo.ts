import { fileURLToPath } from "node:url";
import path from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { connect } from "../src/db.js";
import { defaultConfig, configFromEnv, type Config } from "../src/config.js";
import { createApp, type App } from "../src/server.js";
import type { KnowledgeProvider } from "../src/knowledge.js";
import { DemoKnowledgeProvider, demoEngineer, demoManifest } from "./ragFixtures.js";

export function createRagBrowserDemo(origin: string, knowledgeProvider?: KnowledgeProvider, liveConfig?: Config): App {
  const url = new URL(origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.origin !== origin) {
    throw new Error("The synthetic demo must use an exact http://127.0.0.1 origin.");
  }
  const cfg = { ...(liveConfig ?? defaultConfig({ dbPath: ":memory:", ragEnabled: true, ragTransferApproved: false, secondListenEnabled: false })),
    plantTenant: demoEngineer.tenant, plantSite: demoEngineer.site };
  const conn = connect(cfg.dbPath);
  const app = createApp({
    cfg, conn, knowledgeProvider, secondListener: null, localDemo: true, localDemoLive: !!liveConfig,
  });
  return {
    ...app,
    close: async () => { try { await app.close(); } finally { conn.close(); } },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const live = process.argv.includes("--live");
  const syntheticIndex = process.argv.includes("--synthetic-index");
  if (live && syntheticIndex) throw new Error("--synthetic-index is offline only; it cannot be combined with --live.");
  let liveConfig: Config | undefined;
  if (live) {
    for (const file of ["secrets.env", ".env"]) if (existsSync(file)) process.loadEnvFile(file);
    mkdirSync(".cache", { recursive: true });
    liveConfig = { ...configFromEnv(), environment: "development", dbPath: ".cache/rag-live-demo.db", ragEnabled: true, secondListenEnabled: false };
  } else globalThis.fetch = async () => { throw new Error("The synthetic local browser demo forbids network calls."); };
  const port = Number(process.env.DEMO_PORT || (live ? 8083 : 8081));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("DEMO_PORT must be between 1 and 65535.");
  const origin = `http://127.0.0.1:${port}`;
  const app = createRagBrowserDemo(origin, syntheticIndex ? new DemoKnowledgeProvider() : undefined, liveConfig);
  for (const asset of demoEngineer.assets) {
    await app.chaukas.knowledge!.registerAsset(demoEngineer, asset, demoManifest(asset).model);
  }
  app.server.on("error", (error: NodeJS.ErrnoException) => {
    console.error(error.code === "EADDRINUSE"
      ? `Demo port ${port} is occupied. Use DEMO_PORT=8082 npm run rag-browser-demo.` : error);
    process.exit(1);
  });
  app.server.listen(port, "127.0.0.1", () => {
    console.log(`Synthetic ${live ? "Gemini Live" : "offline"} local RAG fixture: ${origin}`);
    console.log("Under Plant documents, choose equipment and a synthetic text PDF, click Upload, then Index.");
    console.log(live ? "Ask sends typed questions to Gemini Live; Start enables your microphone. Selected excerpts are shared with Gemini."
      : syntheticIndex ? "SYNTHETIC test-double index (label questions only), not BGE-M3; no voice or cloud calls."
        : "Real BGE-M3; no voice or cloud calls.");
    console.log(live ? "Demo documents/indexes persist in .cache/rag-live-demo.db. Gemini usage is billed to your configured account/project."
      : "Database is disposable. Ctrl+C stops the server and discards uploads.");
  });
  const shutdown = () => app.close().then(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
