/**
 * Second listen: a separate Gemini call hears the saved audio clip again.
 *
 * It sees only the candidate lists (real machines and parts) and never Live's answer, so it is a separate
 * reading of the same audio. Both calls are Gemini, so blind spots can be shared; the read-back is the final
 * safeguard. Whether the second listen reduces wrong actions enough to justify its delay is something we
 * MEASURE (wrong actions with and without it), not assume.
 *
 * Two implementations: GeminiSecondListener (real) and MockSecondListener (tests, benchmarks, offline work).
 */
import { type GoogleGenAI, Type } from "@google/genai";
import type { Config } from "./config.js";
import { makeClient } from "./genai.js";
import { LANGUAGE_NAMES } from "./language.js";
import { now } from "./timing.js";

export interface SecondListenResult {
  intent?: string | null; // Separate semantic reading, not statistically independent or speaker authentication.
  machineId: string | null; // null = did not hear a machine (an abstention, not a disagreement)
  parts: [string, number | null][];
  confidence: number | null;
  latencyMs: number;
  raw: string;
  error: string | null;
  dropped?: string[]; // IDs the model returned that are not real records (should not happen with the enum)
}

/** The value the model gives when it cannot tell. Never a real record ID. */
export const NONE = "none";

export interface Hint {
  machineId?: string | null;
  parts?: [string, number][];
}

export type Options = [string, string][];

export interface SecondListener {
  listen(pcm16k: Buffer, machines: Options, parts: Options, hint: Hint): Promise<SecondListenResult>;
}

export function result(init: Partial<SecondListenResult> = {}): SecondListenResult {
  return { machineId: null, parts: [], confidence: null, latencyMs: 0, raw: "", error: null, ...init };
}

const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** A second listen that is already running. `done` lets the trace say whether it finished before the tool call. */
export interface ListenTask {
  promise: Promise<SecondListenResult>;
  done: boolean;
  startedAt?: number;
}

export function track(p: Promise<SecondListenResult>): ListenTask {
  const t: ListenTask = { promise: Promise.resolve(result()), done: false, startedAt: now() };
  t.promise = p.then(
    (r) => ((t.done = true), r),
    (e) => ((t.done = true), result({ error: errText(e) })), // never an unhandled rejection in the audio path
  );
  return t;
}

export function pcmToWav(pcm: Buffer, rate = 16000): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); // PCM header size
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); // byte rate
  h.writeUInt16LE(2, 32); // block align
  h.writeUInt16LE(16, 34); // bits per sample
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Returns whatever `fn(hint)` says; by default it agrees with the first pass. `delayS` simulates model time. */
export class MockSecondListener implements SecondListener {
  calls = 0;

  constructor(public opts: { delayS?: number; fn?: (hint: Hint) => SecondListenResult } = {}) {}

  async listen(_pcm: Buffer, _m: Options, _p: Options, hint: Hint): Promise<SecondListenResult> {
    this.calls += 1;
    const t = now();
    if (this.opts.delayS) await sleep(this.opts.delayS * 1000);
    const r = this.opts.fn
      ? this.opts.fn(hint)
      : result({ machineId: hint.machineId ?? null, parts: [...(hint.parts ?? [])], confidence: 0.99 });
    r.latencyMs = now() - t;
    return r;
  }
}

const PROMPT = (machines: Options, parts: Options) => `You are checking a short audio clip from a plant technician speaking ${Object.values(LANGUAGE_NAMES).join(", ")} or mixed-language speech.
Decide which machine and which parts (with quantities) the technician is talking about.
Answer ONLY with IDs from the lists below. If you cannot tell, answer "${NONE}". Do not guess.

MACHINES:
${machines.map(([i, n]) => `${i}: ${n}`).join("\n")}

PARTS:
${parts.map(([i, n]) => `${i}: ${n}`).join("\n")}

Also identify the actual requested intent: report_breakdown, request_part, request_lockout, check_stock,
list_work_orders, or "${NONE}". Background discussion or an unclear request is "${NONE}", never a guessed write.
Return JSON: {"intent": the intent, "machine_id": an ID or "${NONE}", "parts": [{"part_id": an ID or "${NONE}", "quantity": integer or null}], "confidence": number between 0 and 1}`;

/**
 * The response schema lists the real IDs as an enum, so the model cannot answer with a record that does not
 * exist (technique #5 in the blueprint). "none" is the only other allowed value.
 */
export function responseSchema(machines: Options, parts: Options) {
  return {
    type: Type.OBJECT,
    properties: {
      intent: { type: Type.STRING, enum: ["report_breakdown", "request_part", "request_lockout", "check_stock", "list_work_orders", NONE] },
      machine_id: { type: Type.STRING, enum: [...machines.map(([i]) => i), NONE] },
      parts: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            part_id: { type: Type.STRING, enum: [...parts.map(([i]) => i), NONE] },
            quantity: { type: Type.INTEGER, nullable: true },
          },
          required: ["part_id"],
        },
      },
      confidence: { type: Type.NUMBER, nullable: true },
    },
    required: ["intent", "machine_id", "parts", "confidence"],
  };
}

type RawAnswer = { intent?: string | null; machine_id?: string | null; parts?: { part_id?: string | null; quantity?: number | null }[]; confidence?: number | null };

/** Keep only real IDs. Anything else (including "none") becomes an abstention, never a value. */
export function parseAnswer(raw: string, machines: Options, parts: Options): Omit<SecondListenResult, "latencyMs" | "error"> {
  const out = JSON.parse(raw) as RawAnswer;
  if (!out || typeof out !== "object" || (out.parts !== undefined && !Array.isArray(out.parts))) throw new Error("Invalid second-listen response.");
  const mOk = new Set(machines.map(([i]) => i));
  const pOk = new Set(parts.map(([i]) => i));
  const dropped: string[] = [];
  const keep = (id: string | null | undefined, ok: Set<string>): string | null => {
    if (!id || id === NONE) return null;
    if (ok.has(id)) return id;
    dropped.push(id);
    return null;
  };
  const machineId = keep(out.machine_id, mOk);
  const ps: [string, number | null][] = [];
  for (const p of out.parts ?? []) {
    const id = keep(p.part_id, pOk);
    if (id) ps.push([id, typeof p.quantity === "number" && Number.isSafeInteger(p.quantity) && p.quantity > 0 ? p.quantity : null]);
  }
  const intents = ["report_breakdown", "request_part", "request_lockout", "check_stock", "list_work_orders"];
  const intent = typeof out.intent === "string" && intents.includes(out.intent) ? out.intent : null;
  const confidence = typeof out.confidence === "number" && Number.isFinite(out.confidence) && out.confidence >= 0 && out.confidence <= 1 ? out.confidence : null;
  return { intent, machineId, parts: ps, confidence, raw, ...(dropped.length ? { dropped } : {}) };
}

export class GeminiSecondListener implements SecondListener {
  private client: GoogleGenAI;

  constructor(private cfg: Config, client?: GoogleGenAI) {
    // AI Studio key from the environment, or Vertex AI with a sign-in. See src/genai.ts.
    this.client = client ?? makeClient(cfg.useVertex ? { ...cfg, vertexLocation: cfg.secondListenLocation } : cfg);
  }

  async listen(pcm16k: Buffer, machines: Options, parts: Options): Promise<SecondListenResult> {
    const t = now();
    const abortSignal = AbortSignal.timeout(Math.max(15000, this.cfg.secondListenTimeoutS * 1000));
    try {
      const contents = [{
        role: "user",
        parts: [
          { inlineData: { data: pcmToWav(pcm16k).toString("base64"), mimeType: "audio/wav" } },
          { text: PROMPT(machines, parts) },
        ],
      }];
      const base = { responseMimeType: "application/json", responseSchema: responseSchema(machines, parts), temperature: 0, abortSignal };
      const budget = this.cfg.secondListenThinkingBudget;
      let resp;
      try {
        resp = await this.client.models.generateContent({
          model: this.cfg.secondListenModel,
          contents,
          config: budget === null ? base : { ...base, thinkingConfig: { thinkingBudget: budget } },
        });
      } catch (e) {
        if (budget === null || abortSignal.aborted) throw e;
        // some models reject a thinking budget: retry once with the model default
        resp = await this.client.models.generateContent({ model: this.cfg.secondListenModel, contents, config: base });
      }
      return result({ ...parseAnswer(resp.text ?? "", machines, parts), latencyMs: now() - t });
    } catch (e) {
      // network, quota, parse: report, never throw into the audio path
      return result({ latencyMs: now() - t, error: errText(e) });
    }
  }
}
