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
import { type GoogleGenAI, Type, ThinkingLevel } from "@google/genai";
import type { Config } from "./config.js";
import { makeClient } from "./genai.js";
import { LANGUAGE_NAMES } from "./language.js";
import { now } from "./timing.js";
import { generateContent } from "./modelUsage.js";
import { reportQualifiers } from "./faultConversation.js";

export interface SecondListenResult {
  intent?: string | null; // Separate semantic reading, not statistically independent or speaker authentication.
  issue?: string | null;
  transcript?: string | null;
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
  confirmation?: boolean;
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

Also identify the actual requested intent: report_breakdown, request_part, request_lockout, add_ticket_note, set_ticket_status, set_ticket_priority, assign_technician, update_pm_schedule, reserve_parts, consume_parts, check_stock,
list_work_orders, or "${NONE}". Background discussion or an unclear request is "${NONE}", never a guessed write.
For report_breakdown, return issue as the actual fault words in the original language, retaining negation and every actually spoken synthetic/demo/microphone/test qualifier. These qualifiers are part of the issue, not equipment names. Never add them from asset labels or background/navigation speech.
Never add a component, fault, or interpretation. For other intents use null. add_ticket_note means an explicit request to append a reported note to an exact ticket ID, never a request NOT to add it or merely a discussion of notes.
Return transcript as the verbatim words of the WHOLE clip in the original language, including negation,
cancellation, background discussion and status questions. Never shorten it to just a machine name.
Return JSON: {"intent": the intent, "issue": fault words or null, "transcript": whole clip words or null, "machine_id": an ID or "${NONE}", "parts": [{"part_id": an ID or "${NONE}", "quantity": integer or null}], "confidence": number between 0 and 1}`;

/**
 * The response schema lists the real IDs as an enum, so the model cannot answer with a record that does not
 * exist (technique #5 in the blueprint). "none" is the only other allowed value.
 */
export function responseSchema(machines: Options, parts: Options) {
  return {
    type: Type.OBJECT,
    properties: {
      intent: { type: Type.STRING, enum: ["report_breakdown", "request_part", "request_lockout", "add_ticket_note", "set_ticket_status", "set_ticket_priority", "assign_technician", "update_pm_schedule", "reserve_parts", "consume_parts", "check_stock", "list_work_orders", NONE] },
      issue: { type: Type.STRING, nullable: true },
      transcript: { type: Type.STRING, nullable: true },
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
    required: ["intent", "issue", "transcript", "machine_id", "parts", "confidence"],
  };
}

type RawAnswer = { intent?: string | null; issue?: string | null; transcript?: string | null; machine_id?: string | null; parts?: { part_id?: string | null; quantity?: number | null }[]; confidence?: number | null };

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
  const intents = ["report_breakdown", "request_part", "request_lockout", "add_ticket_note", "set_ticket_status", "set_ticket_priority", "assign_technician", "update_pm_schedule", "reserve_parts", "consume_parts", "check_stock", "list_work_orders"];
  const intent = typeof out.intent === "string" && intents.includes(out.intent) ? out.intent : null;
  const confidence = typeof out.confidence === "number" && Number.isFinite(out.confidence) && out.confidence >= 0 && out.confidence <= 1 ? out.confidence : null;
  const issue = typeof out.issue === "string" && out.issue.trim() && out.issue.length <= 1000 ? out.issue.trim() : null;
  const transcript = typeof out.transcript === "string" && out.transcript.trim() && out.transcript.length <= 3000 ? out.transcript.trim() : null;
  return { intent, issue, transcript, machineId, parts: ps, confidence, raw, ...(dropped.length ? { dropped } : {}) };
}

export function faultMismatch(first: string, second: string | null): boolean {
  if (!second) return true;
  const negative = (value: string) => /(?:^|[\s,.;!?।])(?:no|not|never|nahi|nahin|नहीं|नही|नाही|ना)(?=[\s,.;!?।]|$)/iu.test(value);
  return reportQualifiers(first).join(",") !== reportQualifiers(second).join(",")
    || negative(first) !== negative(second) || faultTags(first).join(",") !== faultTags(second).join(",")
    || faultComponents(first).join(",") !== faultComponents(second).join(",");
}

// Meaning families, not exact words: workers and the second listen paraphrase the same fault
// ("ऑयल टपक रहा" / "oil leak ho raha"), so each family covers Hindi, Hinglish and English forms.
const FAULT_FAMILIES = [
  /\bleak|\bdrip|\btapak|\btapk|\brisa|\bchu (?:raha|rahi)|लीक|रिसाव|रिस रह|गळ|टपक|चू रह|बह रह/iu,
  /\bnoise|\bsound|\bknock|\brattl|\ba?awaa?z|\bshor\b|\bkhat ?khat|\bkhad ?khad|\bghar ?ghar|आवाज|आवाज़|शोर|खटखट|खट-खट|खड़खड़|घरघर/iu,
  /overheat|\bhot\b|\bheat|\bgara?m\b|गरम|गर्म/iu,
  /vibrat|\bkamp|\bhil (?:raha|rahi)|कंपन|कांप|हिल रह/iu,
  /stopp|\bstop\b|not working|not running|\bband (?:ho|hai|pad)|\bkaam nahi|\bchal nahi|बंद|काम नहीं|चल नहीं/iu,
];
const FAULT_COMPONENTS = [
  /\bvalve\b|वाल्व|वल्व|वॉल्व/iu, /\bbearing\b|बेयरिंग|बियरिंग/iu, /\bmotor\b|मोटर/iu,
  /\bpump\b|पंप/iu, /\boil\b|\btel\b|तेल|ऑयल|आयल|ऑइल|आइल/iu, /\bwater\b|\b(?:pani|paani)\b|पानी|पाणी/iu,
];
const faultTags = (value: string) => FAULT_FAMILIES.flatMap((pattern, index) => pattern.test(value) ? [index] : []);
const faultComponents = (value: string) => FAULT_COMPONENTS.flatMap((pattern, index) => pattern.test(value) ? [index] : []);
const OTHER_FAULT = /smok|\bdh(?:u|oo)a|धुआ|धुँआ|धूर|\bfire\b|\baag\b|आग|spark|चिंगारी|burn|जल रह|smell|\bbadbu|बदबू|गंध|crack|टूट|broke/iu;

/** Whether a second hearing restates any fault at all; "raise a ticket for the engineer" refers to the fault already discussed. */
export function describesFault(value: string | null | undefined): boolean {
  return !!value && (faultTags(value).length > 0 || faultComponents(value).length > 0 || OTHER_FAULT.test(value));
}

/**
 * Audio models can invent a whole request for a near-silent clip (a 0.3 s "हां" came back as a three-line part
 * order). Nobody speaks more than about six words a second, so a longer transcript is not a hearing of this
 * clip and must not be used as evidence either way.
 */
export function plausibleTranscript(transcript: string | null | undefined, seconds: number): boolean {
  if (!transcript) return true;
  return transcript.split(/\s+/u).filter(Boolean).length <= Math.ceil(seconds * 6) + 3;
}

export class GeminiSecondListener implements SecondListener {
  private client: GoogleGenAI;
  private audioThinkingBudgetRejected = false;
  private pricingLocation?: string;

  constructor(private cfg: Config, client?: GoogleGenAI) {
    // AI Studio key from the environment, or Vertex AI with a sign-in. See src/genai.ts.
    this.client = client ?? makeClient(cfg.useVertex ? { ...cfg, vertexLocation: cfg.secondListenLocation } : cfg);
    this.pricingLocation = client ? undefined : cfg.secondListenLocation;
  }

  async listen(pcm16k: Buffer, machines: Options, parts: Options, hint: Hint = {}): Promise<SecondListenResult> {
    const t = now();
    const abortSignal = AbortSignal.timeout(Math.max(15000, this.cfg.secondListenTimeoutS * 1000));
    try {
      const contents = [{
        role: "user",
        parts: [
          { inlineData: { data: pcmToWav(pcm16k).toString("base64"), mimeType: "audio/wav" } },
          { text: PROMPT(machines, parts) + (hint.confirmation
            ? "\nThis is a reply after readback, not a new request. Transcribe every word, including negation and other speakers. Do not infer approval from equipment mention, background discussion or overlapping speech." : "") },
        ],
      }];
      const base = { responseMimeType: "application/json", responseSchema: responseSchema(machines, parts), temperature: 0, abortSignal };
      const fallback = this.cfg.secondListenModel === "gemini-3.5-flash"
        ? { ...base, thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } } : base;
      const budget = this.audioThinkingBudgetRejected ? null : this.cfg.secondListenThinkingBudget;
      let resp;
      try {
        resp = await generateContent(this.client, {
          model: this.cfg.secondListenModel,
          contents,
          config: budget === null ? (this.audioThinkingBudgetRejected ? fallback : base)
            : { ...base, thinkingConfig: { thinkingBudget: budget } },
        }, hint.confirmation ? "confirmation_second_listen" : "second_listen", this.pricingLocation);
      } catch (e) {
        if (budget === null || abortSignal.aborted || !/thinking[ _]?budget is not supported/iu.test(errText(e))) throw e;
        this.audioThinkingBudgetRejected = true;
        // Cache only an observed compatibility rejection, never retry quota/network failures.
        resp = await generateContent(this.client, { model: this.cfg.secondListenModel, contents, config: fallback }, "second_listen_retry", this.pricingLocation);
      }
      const answer = parseAnswer(resp.text ?? "", machines, parts);
      if (!plausibleTranscript(answer.transcript, pcm16k.length / 32000))
        return result({ error: "implausible_transcript", raw: answer.raw, latencyMs: now() - t });
      return result({ ...answer, latencyMs: now() - t });
    } catch (e) {
      // network, quota, parse: report, never throw into the audio path
      return result({ latencyMs: now() - t, error: errText(e) });
    }
  }
}
