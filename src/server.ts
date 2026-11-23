/**
 * Gateway: browser <-> Chaukas <-> Gemini Live. Express for the HTTP routes, `ws` for the audio WebSocket.
 *
 * WebSocket /ws?user=raju
 *   browser -> server: binary = PCM16 mono 16 kHz audio; text JSON = {"type":"playback_done"} or
 *                      {"type":"client_latency","ms":123}
 *   server -> browser: binary = PCM16 mono 24 kHz audio; text JSON events (trace, interrupted, turn_complete, ...)
 * GET /stats             rolling p50 / p95 / p99 per stage
 * GET /audit/:turnId     the audit trace of one turn
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { type Config, configFromEnv } from "./config.js";
import * as dbm from "./db.js";
import { type Bridge, LiveBridge, type ToClient } from "./liveBridge.js";
import { Chaukas, Session } from "./pipeline.js";
import { AliasIndex } from "./resolve.js";
import { GeminiSecondListener, type SecondListener } from "./secondListen.js";
import { seed } from "./seed.js";
import { LatencyStats } from "./timing.js";

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "client");

export const NO_KEY_MESSAGE = "No Gemini API key on the server. Put GEMINI_API_KEY=your-key in secrets.env "
  + "(key from aistudio.google.com), then restart the server.";

export function hasCredentials(): boolean {
  return Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI);
}

export type BridgeFactory = (cfg: Config, chaukas: Chaukas, session: Session, toClient: ToClient) => Bridge;

export interface AppOptions {
  cfg?: Config;
  bridgeFactory?: BridgeFactory;
  secondListener?: SecondListener | null | "auto";
  conn?: dbm.Db;
}

export interface App {
  server: http.Server;
  chaukas: Chaukas;
  stats: LatencyStats;
  close(): Promise<void>;
}

const log = (...a: unknown[]) => console.log("[chaukas]", ...a);

function defaultSecondListener(cfg: Config): SecondListener | null {
  if (!hasCredentials()) {
    log("No Gemini credentials found: the second listen is DISABLED (not mocked).");
    return null;
  }
  return new GeminiSecondListener(cfg);
}

const defaultBridgeFactory: BridgeFactory = (cfg, chaukas, session, toClient) => {
  if (!hasCredentials()) throw new Error(NO_KEY_MESSAGE);
  return new LiveBridge(cfg, chaukas, session, toClient);
};

export function createApp(opts: AppOptions = {}): App {
  const cfg = opts.cfg ?? configFromEnv();
  const conn = opts.conn ?? dbm.connect(cfg.dbPath);
  seed(conn);
  const index = AliasIndex.fromDb(conn);
  const sl = opts.secondListener === undefined || opts.secondListener === "auto" ? defaultSecondListener(cfg) : opts.secondListener;
  const stats = new LatencyStats();
  const chaukas = new Chaukas(cfg, conn, index, sl, stats);
  const bridgeFactory = opts.bridgeFactory ?? defaultBridgeFactory;

  const app = express();
  app.get("/", (_req, res) => res.sendFile(path.join(CLIENT_DIR, "index.html")));
  app.get("/stats", (_req, res) => res.json({
    stages: stats.report(),
    config: {
      live_model: cfg.liveModel, second_listen: cfg.secondListenEnabled && sl !== null,
      speculative: chaukas.speculativeOk(), vad_silence_ms: cfg.vadSilenceMs,
    },
  }));
  app.get("/audit/:turnId", (req, res) => res.json(chaukas.audit.forTurn(req.params.turnId)));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (ws, req) => {
    const user = new URL(req.url ?? "/ws", "http://localhost").searchParams.get("user") || "raju";
    const session = new Session({ user });
    const toClient: ToClient = (kind, payload) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(kind === "audio" ? (payload as Buffer) : JSON.stringify(payload));
    };

    let bridge: Bridge;
    try {
      bridge = bridgeFactory(cfg, chaukas, session, toClient);
    } catch (e) {
      // e.g. no API key: tell the browser why, then close
      const msg = hasCredentials() ? (e instanceof Error ? `${e.name}: ${e.message}` : String(e)) : NO_KEY_MESSAGE;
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
        bridge.sendAudio(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        return;
      }
      let ctrl: { type?: string; ms?: number };
      try {
        ctrl = JSON.parse(String(data));
      } catch {
        return;
      }
      if (ctrl.type === "playback_done") bridge.onPlaybackDone?.();
      else if (ctrl.type === "client_latency") stats.record("client_speech_end_to_first_audio", Number(ctrl.ms ?? 0));
    });
    ws.on("close", () => bridge.close());
  });

  return {
    server,
    chaukas,
    stats,
    close: () => new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.close(() => resolve());
    }),
  };
}
