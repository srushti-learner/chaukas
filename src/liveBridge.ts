/**
 * Bridge between one worker's audio stream and one Gemini Live session.
 *
 * Gemini Live understands the speech and PROPOSES actions through function calls. Every call is answered by the
 * Chaukas pipeline; Live is told to say the `say` text word for word. Live never executes anything.
 *
 * STATUS: written against the @google/genai Live API from its docs and type definitions, but NOT yet run against
 * the real service. Day 1 job: run it, then fix whatever the real API does differently (message shapes, model
 * name, tool-call timing). The pipeline underneath is tested.
 *
 * LATENCY notes:
 *   - One persistent WebSocket per worker; audio is forwarded as it arrives (no buffering except the tiny VAD frame).
 *   - The speculative second listen is started from here when the gateway VAD sees the utterance end.
 *   - Per-turn timings are pushed to the client as events and aggregated in /stats.
 */
import {
  EndSensitivity, type GoogleGenAI, type LiveConnectConfig, type LiveServerMessage, Modality, StartSensitivity,
} from "@google/genai";
import type { Config } from "./config.js";
import { makeClient } from "./genai.js";
import { Cancelled, type Chaukas, type Out, type Session, newId } from "./pipeline.js";
import { TurnTrace, now } from "./timing.js";
import { UtteranceBuffer } from "./vad.js";

export const SYSTEM_INSTRUCTION = `You are Chaukas, a voice assistant for plant technicians. The worker may speak Hinglish, Hindi, Marathi or English, in a noisy place.

Rules:
1. For every request, call the matching tool. Pass the machine and part names EXACTLY as the worker said them. Never invent or guess IDs, and never fix a name yourself.
2. You never confirm or perform an action yourself. After a tool returns, say its \`say\` text word for word and nothing else. If \`say\` is empty, stay silent.
3. If the tool result has an \`instruction\`, follow it.
4. When the worker answers a read-back (yes, no, a number, a name, or a correction), call user_reply with their words.
5. Say numbers exactly as the \`say\` text spells them, digit by digit.
6. Keep every spoken reply short.`;

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });
const S = { type: "string" };
const PARTS = { type: "array", items: obj({ part: S, quantity: { type: "integer" } }, ["part", "quantity"]) };

export const TOOLS: [string, string, Record<string, unknown>][] = [
  ["report_breakdown", "Worker reports a machine problem. Optionally includes spare parts needed.",
    obj({ machine: S, issue: S, parts: PARTS }, ["machine", "issue"])],
  ["request_part", "Worker asks for a spare part.", obj({ part: S, quantity: { type: "integer" }, machine: S }, ["part", "quantity"])],
  ["check_stock", "Worker asks how much stock of a part there is.", obj({ part: S }, ["part"])],
  ["list_work_orders", "Worker asks what work orders are open on a machine.", obj({ machine: S }, ["machine"])],
  ["request_lockout", "Worker wants a lockout or other safety-critical step on a machine.", obj({ machine: S }, ["machine"])],
  ["user_reply", "Worker's spoken reply to a read-back: yes, no or a correction. Pass their words.", obj({ text: S }, ["text"])],
];

/** The part of a Live session we use. The real one comes from the SDK; tests pass a fake. */
export interface LiveLike {
  sendRealtimeInput(p: { audio: { data: string; mimeType: string } }): void;
  sendToolResponse(p: { functionResponses: { id?: string; name?: string; response: Record<string, unknown> }[] }): void;
  close(): void;
}

export type ToClient = (kind: "audio" | "event", payload: Buffer | Record<string, unknown>) => void;

/** What the server needs from a bridge. Tests use a fake one. */
export interface Bridge {
  start(): Promise<void>;
  sendAudio(chunk: Buffer): void;
  onPlaybackDone?(): void;
  close(): void;
}

const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const MAX_QUEUED_CHUNKS = 400; // audio that arrives before Live is connected; beyond this we drop, never build delay
const BYTES_PER_MS = 32; // 16 kHz, 16-bit mono
/** Tool results whose `say` is a read-back: its audio must finish playing before a confirm counts. */
const READBACK_STATUSES = new Set(["readback", "readback_again"]);

export class LiveBridge implements Bridge {
  live: LiveLike | null = null;
  readonly calls = new Map<string, { abort: AbortController; done: Promise<void> }>();
  dropped = 0;
  private client: GoogleGenAI | null;
  private vad: UtteranceBuffer;
  private queued: Buffer[] = [];
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private userText = "";
  private awaitingReadbackAudio = false;
  private readbackAudioStarted = false;
  private tToolResponse: number | null = null;
  private tLastAudioIn: number | null = null;

  constructor(
    private cfg: Config,
    private chaukas: Chaukas,
    private session: Session,
    private toClient: ToClient,
    client?: GoogleGenAI | null,
  ) {
    this.client = client === undefined ? makeClient(cfg) : client; // AI Studio key or Vertex sign-in
    this.vad = new UtteranceBuffer(cfg);
  }

  // ------------------------------------------------------------------ config
  liveConfig(): LiveConnectConfig {
    const c: LiveConnectConfig = {
      responseModalities: [Modality.AUDIO],
      systemInstruction: SYSTEM_INSTRUCTION,
      tools: [{ functionDeclarations: TOOLS.map(([name, description, schema]) => ({ name, description, parametersJsonSchema: schema })) }],
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: StartSensitivity[`START_SENSITIVITY_${this.cfg.vadStartSensitivity}`],
          endOfSpeechSensitivity: EndSensitivity[`END_SENSITIVITY_${this.cfg.vadEndSensitivity}`],
          prefixPaddingMs: this.cfg.vadPrefixMs,
          silenceDurationMs: this.cfg.vadSilenceMs,
        },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} }, // lets audio sessions run past the default limit
    };
    if (this.cfg.voice) c.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.cfg.voice } } };
    return c;
  }

  // ------------------------------------------------------------------ run
  async start(): Promise<void> {
    if (!this.client) throw new Error("No Gemini client");
    const session = await this.client.live.connect({
      model: this.cfg.liveModel,
      config: this.liveConfig(),
      callbacks: {
        onmessage: (msg: LiveServerMessage) => {
          // keep Live's messages in order, even though handling one may await
          this.chain = this.chain.then(() => this.onMessage(msg)).catch((e) =>
            this.toClient("event", { type: "error", message: `While handling a Live message: ${errText(e)}` }));
        },
        // Before the session is open, a failure rejects connect() and start() reports it once; after that,
        // errors and closes come only through these callbacks.
        onerror: (e: { message?: string }) => {
          if (this.live) this.toClient("event", { type: "error", message: `Gemini Live error: ${e?.message ?? e}` });
        },
        onclose: (e: { code?: number; reason?: string }) => {
          if (this.closed || !this.live) return;
          // e.g. a wrong model name or an invalid key closes the socket with a reason: show it, do not hide it
          this.toClient("event", { type: "error", message: `Gemini Live closed the connection (code ${e?.code}): ${e?.reason || "no reason given"}` });
        },
      },
    });
    if (this.closed) {
      session.close();
      return;
    }
    this.live = session;
    this.toClient("event", { type: "ready", model: this.cfg.liveModel });
    for (const c of this.queued) this.forward(c);
    this.queued = [];
  }

  sendAudio(chunk: Buffer): void {
    const t = now();
    this.tLastAudioIn = t;
    this.session.lastAudioIn = t;
    const utt = this.vad.feed(chunk);
    if (utt) {
      // The clip is all speech since the last finished request, so a pause mid-sentence does not cut it.
      const clip = this.session.addUtterance(utt, this.cfg.maxClipS);
      // Speculate only on what can be a request: not while a read-back waits for its answer ("haan", a number),
      // and not on a clip too short to hold one. Either way the second listen still runs at the tool call if needed.
      if (this.chaukas.speculativeOk() && !this.session.pending && clip.pcm.length >= this.cfg.minSpeculativeMs * BYTES_PER_MS) {
        clip.task = this.chaukas.startSecondListen(clip.pcm);
      }
    }
    if (!this.live) {
      if (this.queued.length < MAX_QUEUED_CHUNKS) this.queued.push(chunk);
      else this.dropped += 1;
      return;
    }
    this.forward(chunk);
  }

  private forward(chunk: Buffer): void {
    this.live!.sendRealtimeInput({ audio: { data: chunk.toString("base64"), mimeType: "audio/pcm;rate=16000" } });
  }

  close(): void {
    this.closed = true;
    for (const c of this.calls.values()) c.abort.abort();
    try {
      this.live?.close();
    } catch {
      /* already closed */
    }
  }

  // ------------------------------------------------------------------ messages from Live
  async onMessage(msg: LiveServerMessage): Promise<void> {
    const sc = msg.serverContent;
    if (sc) {
      for (const part of sc.modelTurn?.parts ?? []) {
        const data = part.inlineData?.data;
        if (data) this.onAudio(Buffer.from(data, "base64"));
      }
      if (sc.inputTranscription?.text) {
        this.userText += sc.inputTranscription.text;
        this.toClient("event", { type: "user_text", text: sc.inputTranscription.text });
      }
      if (sc.outputTranscription?.text) this.toClient("event", { type: "assistant_text", text: sc.outputTranscription.text });
      if (sc.interrupted) {
        this.chaukas.invalidate(this.session, "interrupted_during_readback");
        this.awaitingReadbackAudio = this.readbackAudioStarted = false;
        this.toClient("event", { type: "interrupted" });
        this.sendCard();
      }
      if (sc.turnComplete) {
        this.userText = "";
        this.toClient("event", { type: "turn_complete" });
      }
    }
    for (const fc of msg.toolCall?.functionCalls ?? []) this.startCall(fc.id ?? newId(), fc.name ?? "", fc.args ?? {});
    const cancelled = msg.toolCallCancellation?.ids ?? [];
    if (cancelled.length) {
      for (const id of cancelled) {
        const c = this.calls.get(id);
        if (c) {
          c.abort.abort();
          this.calls.delete(id);
        }
      }
      this.chaukas.invalidate(this.session, "tool_call_cancelled");
      this.sendCard();
    }
    const vs = msg.voiceActivityDetectionSignal ?? msg.voiceActivity;
    if (vs) this.toClient("event", { type: "live_vad", raw: JSON.stringify(vs) }); // Day 1: does Live report speech start/end?
    if (msg.goAway) this.toClient("event", { type: "go_away", raw: JSON.stringify(msg.goAway) });
  }

  private onAudio(data: Buffer): void {
    if (this.awaitingReadbackAudio) {
      this.awaitingReadbackAudio = false;
      this.readbackAudioStarted = true;
    }
    if (this.tToolResponse !== null) {
      const ms = now() - this.tToolResponse;
      this.tToolResponse = null;
      this.chaukas.stats.record("tool_response_to_first_audio", ms);
      this.toClient("event", { type: "latency", name: "tool_response_to_first_audio", ms: Math.round(ms * 10) / 10 });
    }
    this.toClient("audio", data);
  }

  private startCall(id: string, name: string, args: Record<string, unknown>): void {
    const abort = new AbortController();
    const done = this.handleCall(id, name, args, abort.signal).finally(() => {
      if (this.calls.get(id)?.abort === abort) this.calls.delete(id);
    });
    this.calls.set(id, { abort, done });
  }

  private async handleCall(id: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const tRecv = now();
    const trace = new TurnTrace(newId(), name);
    if (this.tLastAudioIn !== null) {
      // Time since we last forwarded audio: end-of-speech wait plus Live's own time to emit the call.
      const ms = tRecv - this.tLastAudioIn;
      trace.notes.since_last_audio_in_ms = Math.round(ms * 10) / 10;
      this.chaukas.stats.record("since_last_audio_to_tool_call", ms);
    }
    let out: Out;
    try {
      out = name === "user_reply"
        ? await this.chaukas.handleReply(this.session, (typeof args.text === "string" && args.text) || this.userText)
        : await this.chaukas.propose(this.session, name, args, trace, signal);
    } catch (e) {
      if (e instanceof Cancelled || signal.aborted) return; // Live cancelled the call (the worker spoke again): send nothing
      out = { status: "error", say: "Sorry, something went wrong. Please say that again." };
      this.toClient("event", { type: "error", message: `Tool ${name} failed: ${errText(e)}` });
    }
    if (signal.aborted || !this.live) return;
    const response: Record<string, unknown> = {};
    for (const k of ["status", "say", "instruction"]) if (k in out) response[k] = out[k];
    if (READBACK_STATUSES.has(out.status)) {
      this.awaitingReadbackAudio = true;
      this.readbackAudioStarted = false;
    }
    this.tToolResponse = now();
    this.live.sendToolResponse({ functionResponses: [{ id, name, response }] });
    this.toClient("event", { type: "trace", call: name, status: out.status, say: out.say, trace: out.trace });
    this.sendCard();
  }

  /** The order card follows the pending action: shown while it waits for a confirm, cleared when it ends. */
  private sendCard(): void {
    this.toClient("event", { type: "order", card: this.chaukas.card(this.session) });
  }

  // ------------------------------------------------------------------ from the browser
  /** Browser says its audio queue drained after a model turn. Counts only if read-back audio actually played. */
  onPlaybackDone(): void {
    if (this.readbackAudioStarted) {
      this.readbackAudioStarted = false;
      this.chaukas.onPlaybackDone(this.session);
    }
  }
}
