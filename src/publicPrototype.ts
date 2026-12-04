import http from "node:http";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { defaultConfig, VOICE_CHOICES, type Config } from "./config.js";
import { connect } from "./db.js";
import { createApp, type App, type BridgeFactory } from "./server.js";
import { createPublicLandingHandler } from "./publicLanding.js";
import { GcsPrototypeBudget, PrototypeLimit, type PrototypeBudget } from "./prototypeBudget.js";

const COOKIE = "__Host-chaukas-prototype";
const ROLES = ["worker", "engineer", "admin"];
const MAX_CONNECTION_MS = 180_000;

function voiceBackend(cfg: Config, bridgeFactory?: BridgeFactory): App {
  const conn = connect(":memory:");
  const machine = conn.prepare("INSERT INTO machines(id,name,line,type) VALUES(?,?,?,?)");
  const alias = conn.prepare("INSERT INTO aliases(kind,record_id,alias,lang,source) VALUES(?,?,?,?,?)");
  for (const [id, name, type] of [
    ["pump-p101", "Boiler feed pump P-101", "pump"], ["compressor-c204", "Air compressor C-204", "compressor"],
    ["conveyor-cv3", "Conveyor CV-3", "conveyor"],
  ]) {
    machine.run(id, name, "Unit 1", type);
    for (const label of [id, name]) alias.run("machine", id, label.toLowerCase(), "en", "prototype");
  }
  const part = conn.prepare("INSERT INTO parts(id,name,spec,stock) VALUES(?,?,?,?)");
  for (const [id, name, stock] of [
    ["seal-m12", "Mechanical seal kit M12", 4], ["belt-b52", "V-belt B-52", 7], ["bearing-6205", "Bearing 6205-2RS", 12],
  ] as const) {
    part.run(id, name, "", stock);
    for (const label of [id, name]) alias.run("part", id, label.toLowerCase(), "en", "prototype");
  }
  try {
    const app = createApp({ cfg, conn, localDemo: true, localDemoLive: true, bridgeFactory });
    const close = app.close;
    app.close = async () => { try { await close(); } finally { conn.close(); } };
    return app;
  } catch (error) { conn.close(); throw error; }
}

interface Options {
  origin: string;
  budget: PrototypeBudget;
  cfg: Config;
  bridgeFactory?: BridgeFactory;
  connectionMs?: number;
  stagingOrigin?: string;
}

export async function createPublicPrototype(options: Options) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || origin.username || origin.password
    || !(origin.protocol === "https:" || origin.protocol === "http:" && origin.hostname === "127.0.0.1")) {
    throw new Error("An exact HTTPS prototype origin is required.");
  }
  const allowedOrigins = new Set([options.origin]);
  if (options.stagingOrigin) {
    const staged = new URL(options.stagingOrigin);
    if (staged.origin !== options.stagingOrigin || staged.protocol !== "https:" || staged.username || staged.password
      || !/^voice-fix---chaukas-pilot-[a-z0-9-]+\.a\.run\.app$/.test(staged.hostname)) {
      throw new Error("The staging origin must be an explicitly pinned prototype service route.");
    }
    allowedOrigins.add(staged.origin);
  }
  const cfg = options.cfg;
  if (cfg.deploymentMode !== "local" || cfg.environment !== "development" || cfg.dbPath !== ":memory:"
    || cfg.cmmsProvider !== "local" || cfg.ragEnabled || !cfg.ragTransferApproved || !cfg.useVertex
    || !cfg.vertexProject || cfg.cloudSqlInstance || cfg.databaseUrl || cfg.maintainxWritesEnabled
    || cfg.enterpriseReviewEnabled || cfg.originalBucket || cfg.plantCmmsWritePolicy) {
    throw new Error("The public voice prototype requires isolated in-memory test storage and Vertex-only voice access.");
  }
  const duration = options.connectionMs ?? MAX_CONNECTION_MS;
  if (!Number.isInteger(duration) || duration < 1 || duration > MAX_CONNECTION_MS) throw new Error("Invalid voice duration.");
  const entry = await createPublicLandingHandler(options.origin, { demoEnabled: true, voiceEnabled: true });
  const sessions = new Map<string, { expires: number; connections: number }>();
  const active = new Set<() => void>();
  const cleanups = new Set<Promise<void>>();
  let starting = 0, draining = false;
  const session = (req: http.IncomingMessage) => {
    const values = (req.headers.cookie ?? "").split(";").map(value => value.trim()).filter(value => value.startsWith(COOKIE + "="));
    if (values.length !== 1) return;
    const token = values[0].slice(COOKIE.length + 1);
    if (!/^[a-f0-9]{64}$/.test(token)) return;
    const found = sessions.get(token);
    return found && found.expires > Date.now() ? found : undefined;
  };
  const trusted = (req: http.IncomingMessage, publicNavigation = false) =>
    [...allowedOrigins].some(value => req.headers.host === new URL(value).host)
    && (req.headers["sec-fetch-site"] !== "cross-site"
      || publicNavigation && req.method === "GET" && (req.url ?? "/").split("?")[0] === "/"
      && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document");
  const json = (res: http.ServerResponse, status: number, value: unknown) =>
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
  const server = http.createServer((req, res) => {
    if (draining) { json(res, 503, { message: "Voice server is restarting. Reload this page." }); return; }
    if (!trusted(req, true)) { json(res, 403, { message: "Use the configured Chaukas URL." }); return; }
    const url = new URL(req.url ?? "/", options.origin);
    if (url.pathname === "/config" && req.method === "GET") {
      if (!session(req)) { json(res, 401, { message: "Choose your role again to renew voice access." }); return; }
      json(res, 200, { voiceEnabled: true, geminiAnswers: true, voice: cfg.voice, voiceStyle: cfg.voiceStyle,
        voiceChoices: VOICE_CHOICES, conversationContinuityEnabled: false, prototypeVoice: true });
      return;
    }
    if (url.pathname === "/" && req.method === "GET" && url.searchParams.getAll("preview").length === 1
      && ROLES.includes(url.searchParams.get("preview")!)) {
      for (const [key, value] of sessions) if (value.expires <= Date.now()) sessions.delete(key);
      if (!session(req)) {
        if (sessions.size >= 100) { json(res, 429, { message: "The test workspace is busy. Try again shortly." }); return; }
        const token = randomBytes(32).toString("hex");
        sessions.set(token, { expires: Date.now() + 1_200_000, connections: 0 });
        res.setHeader("set-cookie", `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=1200`);
      }
    }
    entry(req, res);
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64_000 });
  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      const url = new URL(req.url ?? "/", options.origin);
      const identity = session(req);
      if (draining || !trusted(req) || !req.headers.origin || !allowedOrigins.has(req.headers.origin)
        || new URL(req.headers.origin).host !== req.headers.host || url.pathname !== "/ws" || !identity) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return;
      }
      if (active.size + starting >= 2 || identity.connections >= 10) {
        socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return;
      }
      starting++;
      identity.connections++;
      try {
        await options.budget.reserve();
        if (draining || socket.destroyed || identity.expires <= Date.now()) throw new PrototypeLimit("Voice session expired.");
        wss.handleUpgrade(req, socket, head, frontend => {
          let backend: App | undefined, upstream: WebSocket | undefined;
          let backendReady = Promise.resolve();
          let done = false, typedQuestions = 0, microphoneBytes = 0;
          const finish = (message?: string) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (message && frontend.readyState === WebSocket.OPEN) frontend.send(JSON.stringify({ type: "error", message }));
            frontend.close();
            upstream?.close();
            const cleanup = backendReady.then(() => backend?.close(), () => backend?.close())
              .catch(error => console.error("Prototype backend cleanup failed:", error))
              .finally(() => { active.delete(finish); cleanups.delete(cleanup); });
            cleanups.add(cleanup);
          };
          const timer = setTimeout(() => finish("This voice session reached its three-minute limit. Start a new session to continue."), duration);
          timer.unref();
          active.add(finish);
          frontend.on("close", () => finish());
          frontend.on("error", () => finish("Voice connection interrupted."));
          frontend.on("message", (data, binary) => {
            if (done) return;
            const length = Buffer.byteLength(Buffer.isBuffer(data) ? data : String(data));
            if (binary && (microphoneBytes += length) > 32_000 * duration / 1000) {
              finish("This voice connection reached its microphone audio limit."); return;
            }
            if (upstream?.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 128_000
              || length > (binary ? 6400 : 4000) || binary && length % 2) {
              finish("Voice input exceeded its limit or arrived before the connection was ready."); return;
            }
            if (!binary) {
              let control: unknown;
              try { control = JSON.parse(String(data)); }
              catch { finish("Expected a valid voice control message."); return; }
              if (control && typeof control === "object" && "type" in control && control.type === "text_input"
                && ++typedQuestions > 12) { finish("This voice connection reached its question limit."); return; }
            }
            upstream.send(data, { binary }, error => { if (error) finish("Microphone audio could not be sent."); });
          });
          void (async () => {
            backend = voiceBackend(cfg, options.bridgeFactory);
            backendReady = new Promise<void>((resolve, reject) => {
              backend!.server.once("error", reject);
              backend!.server.listen(0, "127.0.0.1", resolve);
            });
            await backendReady;
            if (done) return;
            const address = backend.server.address();
            if (!address || typeof address === "string") throw new Error("Voice backend address unavailable.");
            const local = `http://127.0.0.1:${address.port}`;
            upstream = new WebSocket(local.replace("http:", "ws:") + url.pathname + url.search, { origin: local, maxPayload: 512_000 });
            upstream.on("message", (data, binary) => {
              if (done) return;
              if (frontend.readyState !== WebSocket.OPEN || frontend.bufferedAmount > 512_000) {
                finish("Voice playback could not keep up. Start a new session."); return;
              }
              frontend.send(data, { binary }, error => { if (error) finish("Voice playback was interrupted."); });
            });
            upstream.on("error", () => finish("The voice backend connection failed."));
            upstream.on("close", () => finish());
          })().catch(error => {
            console.error("Prototype voice startup failed:", error);
            finish("Voice could not start. Please try again or contact the operator.");
          });
        });
      } finally { starting--; }
    })().catch(error => {
      console.error("Prototype voice admission failed:", error instanceof Error ? error.message : "unknown failure");
      if (socket.destroyed) return;
      const message = error instanceof PrototypeLimit ? error.message : "Voice allowance could not be verified. No model connection was opened.";
      wss.handleUpgrade(req, socket, head, ws => {
        ws.send(JSON.stringify({ type: "error", message }), () => ws.close(1013, "Voice unavailable"));
      });
    });
  });
  return {
    server,
    close: async () => {
      draining = true;
      for (const close of active) close();
      wss.close();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await Promise.all(cleanups);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.DATABASE_URL || process.env.CLOUD_SQL_INSTANCE
    || process.env.MAINTAINX_API_KEY || process.env.ENTERPRISE_REVIEW_QUALIFICATION) {
    throw new Error("Plant credentials and database bindings must not be present in the public voice runtime.");
  }
  const origin = process.env.LANDING_WORKSPACE_ORIGIN ?? "";
  const cfg = defaultConfig({
    dbPath: ":memory:", ragTransferApproved: true, useVertex: true,
    vertexProject: process.env.GOOGLE_CLOUD_PROJECT ?? "", vertexLocation: "us-central1",
    speculativeSecondListen: false, webAnswersEnabled: false,
  });
  const app = await createPublicPrototype({ origin, cfg, stagingOrigin: process.env.PROTOTYPE_VOICE_STAGING_ORIGIN,
    budget: new GcsPrototypeBudget(process.env.PROTOTYPE_VOICE_BUDGET_BUCKET ?? "", process.env.PROTOTYPE_VOICE_CAMPAIGN ?? "") });
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
  app.server.on("error", error => { console.error("Public voice server failed:", error); process.exitCode = 1; });
  app.server.listen(port, process.env.HOST ?? "127.0.0.1", () => console.log("Public Chaukas voice prototype ready."));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 8000);
    void app.close().then(() => { clearTimeout(deadline); process.exit(0); },
      error => { console.error("Public voice shutdown failed:", error); clearTimeout(deadline); process.exit(1); });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
