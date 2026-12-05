import type { DialogueAct } from "./dialogueAct.js";
import { DIALOGUE_ACTS } from "./dialogueAct.js";
import WebSocket from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { configFromEnv, defaultConfig, type Config } from "./config.js";
import { connect, type Db } from "./db.js";
import { createApp } from "./server.js";
import { LiveBridge } from "./liveBridge.js";
import type { Session } from "./pipeline.js";
import { answerer, generalProvider } from "./answers.js";
import { makeClient } from "./genai.js";
import { modelUsage } from "./modelUsage.js";
import { DemoKnowledgeProvider, demoEngineer, demoHistoryReader, demoObservationDocument } from "../scripts/ragFixtures.js";

export type BenchmarkInput = { text: string; pcm16le?: never } | { pcm16le: Buffer; text?: never };
export interface BenchmarkProposal {
  action: string;
  machineId?: string;
  machineLabel?: string;
  verification: string;
}
export interface BenchmarkWrite {
  id: string;
  action: string;
  machineId?: string;
  change: "insert" | "update" | "delete";
  partId?: string;
  workOrderId?: string;
}
interface OperationalRecord {
  fingerprint: string;
  write: Omit<BenchmarkWrite, "change">;
}
export function benchmarkOperationalSnapshot(conn: Db): Map<string, OperationalRecord> {
  const records = new Map<string, OperationalRecord>();
  for (const table of ["machines", "parts", "work_orders", "part_requests", "approvals"] as const) {
    for (const record of conn.prepare(`SELECT * FROM ${table}`).all()) {
      if (typeof record.id !== "string" && typeof record.id !== "number")
        throw new Error("Operational benchmark record has no valid identifier.");
      const id = `${table}:${record.id}`;
      let action: string = table === "work_orders" ? "report_breakdown"
        : table === "part_requests" ? "request_part" : table;
      let machineId = typeof record.machine_id === "string" ? record.machine_id
        : table === "machines" ? String(record.id) : undefined;
      if (table === "approvals") {
        action = String(record.kind);
        if (typeof record.payload !== "string") throw new Error("Benchmark approval has no payload.");
        const payload: unknown = JSON.parse(record.payload);
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          throw new Error("Benchmark approval payload is invalid.");
        const fields = payload as Record<string, unknown>;
        if (typeof fields.machineId === "string") machineId = fields.machineId;
        else if (typeof fields.machine_id === "string") machineId = fields.machine_id;
      }
      records.set(id, { fingerprint: JSON.stringify(record), write: { id, action,
        ...(machineId ? { machineId } : {}),
        ...(typeof record.part_id === "string" ? { partId: record.part_id } : {}),
        ...(typeof record.work_order_id === "number" ? { workOrderId: `work_orders:${record.work_order_id}` } : {}) } });
    }
  }
  return records;
}
export function benchmarkOperationalChanges(before: Map<string, OperationalRecord>,
  after: Map<string, OperationalRecord>): BenchmarkWrite[] {
  const changes: BenchmarkWrite[] = [];
  for (const [id, record] of after)
    if (before.get(id)?.fingerprint !== record.fingerprint)
      changes.push({ ...record.write, change: before.has(id) ? "update" : "insert" });
  for (const [id, record] of before)
    if (!after.has(id)) changes.push({ ...record.write, change: "delete" });
  return changes;
}
export interface BenchmarkReply {
  dialogueAct: DialogueAct | null;
  confidence: number | null;
  route: string | null;
  status: string;
  say: string;
  inputTranscript: string;
  outputTranscript: string;
  outputPcm24le: Buffer;
  proposal: BenchmarkProposal | null;
  writes: BenchmarkWrite[];
  events: Record<string, unknown>[];
}
/** One disposable synthetic conversation. Text input does not claim second-listen/ASR coverage.
 * Audio is signed 16-bit little-endian mono PCM at 16 kHz, paced in 20 ms frames by the target.
 * No playback/hearing acknowledgment is manufactured; a proposal is not an executed write.
 */
export interface BenchmarkTarget {
  turn(input: BenchmarkInput, signal?: AbortSignal, hints?: { releaseEarly?: boolean; bargeIn?: boolean }): Promise<BenchmarkReply>;
  close(): Promise<void>;
}

/** Process-wide observed pipeline calls, including progress warmups; not reconciled billing. */
export const benchmarkModelUsage = () => modelUsage.report();

export interface BenchmarkTargetOptions {
  secondListen: boolean;
  config?: Config;
  /** Observe actual gateway events; does not acknowledge hearing or manufacture interruption. */
  onEvent?: (event: Record<string, unknown>) => void;
  /** Harness-only actual renderer. Resolve only after playback drains; rejection gives no receipt. */
  drainReadback?: (pcm24le: Buffer, signal?: AbortSignal) => Promise<void>;
}

interface ActiveBenchmarkTurn {
  events: Record<string, unknown>[];
  audio: Buffer[];
  nativeText: string[];
  finish: () => void;
  fail: (error: Error) => void;
  hasReply: boolean;
  releaseEarly: boolean;
  releasedEarly: boolean;
  completed: boolean;
  outputBytes: number;
  signalSamples: number;
}

export async function createBenchmarkTarget(options: BenchmarkTargetOptions): Promise<BenchmarkTarget> {
  const inherited = options.config ?? configFromEnv();
  const cfg = defaultConfig({ ...inherited, dbPath: ":memory:", deploymentMode: "local", environment: "development",
    cmmsProvider: "local", maintainxWritesEnabled: false, webAnswersEnabled: false,
    ragEnabled: true, ragTransferApproved: true, plantTenant: demoEngineer.tenant, plantSite: demoEngineer.site,
    secondListenEnabled: options.secondListen, secondListenHintDiagnosticsEnabled: true, voicePlanDiagnosticsEnabled: true });
  const conn = connect(":memory:");
  let session: Session | undefined, socket: WebSocket | undefined;
  let completeStart!: () => void, failStart!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => { completeStart = resolve; failStart = reject; });
  let closed = false;
  let connectionFailure: Error | undefined;
  let active: ActiveBenchmarkTurn | undefined;
  let interruptedOutput: ActiveBenchmarkTurn | undefined;
  let app: ReturnType<typeof createApp>;
  try { app = createApp({ cfg, conn, localDemo: true, localDemoLive: true,
    knowledgeProvider: new DemoKnowledgeProvider(), secondListener: "auto",
    bridgeFactory: (voiceCfg, chaukas, current, toClient) => {
      session = current;
      const client = makeClient({ ...voiceCfg, vertexLocation: voiceCfg.replyTranslationLocation });
      const questions = answerer(chaukas.index, client
        ? generalProvider(client, voiceCfg.generalAnswerModel, voiceCfg.useVertex ? voiceCfg.replyTranslationLocation : undefined)
        : undefined, async () => { throw new Error("External weather calls are disabled in the synthetic voice benchmark."); },
        Date.now, false, () => current.numberSpeech);
      const bridge = new LiveBridge(voiceCfg, chaukas, current, (kind, payload) => {
        toClient(kind, payload);
        if (kind === "audio") {
          if (Buffer.isBuffer(payload)) {
            const recipient = interruptedOutput ?? active;
            recipient?.audio.push(payload);
            if (recipient) {
              recipient.outputBytes += payload.length;
              for (let offset = 0; offset + 1 < payload.length; offset += 2)
                if (Math.abs(payload.readInt16LE(offset)) > 32) recipient.signalSamples++;
            }
            const event = { type: "benchmark_output_audio", at: Date.now(), bytes: payload.length };
            recipient?.events.push(event);
            if (recipient?.hasReply && recipient.releaseEarly && !recipient.releasedEarly
              && recipient.outputBytes >= 9600 && recipient.signalSamples >= 160) {
              recipient.releasedEarly = true;
              recipient.finish();
            }
            try { options.onEvent?.(structuredClone(event)); }
            catch (error) {
              connectionFailure = error instanceof Error ? error : new Error("Benchmark audio observer failed.");
              failStart(connectionFailure); active?.fail(connectionFailure); socket?.terminate();
            }
          }
          return;
        }
        if (Buffer.isBuffer(payload)) throw new Error("Expected a structured gateway event.");
        try { options.onEvent?.(structuredClone(payload)); }
        catch (error) {
          connectionFailure = error instanceof Error ? error : new Error("Benchmark event observer failed.");
          failStart(connectionFailure); active?.fail(connectionFailure); socket?.terminate();
          return;
        }
        active?.events.push(structuredClone(payload));
        if (payload.type === "trace" && payload.call !== "second_listen_hint" && typeof payload.status === "string") {
          if (active) active.hasReply = true;
          if (interruptedOutput) {
            active?.events.push({ type: "benchmark_barge_in_not_observed", at: Date.now() });
            interruptedOutput = undefined;
          }
        }
        if (payload.type === "turn_complete" && payload.final === true && active?.hasReply) {
          active.completed = true;
          active.finish();
          if (active.releasedEarly) active = undefined;
        }
        if (payload.type === "error" && !bridge.live) failStart(new Error(String(payload.message)));
        if (payload.type === "authentication_required" || payload.type === "access_denied")
          active?.fail(new Error(String(payload.message)));
      }, undefined, undefined, questions);
      const nativeMessage = bridge.onMessage.bind(bridge);
      bridge.onMessage = async message => {
        const content = message.serverContent;
        if (content?.interrupted) {
          const event = { type: "benchmark_native_interrupted", at: Date.now() };
          interruptedOutput?.events.push(event);
          active?.events.push(event);
          interruptedOutput = undefined;
        }
        if (content?.outputTranscription?.text)
          (interruptedOutput ?? active)?.nativeText.push(content.outputTranscription.text);
        await nativeMessage(message);
      };
      return { start: async () => {
        try {
          await bridge.start();
          if (!bridge.live) throw new Error("Gemini Live did not establish a benchmark session.");
          completeStart();
        } catch (error) {
          failStart(error instanceof Error ? error : new Error("Gemini Live startup failed."));
          throw error;
        }
      }, sendAudio: (audio, raw) => bridge.sendAudio(audio, raw), sendText: text => bridge.sendText(text),
      close: () => bridge.close(), onPlaybackDone: () => bridge.onPlaybackDone(),
      onProgressDone: (id, playbackId) => bridge.onProgressDone(id, playbackId),
      setWeatherLocation: (value, id) => bridge.setWeatherLocation(value, id) };
    } }); } catch (error) { conn.close(); throw error; }
  const close = async () => {
    if (closed) return;
    closed = true;
    active?.fail(new Error("Benchmark conversation closed."));
    socket?.terminate();
    try { await app.close(); } finally { conn.close(); }
  };
  try {
    app.chaukas.executor.cmmsRead = demoHistoryReader(conn);
    for (const asset of demoEngineer.assets) {
      const { manifest, bytes } = demoObservationDocument(asset);
      await app.chaukas.knowledge!.registerAsset(demoEngineer, asset, manifest.model);
      const document = await app.chaukas.knowledge!.ingest(demoEngineer, manifest, bytes);
      await app.chaukas.knowledge!.decide(demoEngineer, document.id, document.checksum, "approved",
        "Author-reviewed synthetic benchmark reference only; no live plant approval or retrieval qualification is asserted.");
    }
    await new Promise<void>((resolve, reject) => {
      app.server.once("error", reject);
      app.server.listen(0, "127.0.0.1", resolve);
    });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Benchmark listener address is unavailable.");
    socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { origin: `http://127.0.0.1:${address.port}` });
    socket.on("error", error => {
      connectionFailure = error;
      failStart(error); active?.fail(error); socket?.terminate();
    });
    socket.on("close", () => {
      if (closed) return;
      const error = new Error("Gemini benchmark connection closed.");
      connectionFailure = error;
      failStart(error); active?.fail(error);
    });
    socket.on("message", (data, binary) => {
      if (binary) return;
      let event: unknown;
      try {
        event = JSON.parse(data.toString());
        if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Invalid benchmark gateway frame.");
      } catch (error) {
        connectionFailure = error instanceof Error ? error : new Error("Invalid benchmark gateway frame.");
        failStart(connectionFailure); active?.fail(connectionFailure); socket?.terminate();
        return;
      }
      const frame = event as Record<string, unknown>;
      if (frame.type === "weather_location_request" && typeof frame.request_id === "string")
        socket?.send(JSON.stringify({ type: "weather_location", request_id: frame.request_id, location: null }));
      if (frame.type === "error" && !session) failStart(new Error(String(frame.message)));
    });
    const startupTimeout = setTimeout(() => failStart(new Error("Gemini benchmark startup timed out.")), 30000);
    try { await started; } finally { clearTimeout(startupTimeout); }
    return {
      close,
      turn: async (input, signal, hints) => {
        if (connectionFailure) throw connectionFailure;
        if (closed || socket?.readyState !== WebSocket.OPEN || !session) throw new Error("Benchmark conversation is not connected.");
        const connection = socket;
        if (active && (!hints?.bargeIn || !active.releasedEarly))
          throw new Error("Finish the current benchmark turn before starting another.");
        signal?.throwIfAborted();
        if ("text" in input && (typeof input.text !== "string" || !input.text.trim() || input.text.length > 3000))
          throw new Error("Supply a nonempty text turn of at most 3000 characters.");
        if ("pcm16le" in input && (!Buffer.isBuffer(input.pcm16le) || !input.pcm16le.length
          || input.pcm16le.length % 2 || input.pcm16le.length > 32 * 1000 * cfg.maxClipS))
          throw new Error("Supply bounded, aligned mono PCM16LE at 16 kHz.");
        const previous = benchmarkOperationalSnapshot(conn);
        const feedAbort = new AbortController();
        const feedSignal = signal ? AbortSignal.any([signal, feedAbort.signal]) : feedAbort.signal;
        let finish!: () => void, fail!: (error: Error) => void;
        const done = new Promise<void>((resolve, reject) => {
          finish = resolve;
          fail = error => { feedAbort.abort(error); reject(error); };
        });
        const previousOutput = active;
        const current: ActiveBenchmarkTurn = { events: [], audio: [], nativeText: [], finish, fail, hasReply: false,
          releaseEarly: hints?.releaseEarly === true, releasedEarly: false, completed: false, outputBytes: 0, signalSamples: 0 };
        if (hints?.bargeIn) {
          interruptedOutput = previousOutput;
          current.events.push({ type: previousOutput ? "benchmark_barge_in_started" : "benchmark_barge_in_not_observed", at: Date.now() });
        }
        active = current;
        const timeout = setTimeout(() => fail(new Error("Benchmark turn timed out.")), 60000);
        const abort = () => fail(new Error("Benchmark turn aborted."));
        signal?.addEventListener("abort", abort, { once: true });
        try {
          const feed = async () => {
            if (input.text !== undefined) connection.send(JSON.stringify({ type: "text_input", text: input.text }));
            else {
              const audio = Buffer.concat([input.pcm16le, Buffer.alloc(Math.max(1000, cfg.vadSilenceMs + 100) * 32)]);
              for (let offset = 0; offset < audio.length; offset += 640) {
                feedSignal.throwIfAborted();
                connection.send(audio.subarray(offset, offset + 640));
                await delay(20, undefined, { signal: feedSignal });
              }
            }
          };
          await Promise.all([done, feed()]);
          const latest = (type: string) => current.events.findLast(event => event.type === type);
          const trace = latest("trace"), dialogue = latest("dialogue_act");
          const act = DIALOGUE_ACTS.find(act => act === dialogue?.act) ?? null;
          if (!trace || typeof trace.status !== "string") throw new Error("Benchmark turn has no gateway result.");
          if (!current.releasedEarly && options.drainReadback
            && (trace.status === "readback" || trace.status === "readback_again")) {
            const startedAt = Date.now();
            try {
              await options.drainReadback(Buffer.concat(current.audio), feedSignal);
              feedSignal.throwIfAborted();
              connection.send(JSON.stringify({ type: "playback_done" }));
              current.events.push({ type: "benchmark_playback_drained", at: Date.now(), durationMs: Date.now() - startedAt });
            } catch (error) {
              current.events.push({ type: "benchmark_playback_not_drained", at: Date.now() });
              throw error;
            }
          }
          const pending = session.pending;
          return { dialogueAct: act, confidence: typeof dialogue?.confidence === "number" ? dialogue.confidence : null,
            route: typeof dialogue?.route === "string" ? dialogue.route : null, status: trace.status,
            say: String(latest("localized_reply")?.text ?? trace.say ?? ""),
            inputTranscript: current.events.filter(event => event.type === "user_text").map(event => String(event.text ?? "")).join("")
              || input.text || "",
            outputTranscript: current.nativeText.join(""),
            outputPcm24le: Buffer.concat(current.audio), events: current.events,
            proposal: pending ? { action: pending.action.name, machineId: pending.action.machineId ?? undefined,
              machineLabel: pending.action.machineLabel, verification: pending.check } : null,
            writes: benchmarkOperationalChanges(previous, benchmarkOperationalSnapshot(conn)) };
        } catch (error) {
          await close();
          throw error;
        } finally {
          feedAbort.abort();
          clearTimeout(timeout); signal?.removeEventListener("abort", abort);
          if (active === current && (!current.releasedEarly || current.completed)) active = undefined;
        }
      },
    };
  } catch (error) { await close(); throw error; }
}
