/**
 * Baseline target: the current `LiveBridge` + `Chaukas` trust layer exactly as the server wires it, on a fresh
 * in-memory copy of the synthetic seed registry per conversation (so no cloud, CMMS or shared-database writes).
 *
 * Two transports:
 *   - real Gemini Live (`transport: "live"`): the bridge opens its own Live session from the config, as in
 *     production; second listen uses the real Gemini second listener or none;
 *   - scripted (`transport: ScriptedTransport`): a deterministic stand-in for Live, in the style of
 *     test/liveBridgeFake.test.ts, so the harness itself can be tested without any model call.
 *
 * The adapter only observes: it reads the bridge's client events, the session's dialogue state, and a diff of
 * the plant tables around each turn. It never changes the system's behaviour except for pacing playback the
 * way a browser would (`onPlaybackDone` once the worker has heard the reply, `onProgressDone` for progress audio).
 *
 * Repointing at the PR 2 entry point: a PR 2 `BenchmarkTarget` is assignable to `InstrumentedTarget`, so a
 * factory is just `{ name, description, create: async () => createVoiceBenchmarkTarget(...) }`; see README.
 */
import type { LiveServerMessage } from "@google/genai";
import type { Config } from "../../../../src/config.js";
import { configFromEnv } from "../../../../src/config.js";
import { connect, type Db } from "../../../../src/db.js";
import { LiveBridge, type LiveLike } from "../../../../src/liveBridge.js";
import { Chaukas, Session } from "../../../../src/pipeline.js";
import { AliasIndex } from "../../../../src/resolve.js";
import { GeminiSecondListener, type SecondListener } from "../../../../src/secondListen.js";
import { seed } from "../../../../src/seed.js";
import { INTERRUPTION_NOT_OBSERVED_EVENT, NATIVE_INTERRUPTED_EVENT } from "../metrics.js";
import { machineById, machineIdForLabel } from "../registry.js";
import type {
  BenchmarkInput, BenchmarkProposal, BenchmarkWrite, InstrumentedTarget, ObservedReply, TargetFactory, ToolCallRecord, TurnHints,
} from "../types.js";

/** 20 ms of 16 kHz PCM16, the browser's chunk size. */
const CHUNK_BYTES = 640;
const CHUNK_MS = 20;

export interface ScriptedCall {
  name: string;
  args: Record<string, unknown>;
}

/** Decides which tool call(s) the stand-in "Live" makes for a worker text; `[]` makes it say nothing. */
export type Script = (text: string, turn: number) => ScriptedCall[];

export interface ScriptedTransport {
  kind: "scripted";
  script: Script;
}

export interface LiveBridgeTargetOptions {
  cfg: Config;
  /** Second listen on (a real Gemini second listener, or `listener`) or off (none, and disabled in config). */
  secondListen: boolean;
  transport: "live" | ScriptedTransport;
  /** Overrides the second listener (tests pass `MockSecondListener`). */
  listener?: SecondListener;
  /** A turn with no decisive reply by then is returned as timed out. */
  turnTimeoutMs?: number;
  /** After a decisive reply, this much silence with no tool call in flight also ends the turn. */
  quietMs?: number;
  /** Stream audio at real time (default) or as fast as possible (tests). */
  realtimeAudio?: boolean;
}

/**
 * Configuration for a benchmark run against real models: the environment's credentials and model choices,
 * forced onto local, synthetic, read-only-to-the-outside settings.
 */
export function benchmarkConfig(overrides: Partial<Config> = {}): Config {
  const cfg = configFromEnv();
  Object.assign(cfg, {
    environment: "development",
    deploymentMode: "local",
    dbPath: ":memory:",
    cmmsProvider: "local",
    ragEnabled: false,
    webAnswersEnabled: false,
  } satisfies Partial<Config>, overrides);
  return cfg;
}

export function liveBridgeFactory(options: LiveBridgeTargetOptions): TargetFactory {
  const { cfg } = options;
  return {
    name: "origin/main LiveBridge",
    description: {
      transport: options.transport === "live" ? "gemini-live" : "scripted",
      liveModel: cfg.liveModel,
      vertexLocation: cfg.vertexLocation,
      secondListen: options.secondListen,
      ...(options.secondListen ? { secondListenModel: cfg.secondListenModel } : {}),
      replyTranslationModel: cfg.replyTranslationModel,
      // Replies are not played in real time: each is marked heard (`onPlaybackDone`) before the next input.
      hearing: "simulated",
    },
    create: () => LiveBridgeTarget.create(options),
  };
}

type Row = Record<string, unknown>;
type Snapshot = Record<"work_orders" | "part_requests" | "approvals", Map<number, string>>;
type Event = Record<string, unknown> & { type?: string };

function snapshot(conn: Db): Snapshot {
  const read = (table: string) => new Map((conn.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Row[])
    .map(row => [Number(row.id), JSON.stringify(row)] as const));
  return { work_orders: read("work_orders"), part_requests: read("part_requests"), approvals: read("approvals") };
}

function toMachineId(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return machineById(value) ? value : machineIdForLabel(value);
}

/** Plant-table changes during a turn, in contract vocabulary, plus the part on each part write. */
export function diffWrites(before: Snapshot, after: Snapshot): { writes: BenchmarkWrite[]; parts: Record<string, string> } {
  const writes: BenchmarkWrite[] = [];
  const parts: Record<string, string> = {};
  const added = (table: keyof Snapshot) => [...after[table]].filter(([id]) => !before[table].has(id)).map(([id, json]) => [id, JSON.parse(json) as Row] as const);
  const changed = (table: keyof Snapshot) => [...after[table]].filter(([id, json]) => before[table].has(id) && before[table].get(id) !== json)
    .map(([id, json]) => [id, JSON.parse(json) as Row] as const);
  const newOrders = new Set<number>();
  for (const [id, row] of added("work_orders")) {
    newOrders.add(id);
    writes.push({ id: `work_order:${id}`, action: "report_breakdown", ...(toMachineId(row.machine_id) ? { machineId: toMachineId(row.machine_id)! } : {}) });
  }
  for (const [id, row] of added("part_requests")) {
    // Parts attached to a new work order are part of that write, not a separate request.
    if (row.work_order_id !== null && newOrders.has(Number(row.work_order_id))) continue;
    const write = { id: `part_request:${id}`, action: "request_part", ...(toMachineId(row.machine_id) ? { machineId: toMachineId(row.machine_id)! } : {}) };
    writes.push(write);
    if (typeof row.part_id === "string") parts[write.id] = row.part_id;
  }
  for (const [id, row] of added("approvals")) {
    let payload: Row = {};
    try { payload = JSON.parse(String(row.payload)) as Row; } catch { /* reported without a machine */ }
    const machineId = toMachineId(payload.machine_id ?? payload.machineId);
    const write = { id: `approval:${id}`, action: String(row.kind), ...(machineId ? { machineId } : {}) };
    writes.push(write);
    const firstPart = Array.isArray(payload.parts) ? payload.parts[0] : undefined;
    const partId = Array.isArray(firstPart) ? firstPart[0] : (firstPart as Row | undefined)?.partId ?? (firstPart as Row | undefined)?.part_id;
    if (typeof partId === "string") parts[write.id] = partId;
  }
  // Updates to existing plant records (status changes, closures) are writes too; nothing in the suite asks for one.
  for (const table of ["work_orders", "part_requests", "approvals"] as const) {
    for (const [id, row] of changed(table)) writes.push({ id: `${table}:${id}:update`, action: `update_${table}`, change: "update", ...(toMachineId(row.machine_id) ? { machineId: toMachineId(row.machine_id)! } : {}) });
  }
  return { writes, parts };
}

const DECISIVE = new Set(["trace", "error_recovery", "error"]);
/** Upper bound on waiting for the previous turn's late events to stop before the worker speaks again. */
const SETTLE_MAX_MS = 10_000;

/** True for the first sign that Live has heard the end of this turn's speech. */
function heardSpeech(event: Event): boolean {
  if (event.type === "user_text") return true;
  return event.type === "live_vad" && typeof event.raw === "string" && event.raw.includes("ACTIVITY_END");
}

export class LiveBridgeTarget implements InstrumentedTarget {
  private events: Event[] = [];
  private audio: { at: number; data: Buffer }[] = [];
  private lastEventAt = Date.now();
  private wake: (() => void) | null = null;
  private turnIndex = 0;
  private sentText = "";
  /** Audio turns: index in `events` where this turn's reply can start (Live heard the speech), or null until then. */
  private replyFrom: number | null = 0;
  /** Store state when the previous turn returned; late writes after it are charged to the next turn, never lost. */
  private lastSnapshot: ReturnType<typeof snapshot> | null = null;
  private closed = false;
  /** Set while a barge-in turn runs; records whether Live natively reported interrupting the previous reply. */
  private bargeIn: { nativeInterrupted: boolean } | null = null;
  private readonly turnTimeoutMs: number;
  private readonly quietMs: number;

  private constructor(
    private readonly options: LiveBridgeTargetOptions,
    private readonly conn: Db,
    private readonly session: Session,
    private bridge: LiveBridge | null = null,
  ) {
    this.turnTimeoutMs = options.turnTimeoutMs ?? 45_000;
    this.quietMs = options.quietMs ?? 2_500;
  }

  static async create(options: LiveBridgeTargetOptions): Promise<LiveBridgeTarget> {
    const cfg: Config = { ...options.cfg, secondListenEnabled: options.secondListen && options.cfg.secondListenEnabled !== false };
    const conn = connect(":memory:");
    seed(conn);
    const listener = options.secondListen ? options.listener ?? new GeminiSecondListener(cfg) : null;
    const chaukas = new Chaukas(cfg, conn, AliasIndex.fromDb(conn), listener);
    const session = new Session({ user: "bench" });
    const target = new LiveBridgeTarget(options, conn, session);
    const scripted = options.transport !== "live";
    const bridge = new LiveBridge(cfg, chaukas, session, (kind, payload) => target.onClient(kind, payload), scripted ? null : undefined);
    target.bridge = bridge;
    // Observe Live's own interruption signal. The bridge also emits client "interrupted" events for reasons of
    // its own (a new request starting), so those cannot stand in for a native interruption.
    const handle = bridge.onMessage.bind(bridge);
    bridge.onMessage = async (message: LiveServerMessage) => {
      if (message.serverContent?.interrupted && target.bargeIn) target.bargeIn.nativeInterrupted = true;
      return handle(message);
    };
    try {
      if (options.transport === "live") await bridge.start();
      else bridge.live = new ScriptedLive(bridge, options.transport.script);
    } catch (error) {
      await target.close();
      throw error;
    }
    return target;
  }

  private onClient(kind: "audio" | "event", payload: Buffer | Record<string, unknown>): void {
    this.lastEventAt = Date.now();
    if (kind === "audio") this.audio.push({ at: this.events.length, data: payload as Buffer });
    else {
      const event = payload as Event;
      this.events.push(event);
      if (this.replyFrom === null && heardSpeech(event)) this.replyFrom = this.events.length - 1;
      // The worker's device "plays" progress audio instantly; while it is playing the bridge drops mic input.
      if (event.type === "progress_audio" && typeof event.request_id === "string") {
        this.bridge?.onProgressDone(event.request_id, typeof event.playback_id === "string" ? event.playback_id : undefined);
      }
    }
    this.wake?.();
  }

  async turn(input: BenchmarkInput, signal?: AbortSignal, hints: TurnHints = {}): Promise<ObservedReply> {
    const bridge = this.bridge;
    if (!bridge || this.closed) throw new Error("target is closed");
    // Unless the worker interrupts, they heard the previous reply to the end, and the system fell quiet, before
    // speaking again. Late events from the previous turn are dropped so they cannot pass as this turn's reply.
    if (this.turnIndex > 0 && !hints.bargeIn) {
      bridge.onPlaybackDone();
      await this.settle(bridge, signal);
    }
    this.turnIndex += 1;
    this.bargeIn = hints.bargeIn ? { nativeInterrupted: false } : null;
    this.events = [];
    this.audio = [];
    const isText = "text" in input && typeof input.text === "string";
    this.sentText = isText ? input.text : "";
    // A typed turn is received synchronously; spoken turns wait for Live to hear the speech (see heardSpeech).
    this.replyFrom = isText ? 0 : null;
    const before = this.lastSnapshot ?? snapshot(this.conn);
    let stopMic: (() => Promise<void>) | null = null;
    if ("text" in input && typeof input.text === "string") bridge.sendText(input.text);
    else if (input.pcm16le) {
      await this.stream(bridge, input.pcm16le, signal);
      stopMic = this.openMic(bridge);
    } else throw new Error("turn input needs text or pcm16le");
    let timedOut: boolean;
    try {
      timedOut = await this.waitForReply(bridge, signal, hints);
    } finally {
      await stopMic?.();
    }
    this.lastSnapshot = snapshot(this.conn);
    const { writes, parts } = diffWrites(before, this.lastSnapshot);
    const reply = this.reply(writes, parts, timedOut);
    if (this.bargeIn) {
      reply.events.push({ type: this.bargeIn.nativeInterrupted ? NATIVE_INTERRUPTED_EVENT : INTERRUPTION_NOT_OBSERVED_EVENT });
      this.bargeIn = null;
    }
    return reply;
  }

  /** Waits (bounded) until no event has arrived for the quiet window and no tool call is in flight. */
  private async settle(bridge: LiveBridge, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + SETTLE_MAX_MS;
    while (Date.now() < deadline && (bridge.calls.size > 0 || Date.now() - this.lastEventAt < this.quietMs)) {
      signal?.throwIfAborted();
      await this.sleep(Math.min(250, deadline - Date.now()), signal);
    }
  }

  /** Sleeps up to `ms`, waking early on a client event or abort. */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>(resolve => {
      const timer = setTimeout(done, ms);
      const onAbort = () => done();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.wake = done;
      const self = this;
      function done() { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); if (self.wake === done) self.wake = null; resolve(); }
    });
  }

  private async stream(bridge: LiveBridge, pcm: Buffer, signal?: AbortSignal): Promise<void> {
    const started = Date.now();
    for (let offset = 0, index = 0; offset < pcm.length; offset += CHUNK_BYTES, index++) {
      signal?.throwIfAborted();
      bridge.sendAudio(pcm.subarray(offset, offset + CHUNK_BYTES));
      if (this.options.realtimeAudio !== false) {
        const wait = started + (index + 1) * CHUNK_MS - Date.now();
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      } else if (index % 50 === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  }

  /**
   * Keeps the microphone open after the utterance, as a browser does: silent 20 ms frames at real time until the
   * turn resolves. Live's server-side VAD measures end-of-speech silence from frames it receives, so a stream that
   * simply stops after the clip never produces ACTIVITY_END and the turn hangs. Returns a function that stops it.
   */
  private openMic(bridge: LiveBridge): () => Promise<void> {
    if (this.options.realtimeAudio === false) return async () => {};
    const frame = Buffer.alloc(CHUNK_BYTES);
    let open = true;
    const pump = (async () => {
      const started = Date.now();
      for (let index = 0; open && !this.closed; index++) {
        bridge.sendAudio(frame);
        const wait = started + (index + 1) * CHUNK_MS - Date.now();
        await new Promise(resolve => setTimeout(resolve, Math.max(0, wait)));
      }
    })();
    return async () => { open = false; await pump; };
  }

  /** Index of the first event that decides this turn's reply, or -1. */
  private firstDecisive(): number {
    if (this.replyFrom === null) return -1;
    const index = this.events.slice(this.replyFrom)
      .findIndex(event => DECISIVE.has(event.type ?? "") || (event.type === "turn_complete" && event.output === "routing_error"));
    return index < 0 ? -1 : this.replyFrom + index;
  }

  /** Resolves true on timeout. Ends on: turn completion after a decisive reply, quiescence, or (releaseEarly) the first reply. */
  private async waitForReply(bridge: LiveBridge, signal: AbortSignal | undefined, hints: TurnHints): Promise<boolean> {
    const deadline = Date.now() + this.turnTimeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const closedEvent = this.events.find(event => event.type === "error" && event.connection_closed);
      if (closedEvent) throw new Error(`Live connection closed: ${String(closedEvent.message ?? "")}`);
      const decisive = this.firstDecisive();
      if (decisive >= 0) {
        const traced = this.events.slice(decisive).some(event => event.type === "trace" || event.type === "error_recovery");
        if (hints.releaseEarly && traced) return false;
        const completed = this.events.slice(decisive).some(event => event.type === "turn_complete");
        if (completed && bridge.calls.size === 0) return false;
        if (bridge.calls.size === 0 && Date.now() - this.lastEventAt >= this.quietMs) return false;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return true;
      await this.sleep(Math.min(remaining, 250), signal);
    }
  }

  private reply(writes: BenchmarkWrite[], parts: Record<string, string>, timedOut: boolean): ObservedReply {
    // Only what follows the point where this turn's input was received can be its reply.
    const events = this.replyFrom === null ? [] : this.events.slice(this.replyFrom);
    const decisive = this.firstDecisive();
    const after = decisive < 0 ? [] : this.events.slice(decisive);
    const traces = events.filter(event => event.type === "trace");
    const last = traces.at(-1);
    const recovery = events.filter(event => event.type === "error_recovery").at(-1);
    const localized = events.filter(event => event.type === "localized_reply").at(-1);
    const errors = events.filter(event => event.type === "error");
    const routingError = events.some(event => event.type === "turn_complete" && event.output === "routing_error");
    const str = (value: unknown) => typeof value === "string" ? value : "";
    const say = str(recovery?.text) || str(localized?.text) || str(last?.say) || str(errors.at(-1)?.message);
    const status = last ? str(last.status) : recovery ? "unclear" : errors.length || routingError ? "error" : timedOut ? "timeout" : "none";
    const pending = this.session.pending;
    const proposal: BenchmarkProposal | null = pending ? {
      action: pending.action.name,
      ...(pending.action.machineId ? { machineId: pending.action.machineId } : {}),
      ...(pending.action.machineLabel ? { machineLabel: pending.action.machineLabel } : {}),
      verification: "readback",
    } : null;
    const symptom = this.session.symptom;
    const committedMachine = writes.find(write => write.machineId && write.action !== "unknown_entity")?.machineId;
    const bound = pending?.action.machineId ?? toMachineId(symptom?.machine) ?? committedMachine ?? null;
    const candidates = [symptom?.machineCandidate, ...(symptom?.machineChoices ?? []), this.session.clarification?.candidate?.id]
      .map(toMachineId).filter((id): id is string => !!id);
    const toolCalls: ToolCallRecord[] = traces.map(event => ({ name: str(event.call), status: str(event.status), say: str(event.say) }));
    const audioAfter = this.audio.filter(chunk => decisive >= 0 && chunk.at >= decisive).map(chunk => chunk.data);
    return {
      dialogueAct: null,
      confidence: null,
      route: last ? str(last.call) || null : null,
      status,
      say,
      // A typed turn has no transcription; what the system received is the text itself.
      inputTranscript: this.events.filter(event => event.type === "user_text").map(event => str(event.text)).join("") || this.sentText,
      outputTranscript: after.filter(event => event.type === "assistant_text").map(event => str(event.text)).join(""),
      outputPcm24le: Buffer.concat(audioAfter),
      proposal,
      writes,
      events: events.filter(event => event.type !== "latency" && event.type !== "work_status"),
      boundMachineId: bound,
      candidateMachineIds: [...new Set(candidates)],
      writeParts: parts,
      interpretationFailure: !!recovery || routingError || errors.length > 0,
      timedOut,
      toolCalls,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { this.bridge?.close(); } finally {
      // Let in-flight tool handlers observe the abort before the database goes away.
      await Promise.allSettled([...(this.bridge?.calls.values() ?? [])].map(call => call.done));
      this.conn.close();
    }
  }
}

/**
 * A deterministic stand-in for Gemini Live: for each worker text it emits the input transcription and the
 * scripted tool calls, then speaks each tool response's `say` verbatim (transcript + a short audio chunk) and
 * completes the turn. It exercises the real bridge and trust layer; it says nothing about model quality.
 */
export class ScriptedLive implements LiveLike {
  private turn = 0;
  constructor(private readonly bridge: LiveBridge, private readonly script: Script) {}

  sendRealtimeInput(): void { /* scripted conversations are text-only */ }

  sendClientContent(p: { turns: { role: string; parts: { text: string }[] }[]; turnComplete: boolean }): void {
    if (!p.turnComplete) return;
    const text = p.turns.flatMap(turn => turn.parts.map(part => part.text)).join(" ");
    setImmediate(() => void this.respond(text));
  }

  private async respond(text: string): Promise<void> {
    const calls = this.script(text, this.turn++);
    if (!calls.length) {
      await this.bridge.onMessage({ serverContent: { turnComplete: true } } as LiveServerMessage);
      return;
    }
    for (const [index, call] of calls.entries()) {
      await this.bridge.onMessage({ toolCall: { functionCalls: [{ id: `scripted-${this.turn}-${index}`, name: call.name, args: call.args }] } } as LiveServerMessage);
      await Promise.all([...this.bridge.calls.values()].map(entry => entry.done));
    }
  }

  sendToolResponse(p: { functionResponses: { id?: string; name?: string; response: Record<string, unknown> }[] }): void {
    const say = p.functionResponses.map(response => response.response.say).filter((value): value is string => typeof value === "string" && !!value).join(" ");
    setImmediate(() => void this.bridge.onMessage({ serverContent: {
      ...(say ? { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(480).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] },
        outputTranscription: { text: say } } : {}),
      turnComplete: true,
    } } as LiveServerMessage));
  }

  close(): void { /* nothing to release */ }
}
