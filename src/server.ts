/**
 * Gateway: browser <-> Chaukas <-> Gemini Live. Plain node:http for the three HTTP routes, `ws` for the audio
 * WebSocket. (No web framework: fewer packages to install, and nothing here needs one.)
 *
 * WebSocket /ws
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
import { type Config, configFromEnv, validateVoice, validateVoiceStyle, VOICE_CHOICES } from "./config.js";
import * as dbm from "./db.js";
import { NO_CREDENTIALS_MESSAGE, describeRoute, hasCredentials } from "./genai.js";
import { type Bridge, LiveBridge, type ToClient } from "./liveBridge.js";
import { Chaukas, Session } from "./pipeline.js";
import { AliasIndex } from "./resolve.js";
import { validateTimeZone } from "./answers.js";
import { GeminiSecondListener, type SecondListener } from "./secondListen.js";
import { seed } from "./seed.js";
import { LatencyStats } from "./timing.js";
import { Knowledge, type KnowledgeProvider } from "./knowledge.js";
import { LocalKnowledgeProvider } from "./knowledgeLocal.js";
import { embeddingModel } from "./localEmbedding.js";
import { LocalPlant, checkLocalRequest } from "./localPlant.js";
import { handleKnowledge } from "./knowledgeRoutes.js";
import { MaintainXClient, MaintainXExecutor } from "./maintainx.js";
import { parseLanguage } from "./language.js";
import { modelUsage } from "./modelUsage.js";

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "client");

export { NO_CREDENTIALS_MESSAGE, describeRoute, hasCredentials } from "./genai.js";

export type BridgeFactory = (cfg: Config, chaukas: Chaukas, session: Session, toClient: ToClient) => Bridge;

export interface AppOptions {
  cfg?: Config;
  bridgeFactory?: BridgeFactory;
  secondListener?: SecondListener | null | "auto";
  conn?: dbm.Db;
  knowledgeProvider?: KnowledgeProvider;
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
  const protectedEnvironment = cfg.environment !== "development";
  if (protectedEnvironment && opts.localDemo) throw new Error("Synthetic fixtures are restricted to development test servers.");
  if (cfg.environment === "production") throw new Error("This account-free application is local-only; remote production hosting requires deployment access controls.");
  if (protectedEnvironment && !cfg.ragEnabled) throw new Error("Local MVP document uploads require RAG_ENABLED=true.");
  if (protectedEnvironment && cfg.dbPath === ":memory:") throw new Error("Preproduction requires a persistent plant database.");
  if (cfg.cmmsProvider === "maintainx" && (cfg.dbPath === ":memory:" || opts.localDemo)) {
    throw new Error("MaintainX requires a dedicated persistent database, not a synthetic fixture server.");
  }
  const conn = opts.conn ?? dbm.connect(cfg.dbPath);
  if (!protectedEnvironment && cfg.cmmsProvider === "local") seed(conn);
  const executor = cfg.cmmsProvider === "maintainx" ? new MaintainXExecutor(conn,
    new MaintainXClient({ apiKey: process.env.MAINTAINX_API_KEY ?? "", organizationId: cfg.maintainxOrganizationId }),
    cfg.maintainxOrganizationId, cfg.maintainxLocationId, cfg.maintainxWritesEnabled) : undefined;
  const index = AliasIndex.fromDb(conn);
  const sl = opts.secondListener === undefined || opts.secondListener === "auto" ? defaultSecondListener(cfg) : opts.secondListener;
  const stats = new LatencyStats();
  const knowledge = cfg.ragEnabled ? new Knowledge(conn, index, opts.knowledgeProvider ?? new LocalKnowledgeProvider(conn, {
    model: embeddingModel(cfg.ragLocalModel), directory: cfg.ragLocalModelDirectory,
  })) : undefined;
  const plant = new LocalPlant(conn, cfg.plantTenant, cfg.plantSite);
  const chaukas = new Chaukas(cfg, conn, index, sl, stats, knowledge, executor);
  const bridgeFactory = opts.bridgeFactory ?? defaultBridgeFactory;
  if (opts.localDemoLive && (!opts.localDemo || !cfg.ragTransferApproved || !hasCredentials(cfg))) {
    throw new Error("A live local demo requires explicit excerpt sharing and configured Gemini access.");
  }
  if (opts.localDemo && (cfg.dbPath !== ":memory:" && !(opts.localDemoLive && cfg.dbPath === ".cache/rag-live-demo.db"))) {
    throw new Error("The local fixture server requires isolated storage.");
  }

  const json = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    try { checkLocalRequest(req); }
    catch (error) {
      log("local request rejected:", error instanceof Error ? error.message : String(error));
      res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({
        code: "local_access_denied", message: error instanceof Error ? error.message : "Local access denied.",
      }));
      return;
    }
    if (opts.localDemo && (!/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host ?? "")
      || !["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? ""))) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Local demo host is not authorised." }));
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/config" && req.method === "GET") {
      json(res, { mode: "local", plant: plant.context(), documentsEnabled: !!knowledge,
        cmms: cfg.cmmsProvider, cmmsWritesEnabled: cfg.cmmsProvider === "local" || cfg.maintainxWritesEnabled,
        voiceEnabled: hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive),
        geminiAnswers: !!knowledge && cfg.ragTransferApproved && hasCredentials(cfg)
          && (!opts.localDemo || !!opts.localDemoLive),
        weatherLocationEnabled: hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive),
        generalAnswersEnabled: hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive),
        webAnswersEnabled: cfg.webAnswersEnabled && hasCredentials(cfg) && (!opts.localDemo || !!opts.localDemoLive),
        documentVoiceSharingApproved: cfg.ragTransferApproved,
        voice: cfg.voice, voiceStyle: cfg.voiceStyle, voiceChoices: VOICE_CHOICES,
        turnDetection: { startSensitivity: cfg.vadStartSensitivity, endSensitivity: cfg.vadEndSensitivity,
          silenceMs: cfg.vadSilenceMs, prefixMs: cfg.vadPrefixMs },
        liveCustomVocabularyEnabled: cfg.liveVocabularyEnabled, audioReplyEvidenceRequired: true,
        denoisingCandidateEnabled: cfg.denoisingCandidateEnabled, automaticProgressInterruption: false });
      return;
    }
    if (knowledge && url.pathname.startsWith("/api/v1/knowledge/")) {
      void handleKnowledge(req, res, url, plant, knowledge);
      return;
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
    if (url.pathname === "/interface.js") {
      readFile(path.join(CLIENT_DIR, "interface.js")).then(
        (script) => res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(script),
        () => res.writeHead(500, { "content-type": "text/plain" }).end("client/interface.js is missing"),
      );
      return;
    }
    if (url.pathname === "/fonts/dm-sans-latin.woff2" || url.pathname === "/fonts/inter-latin.woff2") {
      readFile(path.join(CLIENT_DIR, url.pathname.slice(1))).then(
        (font) => res.writeHead(200, { "content-type": "font/woff2", "cache-control": "public, max-age=86400" }).end(font),
        () => res.writeHead(500, { "content-type": "text/plain" }).end("The requested font is missing"),
      );
      return;
    }
    if (cfg.denoisingCandidateEnabled && ["/audio/rnnoise-worklet.js", "/audio/rnnoise-sync.js", "/audio/rnnoise-license"].includes(url.pathname)) {
      const file = url.pathname === "/audio/rnnoise-worklet.js" ? path.join(CLIENT_DIR, "rnnoise-worklet.js")
        : path.join(CLIENT_DIR, "../node_modules/@jitsi/rnnoise-wasm",
          url.pathname === "/audio/rnnoise-license" ? "LICENSE" : "dist/rnnoise-sync.js");
      readFile(file).then(data => res.writeHead(200, {
        "content-type": url.pathname.endsWith("license") ? "text/plain; charset=utf-8" : "text/javascript; charset=utf-8",
        "cache-control": "no-store",
      }).end(data), () => res.writeHead(500).end("The selected RNNoise candidate asset is unavailable."));
      return;
    }
    if (url.pathname === "/stats") {
      json(res, {
        stages: stats.report(),
        model_usage: modelUsage.report(),
        config: {
          live_model: cfg.liveModel, auth: describeRoute(cfg), second_listen: cfg.secondListenEnabled && sl !== null,
          second_listen_model: cfg.secondListenModel,
          second_listen_location: cfg.useVertex ? cfg.secondListenLocation : null,
          second_listen_timeout_s: cfg.secondListenTimeoutS,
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
    try { checkLocalRequest(req); }
    catch (error) {
      ws.send(JSON.stringify({ type: "access_denied", message: error instanceof Error ? error.message : "Local access denied." }));
      ws.close();
      return;
    }
    if (opts.localDemo && !opts.localDemoLive) {
      ws.send(JSON.stringify({ type: "error", message: "Voice is disabled in this synthetic local demo. Use the document query panel." }));
      ws.close();
      return;
    }
    const params = new URL(req.url ?? "/ws", "http://localhost").searchParams;
    const session = new Session({ user: "Local operator" });
    session.identity = plant.identity();
    session.authorise = () => plant.identity();
    const toClient: ToClient = (kind, payload) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(kind === "audio" ? (payload as Buffer) : JSON.stringify(payload));
    };
    session.onSubmission = inFlight => toClient("event", { type: "submission_state", in_flight: inFlight });
    let voiceCfg: Config;
    try { session.timeZone = validateTimeZone(params.get("time_zone") ?? "UTC"); }
    catch (error) {
      toClient("event", { type: "error", message: error instanceof Error ? error.message : String(error) });
      ws.close();
      return;
    }
    try {
      if (params.has("audition") && params.get("audition") !== "1") throw new Error("Invalid audition setting.");
      voiceCfg = { ...cfg, voice: validateVoice(params.get("voice") ?? cfg.voice),
        voiceStyle: validateVoiceStyle(params.get("voice_style") ?? cfg.voiceStyle), voiceAudition: params.get("audition") === "1" };
    } catch (error) {
      toClient("event", { type: "error", message: error instanceof Error ? error.message : "Invalid voice setting." });
      ws.close();
      return;
    }

    let bridge: Bridge;
    try {
      bridge = bridgeFactory(voiceCfg, chaukas, session, toClient);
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
      if (isBinary) {
        if (voiceCfg.voiceAudition) {
          toClient("event", { type: "error", message: "Voice samples do not accept microphone audio." });
          return;
        }
        const pcm = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (!pcm.length || pcm.length % 2 || pcm.length > 6400) {
          toClient("event", { type: "error", message: "Expected bounded PCM16 microphone frames." });
          return;
        }
        bridge.sendAudio(pcm);
        return;
      }
      let ctrl: { type?: string; ms?: number; text?: unknown; location?: unknown; request_id?: unknown; language?: unknown;
        selected?: unknown; raw?: unknown };
      try {
        ctrl = JSON.parse(String(data));
        if (!ctrl || typeof ctrl !== "object" || Array.isArray(ctrl)) throw new Error("Expected a control object.");
      } catch {
        toClient("event", { type: "error", message: "Expected a valid microphone/control JSON object." });
        return;
      }
      if (ctrl.type === "audio_frame") {
        if (!cfg.denoisingCandidateEnabled || voiceCfg.voiceAudition) {
          toClient("event", { type: "error", message: "Paired denoised microphone audio is not enabled for this session." });
          return;
        }
        const decode = (value: unknown) => typeof value === "string" && value.length <= 8600
          && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
          ? Buffer.from(value, "base64") : null;
        const selected = decode(ctrl.selected), raw = decode(ctrl.raw);
        if (!selected?.length || !raw || selected.length !== raw.length || selected.length % 2 || selected.length > 6400) {
          toClient("event", { type: "error", message: "Expected bounded, aligned selected/raw PCM16 microphone frames." });
          return;
        }
        bridge.sendAudio(selected, raw);
      }
      else if (ctrl.type === "prepare_voice_change") {
        if (session.executing) {
          toClient("event", { type: "voice_change_rejected", message: "A CMMS submission is in flight. Wait for its result before changing voice." });
          return;
        }
        chaukas.resetSession(session, "voice_changed");
        bridge.close();
        toClient("event", { type: "voice_change_ready" });
        ws.close();
      }
      else if (ctrl.type === "voice_sample") {
        try {
          if (!voiceCfg.voiceAudition || !bridge.playVoiceSample || typeof ctrl.language !== "string") throw new Error("Open a separate voice sample connection.");
          bridge.playVoiceSample(parseLanguage(ctrl.language));
        } catch (error) {
          toClient("event", { type: "error", message: error instanceof Error ? error.message : "Voice sample failed." });
        }
      }
      else if (ctrl.type === "progress_done" && typeof ctrl.request_id === "string") bridge.onProgressDone?.(ctrl.request_id);
      else if (ctrl.type === "playback_done") bridge.onPlaybackDone?.();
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
          if (voiceCfg.voiceAudition) throw new Error("Voice samples do not accept plant questions.");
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
      if (!opts.conn) conn.close();
    },
  };
}
