/**
 * Gateway: browser <-> Chaukas <-> Gemini Live. Plain node:http for the three HTTP routes, `ws` for the audio
 * WebSocket. (No web framework: fewer packages to install, and nothing here needs one.)
 *
 * WebSocket /ws?user=raju
 *   browser -> server: binary = PCM16 mono 16 kHz audio; text JSON = {"type":"playback_done"} or
 *                      {"type":"client_latency","ms":123} or {"type":"text_input","text":"..."}
 *   server -> browser: binary = PCM16 mono 24 kHz audio; text JSON events (trace, interrupted, turn_complete, ...)
 * GET /stats             rolling p50 / p95 / p99 per stage
 * GET /audit/:turnId     the audit trace of one turn
 * /api/v1/*              the Admin API, owned by src/admin/routes.ts (see PLAN.md and docs/PROTOCOL.md)
 */
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { handleAdmin } from "./admin/routes.js";
import { type Config, configFromEnv } from "./config.js";
import * as dbm from "./db.js";
import { NO_CREDENTIALS_MESSAGE, describeRoute, hasCredentials } from "./genai.js";
import { type Bridge, LiveBridge, type ToClient } from "./liveBridge.js";
import { Chaukas, Session } from "./pipeline.js";
import { AliasIndex } from "./resolve.js";
import { validateTimeZone } from "./answers.js";
import { GeminiSecondListener, type SecondListener } from "./secondListen.js";
import { seed } from "./seed.js";
import { LatencyStats } from "./timing.js";
import { Knowledge, KnowledgeError, type KnowledgeProvider } from "./knowledge.js";
import { LocalKnowledgeProvider } from "./knowledgeLocal.js";
import { embeddingModel } from "./localEmbedding.js";
import { PlantAuth, parsePlantRoster } from "./plantAuth.js";
import { handleKnowledge } from "./knowledgeRoutes.js";

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "client");

export { NO_CREDENTIALS_MESSAGE, describeRoute, hasCredentials } from "./genai.js";

export type BridgeFactory = (cfg: Config, chaukas: Chaukas, session: Session, toClient: ToClient) => Bridge;

export interface AppOptions {
  cfg?: Config;
  bridgeFactory?: BridgeFactory;
  secondListener?: SecondListener | null | "auto";
  conn?: dbm.Db;
  knowledgeProvider?: KnowledgeProvider;
  plantAuth?: PlantAuth;
  localDemo?: boolean;
  localDemoLive?: boolean;
}

export interface App {
  server: http.Server;
  chaukas: Chaukas;
  stats: LatencyStats;
  close(): Promise<void>;
}

const log = (...a: unknown[]) => console.log("[chaukas]", ...a);

function defaultSecondListener(cfg: Config): SecondListener | null {
  if (!hasCredentials(cfg)) {
    log("No Gemini credentials found: the second listen is DISABLED (not mocked).");
    return null;
  }
  return new GeminiSecondListener(cfg);
}

const defaultBridgeFactory: BridgeFactory = (cfg, chaukas, session, toClient) => {
  if (!hasCredentials(cfg)) throw new Error(NO_CREDENTIALS_MESSAGE);
  return new LiveBridge(cfg, chaukas, session, toClient);
};

export function createApp(opts: AppOptions = {}): App {
  const cfg = opts.cfg ?? configFromEnv();
  const conn = opts.conn ?? dbm.connect(cfg.dbPath);
  seed(conn);
  const index = AliasIndex.fromDb(conn);
  const sl = opts.secondListener === undefined || opts.secondListener === "auto" ? defaultSecondListener(cfg) : opts.secondListener;
  const stats = new LatencyStats();
  const knowledge = cfg.ragEnabled ? new Knowledge(conn, index, opts.knowledgeProvider ?? new LocalKnowledgeProvider(conn, {
    model: embeddingModel(cfg.ragLocalModel), directory: cfg.ragLocalModelDirectory,
  })) : undefined;
  const auth = cfg.ragEnabled ? opts.plantAuth ?? new PlantAuth(process.env.GOOGLE_OAUTH_CLIENT_ID ?? "",
    process.env.RAG_APP_ORIGIN ?? "", parsePlantRoster(JSON.parse(process.env.RAG_PLANT_ROSTER ?? "[]"))) : undefined;
  const chaukas = new Chaukas(cfg, conn, index, sl, stats, knowledge);
  const bridgeFactory = opts.bridgeFactory ?? defaultBridgeFactory;
  if (opts.localDemoLive && (!opts.localDemo || !cfg.ragTransferApproved || !hasCredentials(cfg))) {
    throw new Error("A live local demo requires explicit excerpt sharing and configured Gemini access.");
  }
  if (opts.localDemo && (!auth || (cfg.dbPath !== ":memory:" && !(opts.localDemoLive && cfg.dbPath === ".cache/rag-live-demo.db"))
    || new URL(auth.origin).hostname !== "127.0.0.1")) {
    throw new Error("The local demo requires plant sessions, isolated demo storage and a 127.0.0.1 origin.");
  }

  const json = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    if (opts.localDemo && (!/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host ?? "")
      || !["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? ""))) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Local demo host is not authorised." }));
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/auth/config" && req.method === "GET") {
      json(res, { enabled: !!auth, clientId: auth?.clientId, localDemo: !!opts.localDemo,
        liveDemo: !!opts.localDemoLive, geminiAnswers: !!knowledge && cfg.ragTransferApproved && hasCredentials(cfg)
          && (!opts.localDemo || !!opts.localDemoLive),
        weatherLocationEnabled: hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive) });
      return;
    }
    if (auth && knowledge && (url.pathname === "/auth/login" || url.pathname.startsWith("/api/v1/knowledge/"))) {
      void handleKnowledge(req, res, url, auth, knowledge);
      return;
    }
    if (auth && url.pathname !== "/") {
      try { auth.identity(req); }
      catch (e) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Sign in to Chaukas first." }));
        return;
      }
    }
    // The Admin API owns everything under /api/v1, including its own HTTP methods (it needs POST).
    if (handleAdmin(req, res, url, { conn })) return;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET" }).end();
      return;
    }
    if (url.pathname === "/") {
      readFile(path.join(CLIENT_DIR, "index.html")).then(
        (html) => res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html),
        () => res.writeHead(500, { "content-type": "text/plain" }).end("client/index.html is missing"),
      );
      return;
    }
    if (url.pathname === "/stats") {
      json(res, {
        stages: stats.report(),
        config: {
          live_model: cfg.liveModel, auth: describeRoute(cfg), second_listen: cfg.secondListenEnabled && sl !== null,
          speculative: chaukas.speculativeOk(), vad_silence_ms: cfg.vadSilenceMs,
        },
      });
      return;
    }
    const audit = url.pathname.match(/^\/audit\/([^/]+)$/);
    if (audit) {
      json(res, chaukas.audit.forTurn(decodeURIComponent(audit[1])));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  });
  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (ws, req) => {
    if (opts.localDemo && !opts.localDemoLive) {
      ws.send(JSON.stringify({ type: "error", message: "Voice is disabled in this synthetic local demo. Use the document query panel." }));
      ws.close();
      return;
    }
    const params = new URL(req.url ?? "/ws", "http://localhost").searchParams;
    const user = params.get("user") || "raju";
    const session = new Session({ user });
    if (auth) {
      try {
        auth.checkOrigin(req);
        session.identity = auth.identity(req);
        session.user = session.identity.user;
        session.authorise = () => auth.identity(req);
      } catch (e) {
        ws.send(JSON.stringify({ type: e instanceof KnowledgeError && e.code === "unauthenticated" ? "auth_required" : "error",
          message: e instanceof Error ? e.message : String(e) }));
        ws.close();
        return;
      }
    }
    const toClient: ToClient = (kind, payload) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(kind === "audio" ? (payload as Buffer) : JSON.stringify(payload));
    };
    try { session.timeZone = validateTimeZone(params.get("time_zone") ?? "UTC"); }
    catch (error) {
      toClient("event", { type: "error", message: error instanceof Error ? error.message : String(error) });
      ws.close();
      return;
    }

    let bridge: Bridge;
    try {
      bridge = bridgeFactory(cfg, chaukas, session, toClient);
    } catch (e) {
      // e.g. no API key: tell the browser why, then close
      const msg = hasCredentials(cfg) ? (e instanceof Error ? `${e.name}: ${e.message}` : String(e)) : NO_CREDENTIALS_MESSAGE;
      log("bridge setup failed:", msg);
      toClient("event", { type: "error", message: msg });
      ws.close();
      return;
    }
    bridge.start().catch((e) => {
      log("bridge failed:", e);
      toClient("event", { type: "error", message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    });

    ws.on("message", (data, isBinary) => {
      if (auth) {
        try { auth.identity(req); }
        catch {
          toClient("event", { type: "auth_required", message: "Plant session expired. Sign in again." });
          bridge.close();
          ws.close();
          return;
        }
      }
      if (isBinary) {
        bridge.sendAudio(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        return;
      }
      let ctrl: { type?: string; ms?: number; text?: unknown; location?: unknown; request_id?: unknown };
      try {
        ctrl = JSON.parse(String(data));
      } catch {
        return;
      }
      if (ctrl.type === "playback_done") bridge.onPlaybackDone?.();
      else if (ctrl.type === "client_latency") stats.record("client_speech_end_to_first_audio", Number(ctrl.ms ?? 0));
      else if (ctrl.type === "weather_location") {
        try {
          if (!bridge.setWeatherLocation) throw new Error("This voice bridge does not support browser weather location.");
          if ((ctrl.location !== null || ctrl.request_id !== undefined)
            && (typeof ctrl.request_id !== "string" || !/^[a-z0-9-]{1,128}$/i.test(ctrl.request_id))) {
            throw new Error("Invalid browser location request identifier.");
          }
          bridge.setWeatherLocation(ctrl.location, typeof ctrl.request_id === "string" ? ctrl.request_id : undefined);
        } catch (e) {
          const message = e instanceof Error ? e.message : "Browser weather location could not be set.";
          log("weather location rejected:", message);
          toClient("event", { type: "weather_location", status: "error", message });
        }
      }
      else if (ctrl.type === "text_input") {
        try {
          if (typeof ctrl.text !== "string" || !ctrl.text.trim() || ctrl.text.length > 3000) throw new Error("Supply a text question of at most 3000 characters.");
          if (!bridge.sendText) throw new Error("This voice bridge does not support text questions.");
          bridge.sendText(ctrl.text);
        } catch (e) {
          log("text question failed:", e);
          toClient("event", { type: "error", message: e instanceof Error ? e.message : String(e) });
        }
      }
    });
    ws.on("close", () => bridge.close());
  });

  return {
    server,
    chaukas,
    stats,
    close: async () => {
      await new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.close(() => resolve());
      });
      await knowledge?.close();
    },
  };
}
