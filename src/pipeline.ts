/**
 * The Chaukas trust layer: Gemini proposes, this decides.
 *
 * Flow for a write:  propose -> resolve IDs -> second listen -> risk tier -> read-back -> (worker confirm) -> execute.
 * Flow for a read:   propose -> resolve IDs -> answer straight from the data. No second listen, no read-back.
 *
 * LATENCY notes (see docs/LATENCY.md):
 *   - Local/default resolution is in memory; MaintainX reads and final writes include bounded network calls.
 *   - The second listen can be STARTED early (when the gateway's light VAD sees the utterance end) so it runs in
 *     parallel with Live; propose() only waits for whatever time is left.
 *   - The function response to Live is returned the moment the read-back text exists.
 */
import { randomBytes } from "node:crypto";
import { type Action, canonical, newAction } from "./actions.js";
import { Audit } from "./audit.js";
import type { Config } from "./config.js";
import { classifyReply } from "./confirm.js";
import type { Language } from "./language.js";
import { type Db, dataVersion } from "./db.js";
import { Executor, type OperationalExecutor } from "./executor.js";
import { CmmsError } from "./maintainx.js";
import { normalize, numbers } from "./normalize.js";
import { type Challenge, type Step, challengeFor, fingerprint, readbackSteps, sha256Hex, spokenDigits } from "./readback.js";
import { type AliasIndex, type Kind, type Resolution, top } from "./resolve.js";
import { Tier, tierFor } from "./risk.js";
import { type Hint, type ListenTask, type SecondListenResult, type SecondListener, track } from "./secondListen.js";
import { LatencyStats, TurnTrace, now } from "./timing.js";
import { type Decision, type SlotOutcome, vote } from "./vote.js";
import type { Knowledge, PlantIdentity } from "./knowledge.js";
import type { MissingField, OperationalReply } from "./operationalReply.js";
import { acousticEvidence, type AcousticEvidence } from "./acoustic.js";
import { faultMismatch } from "./secondListen.js";

export const newId = (): string => randomBytes(5).toString("hex");

/** Thrown when Live cancels a function call while it is still being handled: send nothing, set nothing. */
export class Cancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "Cancelled";
  }
}

/**
 * The audio the second listen will hear: every utterance since the last finished request, joined. A pause
 * mid-sentence splits one request into two utterances on the gateway, so the second listen must hear both.
 */
export interface Clip {
  pcm: Buffer;
  task: ListenTask | null;
  lastSeq?: number; // the newest utterance inside this clip
  quality?: AcousticEvidence;
  rawPcm?: Buffer;
}
export interface NativeReplyEvidence {
  clipSeq: number | undefined;
  text: string;
  isCurrent: () => boolean;
  failureReasons?: () => string[];
}

export interface Pending {
  action: Action;
  fingerprint: string;
  tier: Tier;
  turnId: string;
  readback: string; // the text of the current step
  steps: Step[];
  step: number;
  check: Decision; // what the vote said: agree, or unverified
}
interface Clarification {
  name: string;
  args: Args;
  field: MissingField;
  attempts: number;
  blocked: boolean;
}

export function isReadbackQuestion(text: string): boolean {
  return /\b(?:what (?:did|have) you (?:hear|heard|understand)|repeat (?:it|that|the readback)|read (?:it|that) back|(?:request|report) status|what is pending)\b/i.test(text)
    || /^\s*(?:status|स्थिति|स्टेटस)\s*[?।.!]*\s*$/iu.test(text)
    || /क्या.*(?:सुना|समझा)|(?:दोबारा|फिर से).*(?:बोल|बताइ|सुन|पढ़)|(?:अनुरोध|रिपोर्ट).*(?:स्थिति|स्टेटस)|काय.*ऐक|পুনরায়.*বল|மீண்டும்.*சொல்|మళ్లీ.*చెప్పు/u.test(text);
}
const meaningfulIssue = (text: string) => /\p{L}/u.test(normalize(text));
const CLARIFICATION_INSTRUCTION = "A request is waiting for a missing field. For a short name, number or fault-description reply, "
  + "call clarify_request with the worker's exact words. Preserve the original action and fault. Never reinterpret an asset number as a part quantity. "
  + "Wait for new worker speech; do not repeat unchanged tool calls. Explicit cancellation cancels it; a clearly new intent uses its matching tool.";

const BYTES_PER_MS = 32; // 16 kHz, 16-bit mono

export class Session {
  id = newId();
  user = "raju";
  language: Language = "en";
  timeZone = "UTC";
  pending: Pending | null = null;
  replayable: Pending | null = null;
  readbackPlayed = false;
  unclearCount = 0;
  unknownStreak = 0;
  clarification: Clarification | null = null;
  utterance: Clip | null = null;
  lastAudioIn = 0;
  identity?: PlantIdentity;
  authorise?: () => PlantIdentity;
  requestGeneration = 0;
  executing = false;
  onSubmission?: (inFlight: boolean) => void;
  requireAudioEvidence = false;
  private utterances: { seq: number; pcm: Buffer; rawPcm: Buffer }[] = [];
  private seq = 0;

  constructor(init: Partial<Pick<Session, "user" | "utterance" | "language">> = {}) {
    Object.assign(this, init);
  }

  /** A finished utterance from the gateway. Returns the clip of all speech since the last finished request. */
  addUtterance(pcm: Buffer, maxClipS = 15, rawPcm = pcm): Clip {
    if (pcm.length !== rawPcm.length) throw new Error("Selected/raw utterances must remain aligned.");
    this.utterances.push({ seq: ++this.seq, pcm, rawPcm });
    let total = this.utterances.reduce((n, u) => n + u.pcm.length, 0);
    while (total > maxClipS * 1000 * BYTES_PER_MS && this.utterances.length > 1) total -= this.utterances.shift()!.pcm.length;
    return this.rebuild();
  }

  /** A request finished with this clip: its speech must not leak into the next request's second listen. */
  consumeSpeech(clip: Clip | null): void {
    if (!clip) return;
    if (clip.lastSeq === undefined) { // a clip set directly (tests): just drop it
      if (this.utterance === clip) this.utterance = null;
      return;
    }
    const before = this.utterances.length;
    this.utterances = this.utterances.filter((u) => u.seq > clip.lastSeq!);
    if (this.utterance === clip || this.utterances.length !== before) {
      if (this.utterances.length) this.rebuild();
      else this.utterance = null;
    }
  }

  private rebuild(): Clip {
    const pcm = Buffer.concat(this.utterances.map((u) => u.pcm));
    const rawPcm = Buffer.concat(this.utterances.map((u) => u.rawPcm));
    this.utterance = { pcm, rawPcm, quality: acousticEvidence(rawPcm), task: null, lastSeq: this.seq };
    return this.utterance;
  }
}

export interface OrderCard {
  title: string;
  tier: Tier;
  step: number;
  steps: number;
  lines: { label: string; value: string; step: number }[];
  confirm: string;
  check: Decision;
}

export interface Out {
  status: string;
  say: string;
  operation?: OperationalReply;
  [k: string]: unknown;
}

const say = (status: string, text: string, extra: Record<string, unknown> = {}): Out => ({ status, say: text, ...extra });
const operational = (status: string, text: string, operation: OperationalReply, extra: Record<string, unknown> = {}): Out =>
  ({ ...say(status, text, extra), operation });

/** Sent to Live with a read-back that ends in a challenge, so a spoken number is taken as the answer. */
export const CHALLENGE_INSTRUCTION = "The worker will answer by saying a number or a name. Call user_reply with their exact words. "
  + "Do not treat it as a new request.";

const TITLES: Record<string, string> = {
  report_breakdown: "Breakdown report", request_part: "Part request", request_lockout: "Lockout request",
};

type Args = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

/** Python-style int(): whole numbers or digit strings only. */
function toInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "string" && /^\s*[-+]?\d+\s*$/.test(v)) return parseInt(v, 10);
  return null;
}

const TIMEOUT = Symbol("timeout");
const ABORTED = Symbol("aborted");

function race<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | typeof TIMEOUT | typeof ABORTED> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: T | typeof TIMEOUT | typeof ABORTED) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(v);
    };
    const onAbort = () => finish(ABORTED);
    const timer = setTimeout(() => finish(TIMEOUT), ms);
    if (signal?.aborted) return finish(ABORTED);
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then(finish);
  });
}

export class Chaukas {
  readonly audit: Audit;
  readonly executor: OperationalExecutor;

  constructor(
    readonly cfg: Config,
    readonly conn: Db,
    readonly index: AliasIndex,
    public sl: SecondListener | null,
    readonly stats: LatencyStats = new LatencyStats(),
    readonly knowledge?: Knowledge,
    executor?: OperationalExecutor,
  ) {
    this.audit = new Audit(conn);
    this.executor = executor ?? new Executor(conn);
  }

  // ------------------------------------------------------------------ second listen
  private candidateLists(args?: Args): [[string, string][], [string, string][]] {
    let machines = this.index.options("machine");
    let parts = this.index.options("part");
    if (this.cfg.secondListenCandidates === "shortlist" && args) {
      const n = this.cfg.shortlistSize;
      const mt = str(args.machine);
      const pts = (Array.isArray(args.parts) ? (args.parts as Args[]) : args.part ? [{ part: args.part }] : []);
      if (mt) machines = this.index.shortlist("machine", mt, n);
      if (pts.length) {
        const seen = new Set<string>();
        const short: [string, string][] = [];
        for (const p of pts) {
          for (const [pid, lab] of this.index.shortlist("part", str(p.part), n)) {
            if (!seen.has(pid)) {
              seen.add(pid);
              short.push([pid, lab]);
            }
          }
        }
        parts = short;
      }
    }
    return [machines, parts];
  }

  /** Start the second listen now. Returns a running task, or null if disabled. */
  startSecondListen(pcm: Buffer, hint: Hint = {}, args?: Args): ListenTask | null {
    if (!(this.cfg.secondListenEnabled && this.sl)) return null;
    const [machines, parts] = this.candidateLists(args);
    return track(this.sl.listen(pcm, machines, parts, hint));
  }

  speculativeOk(): boolean {
    return this.cfg.secondListenEnabled && this.cfg.speculativeSecondListen
      && this.cfg.secondListenCandidates === "full" && this.sl !== null;
  }

  private async secondListenResult(session: Session, args: Args, hint: Hint, trace: TurnTrace, signal?: AbortSignal):
    Promise<[SecondListenResult | null, string]> {
    const clip = session.utterance;
    if (!clip) return [null, "no_audio"];
    if (clip.quality?.usable === false) return [null, "audio_unusable"];
    let task = clip.task;
    if (!task) {
      task = clip.task = this.startSecondListen(clip.pcm, hint, args);
      if (!task) return [null, "disabled"];
      trace.notes.second_listen_started = "at_tool_call";
    } else {
      trace.notes.second_listen_started = "speculative";
    }
    trace.notes.second_listen_ready_at_call = task.done;
    if (task.startedAt !== undefined) trace.notes.second_listen_elapsed_at_tool_ms = Math.round((now() - task.startedAt) * 10) / 10;
    const r = await race(task.promise, this.cfg.secondListenTimeoutS * 1000, signal);
    if (r === ABORTED) throw new Cancelled();
    if (r === TIMEOUT) return [null, "timeout"];
    trace.notes.second_listen_model_ms = Math.round(r.latencyMs * 10) / 10;
    if (r.error) trace.notes.second_listen_error = r.error;
    return [r, r.error ? "error" : "ok"];
  }

  // ------------------------------------------------------------------ resolve
  private resolveAction(name: string, a: Args): [Action | null, Out | null] {
    const ix = this.index;
    const action = newAction(name);

    const needMachine = (required: boolean): Out | null => {
      const text = str(a.machine);
      if (!ix.options("machine").length) {
        return say("blocked", "No machines are registered in this plant yet. Import the plant's asset records before reporting a breakdown or requesting a machine action.", {
          reason: "machine_data_missing",
        });
      }
      if (!text) return required ? say("clarify", "Which machine?", { field: "machine" }) : null;
      const r = ix.resolve("machine", text);
      const prob = this.entityProblem("machine", r, text);
      if (prob) return prob;
      const t = top(r)!;
      action.machineId = t.id;
      action.machineLabel = t.label;
      return null;
    };

    let lines: Args[];
    if (name === "report_breakdown" || name === "request_lockout" || name === "list_work_orders") {
      const p = needMachine(true);
      if (p) return [null, p];
      action.issue = str(a.issue).trim();
      if (name === "report_breakdown" && (!meaningfulIssue(action.issue)
        || ix.resolve("machine", action.issue).candidates.some(candidate => normalize(candidate.alias) === normalize(action.issue)))) {
        return [null, say("clarify", "What is the problem with it? Describe the fault, not only a number.", { field: "issue" })];
      }
      lines = Array.isArray(a.parts) ? (a.parts as Args[]) : [];
    } else if (name === "request_part") {
      if (a.machine) {
        const p = needMachine(false);
        if (p) return [null, p];
      }
      lines = [{ part: a.part, quantity: a.quantity }];
    } else if (name === "check_stock") {
      lines = [{ part: a.part, quantity: 1 }];
    } else {
      return [null, say("blocked", "I cannot do that.")];
    }

    for (const ln of lines) {
      const text = str(ln?.part);
      if (!text) return [null, say("clarify", "Which part?", { field: "part" })];
      const r = ix.resolve("part", text);
      const prob = this.entityProblem("part", r, text);
      if (prob) return [null, prob];
      const t = top(r)!;
      const qty = toInt(ln.quantity);
      if (qty === null || qty < 1) return [null, say("clarify", `How many ${t.label}?`, { field: "quantity" })];
      action.parts.push({ partId: t.id, partLabel: t.label, qty });
    }
    return [action, null];
  }

  private entityProblem(kind: Kind, r: Resolution, text: string): Out | null {
    if (r.status === "resolved") return null;
    if (r.status === "ambiguous") {
      const c = r.candidates.slice(0, 3);
      return operational("clarify", c.map((x) => x.label).join(" or ") + "?",
        { kind: "clarification", field: kind, choices: c.map(x => x.label) }, { candidates: c.map((x) => x.id), field: kind });
    }
    return say("unknown", `I did not catch the ${kind} name. Please say it again.`, { unknown_kind: kind, text });
  }

  private machineFamily(text: string): boolean {
    if (this.index.resolve("part", text).status === "resolved") return false;
    const query = normalize(text);
    return !!query && (this.index.resolve("machine", text).status === "resolved"
      || this.index.options("machine").some(([, label]) => normalize(label).replace(/\s*\d+\s*/g, " ").trim() === query));
  }

  private awaitField(session: Session, name: string, args: Args, field: MissingField,
    previous: Clarification | null, mismatch = false): Out {
    const attempts = (previous?.attempts ?? 0) + 1;
    const exhausted = attempts > this.cfg.maxUnclearReplies;
    session.clarification = { name, args: structuredClone(args), field, attempts, blocked: exhausted };
    const choices = field === "machine" || field === "part" ? this.index.options(field).slice(0, 3).map(([, label]) => label) : [];
    if (previous?.blocked) return say("blocked", "", { reason: "clarification_limit",
      instruction: "Stop repeating this failed request. Wait for the worker to supply a complete registered name, cancel, or start an explicitly new request." });
    const text = exhausted ? "I could not match the details. No request was submitted. Use a complete registered name for a new request."
      : field === "issue" ? "Describe the fault, not only a number."
      : field === "quantity" ? "How many parts are needed?"
      : `${mismatch ? "That is a machine, not a spare part. " : ""}${choices.length ? choices.join(" or ") + "?" : `Say the full registered ${field} name.`}`;
    return operational(exhausted ? "blocked" : "clarify", text,
      { kind: "clarification", field, choices, exhausted, mismatch },
      { reason: exhausted ? "clarification_limit" : mismatch ? "entity_kind_mismatch" : "missing_field",
        field, instruction: CLARIFICATION_INSTRUCTION });
  }

  async handleClarification(session: Session, text: string, trace = new TurnTrace(newId(), "clarify_request"),
    signal?: AbortSignal): Promise<Out> {
    if (session.pending || session.executing) return this.handleReply(session, text, trace);
    const context = session.clarification;
    if (!context) return operational("nothing_pending", "There is no request awaiting details.", { kind: "nothing_pending" });
    if (classifyReply(text) === "reject") {
      session.clarification = null;
      session.requestGeneration++;
      session.consumeSpeech(session.utterance);
      this.audit.log(trace.turnId, "clarification_cancelled", { name: context.name });
      return operational("cancelled", "Okay, cancelled.", { kind: "cancelled" });
    }
    if (isReadbackQuestion(text)) {
      return operational("clarify", `No request has been submitted. ${context.args.issue ? `The reported fault is: ${str(context.args.issue)}. ` : ""}I still need the ${context.field}.`,
        { kind: "clarification", field: context.field, choices: [], heardIssue: str(context.args.issue) },
        { instruction: CLARIFICATION_INSTRUCTION });
    }
    const args = { ...context.args };
    if (context.field === "machine" || context.field === "part") {
      const query = normalize(text);
      const matches = /^\d+$/.test(query) ? this.index.options(context.field).filter(([, label]) => numbers(normalize(label)) === query) : [];
      // A bare number is valid only inside an explicit missing-field context and when unique in the scoped registry.
      args[context.field] = matches.length === 1 ? matches[0][1] : text;
    } else if (context.field === "issue") args.issue = text;
    else args.quantity = toInt(normalize(text));
    this.audit.log(trace.turnId, "clarification_filled", { name: context.name, field: context.field, text });
    return this.propose(session, context.name, args, trace, signal);
  }

  // ------------------------------------------------------------------ propose
  async propose(session: Session, name: string, args: Args | null, trace?: TurnTrace, signal?: AbortSignal): Promise<Out> {
    const tr = trace ?? new TurnTrace(newId(), name);
    const clip = session.utterance; // the speech this request was made of
    let out: Out;
    try {
      out = await this.proposeInner(session, name, args ?? {}, tr, signal);
    } catch (error) {
      if (!(error instanceof CmmsError)) throw error;
      this.audit.log(tr.turnId, "cmms_error", { code: error.code, http_status: error.httpStatus });
      out = operational("error", `${error.message} I cannot confirm the CMMS result.`,
        { kind: "cmms_error", code: error.code, httpStatus: error.httpStatus }, { reason: error.code });
    } finally {
      this.stats.recordTrace(tr);
    }
    // Finished (not cancelled): this speech belongs to this request. A cancelled call keeps it, because Live will
    // call again for the same, longer turn.
    if (!session.clarification || session.clarification.blocked) session.consumeSpeech(clip);
    out.trace = tr.summary();
    return out;
  }

  private async proposeInner(session: Session, name: string, a: Args, trace: TurnTrace, signal?: AbortSignal): Promise<Out> {
    if (session.executing) return operational("in_progress", "A confirmed CMMS submission is still in progress. Wait for its result.", { kind: "in_progress" });
    const previous = session.clarification;
    const wrongPart = name === "request_part" && this.machineFamily(str(a.part));
    if (previous?.field === "machine" && wrongPart) {
      this.audit.log(trace.turnId, "clarification_mismatch", { name, args: a, expected_action: previous.name });
      return this.awaitField(session, previous.name, previous.args, "machine", previous, true);
    }
    if (previous?.name === name && !previous.blocked) {
      a = { ...previous.args, ...Object.fromEntries(Object.entries(a).filter(([, value]) => value !== undefined && value !== null && value !== "")) };
    }
    if (previous?.name === name && previous.field === "machine" && meaningfulIssue(str(previous.args.issue))
      && !meaningfulIssue(str(a.issue))) a = { ...a, issue: previous.args.issue };
    const generation = this.beginRequest(session, trace);
    if (name === "ask_plant_knowledge") {
      if (!this.knowledge) return say("blocked", "Plant document retrieval is not enabled.");
      const result = await trace.stageAsync("knowledge", () => this.knowledge!.ask(session.authorise?.() ?? session.identity,
        typeof a.machine === "string" ? a.machine : "", typeof a.query === "string" ? a.query : "", signal));
      if (signal?.aborted || session.requestGeneration !== generation) throw new Cancelled();
      session.authorise?.();
      const status = result.status === "error" ? "error" : result.status === "ambiguous_machine" ? "clarify"
        : result.status === "no_evidence" && result.reason === "unsupported_safety" ? "blocked" : "answer";
      return say(status, result.say, { knowledge: result });
    }

    // An engineer may have approved a new alias since the last request: pick it up without a restart.
    if (this.index.refreshIfStale(this.conn)) {
      this.audit.log(trace.turnId, "alias_index_reloaded", { version: this.index.version });
    }

    const [action, problem] = trace.stage("resolve", () => this.resolveAction(name, a));
    if (problem || !action) {
      this.audit.log(trace.turnId, "problem", { name, args: a, problem });
      if (this.cfg.cmmsProvider === "maintainx" && (problem?.status === "unknown" || problem?.status === "clarify")) {
        const field = problem.unknown_kind ?? problem.field;
        if (field === "machine" || field === "part" || field === "issue" || field === "quantity") {
          return this.awaitField(session, name, a, field, previous?.name === name ? previous : null,
            field === "part" && wrongPart);
        }
      }
      if (problem?.status === "unknown") {
        if (this.cfg.cmmsProvider === "maintainx") return problem;
        session.unknownStreak += 1;
        if (session.unknownStreak >= 2) { // second miss in a row: hand it to a human, write no record
          trace.stage("execute", () => this.conn.prepare(
            "INSERT OR IGNORE INTO approvals(kind,payload,idem_key,created_at,requested_by) VALUES(?,?,?,?,?)",
          ).run("unknown_entity", JSON.stringify({ name, args: a }), sha256Hex(`${session.id}:${trace.turnId}`).slice(0, 20),
            Date.now() / 1000, session.user));
          session.unknownStreak = 0;
          return say("pending_review", "I could not match that. I have sent it to the engineer to check.");
        }
      }
      return problem!;
    }
    session.unknownStreak = 0;

    // ---- READ tier: answer straight from live data. No second listen, no read-back.
    const tier = tierFor(name, { maxQty: this.cfg.maxVoiceQty, quantities: action.parts.map((p) => p.qty) });
    if (tier === Tier.READ) {
      const out = await trace.stageAsync("answer", () => this.answerRead(action));
      if (signal?.aborted || session.requestGeneration !== generation) throw new Cancelled();
      this.audit.log(trace.turnId, "read", { name, action: canonical(action), say: out.say });
      return out;
    }

    const unsupported = this.executor.unsupported?.(action, tier);
    if (unsupported) {
      this.audit.log(trace.turnId, "cmms_blocked", { action: canonical(action), tier });
      return operational("blocked", unsupported, { kind: "unsupported",
        reason: tier === Tier.CRITICAL ? "approval" : name !== "report_breakdown" || action.parts.length ? "parts" : "writes_disabled" });
    }

    // ---- duplicate part request check (live data)
    for (const p of action.parts) {
      const dup = await this.executor.openDuplicatePartRequest(p.partId, action.machineId);
      if (signal?.aborted || session.requestGeneration !== generation) throw new Cancelled();
      if (dup) {
        this.audit.log(trace.turnId, "duplicate", { part: p.partId, request: dup });
        const where = action.machineId ? ` for ${action.machineLabel}` : "";
        return say("duplicate", `${p.partLabel} is already requested${where}. Request ${dup} is open.`);
      }
    }

    // ---- second listen (usually already running, started when the utterance ended)
    let state = "disabled";
    let second: SecondListenResult | null = null;
    if (this.cfg.secondListenEnabled && this.sl) {
      const hint: Hint = { machineId: action.machineId, parts: action.parts.map((p): [string, number] => [p.partId, p.qty]) };
      [second, state] = await trace.stageAsync("second_listen_wait", () => this.secondListenResult(session, a, hint, trace, signal));
    }
    if (signal?.aborted || session.requestGeneration !== generation) throw new Cancelled();

    // ---- the slot vote: Live is the first voter; every other hearing votes per slot (machine, part, quantity)
    const poorAudio = session.utterance?.quality?.usable === false;
    trace.notes.acoustic_quality = session.utterance?.quality ?? "not_measured";
    if (action.name === "report_breakdown" && state === "ok" && !poorAudio
      && second?.intent === "report_breakdown" && second.issue !== undefined && faultMismatch(action.issue, second.issue)) {
      this.audit.log(trace.turnId, "fault_evidence_conflict", { first: action.issue, second: second.issue });
      const out = this.awaitField(session, name, a, "issue", previous, false);
      return { ...out, reason: "fault_evidence_conflict",
        operation: { kind: "clarification", field: "issue", choices: [], heardIssue: action.issue, faultConflict: true },
        instruction: "The two hearings disagree on the fault or negation. Ask the worker to restate the fault. Keep the resolved machine; do not infer a fault or submit." };
    }
    const v = trace.stage("vote", () => vote(action, [state === "ok" && !poorAudio ? second : null]));
    const verdict = state !== "ok"
      ? (({ timeout: "timeout", no_audio: "no_audio", audio_unusable: "unverified", disabled: "skipped" } as Record<string, string>)[state] ?? state)
      : v.decision === "agree" ? "agrees" : v.decision === "unverified" ? "unverified" : "disagrees";
    if (v.decision === "split" || v.decision === "repeat") {
      this.audit.log(trace.turnId, "vote_" + v.decision, { first: canonical(action), second, slot: v.deciding });
      const q = v.decision === "split" && v.deciding ? this.splitQuestion(action, v.deciding) : null;
      if (this.cfg.cmmsProvider === "maintainx" && v.deciding?.slot === "machine") {
        const recovery = this.awaitField(session, name, a, "machine", previous);
        recovery.reason = "vote_" + v.decision;
        recovery.second_listen = verdict;
        if (recovery.operation?.kind === "clarification") recovery.operation.safety = true;
        if (q && recovery.operation?.kind === "clarification" && !recovery.operation.exhausted) {
          recovery.say = q.text;
          recovery.operation.choices = q.ids.map(id => this.index.label("machine", id));
          recovery.candidates = q.ids;
        }
        return recovery;
      }
      if (q) return say("clarify", q.text, { reason: "vote_split", slot: v.deciding!.slot, candidates: q.ids, second_listen: verdict });
      return say("clarify", "I am not sure I heard that right. Please say it again.", { reason: "vote_" + v.decision, second_listen: verdict });
    }

    // ---- how strong the worker's confirm must be: a missing second opinion makes the human check stronger
    const unverified = v.decision !== "agree";
    const active = tier === Tier.CRITICAL || this.cfg.cmmsProvider === "maintainx" || (unverified && this.cfg.activeConfirmWhenUnverified);
    const challenge = active ? challengeFor(action, this.cfg.maxVoiceQty) : null;

    // ---- build the read-back from the structured action, one order line per step
    const [fp, steps] = trace.stage("readback_build", () =>
      [fingerprint(action, dataVersion(this.conn)), readbackSteps(action, { confirmWord: this.cfg.confirmWord, challenge })] as const);
    const text = steps[0].text;
    const check: Decision = unverified ? "unverified" : "agree";
    session.pending = { action, fingerprint: fp, tier, turnId: trace.turnId, readback: text, steps, step: 0, check }; // set last, synchronously
    session.readbackPlayed = false;
    session.unclearCount = 0;
    trace.stage("audit", () => this.audit.log(trace.turnId, "readback", {
      action: canonical(action), tier, second_listen: verdict, vote: v.decision, challenge, steps: steps.length,
      fingerprint: fp, text, user: session.user, second_listen_raw: second ? second.raw : null,
    }));
    trace.mark("readback_ready");
    return operational("readback", text, { kind: "readback", action, step: 0, challenge: steps[0].challenge, confirmWord: this.cfg.confirmWord }, {
      tier, second_listen: verdict, vote: v.decision, steps: steps.length,
      ...(steps[0].challenge ? { instruction: CHALLENGE_INSTRUCTION } : {}),
    });
  }

  /** "Hydraulic Press one four or Hydraulic Press four?" for a 1-to-1 split on one slot. */
  private splitQuestion(action: Action, s: SlotOutcome): { text: string; ids: string[] } | null {
    const [a, b] = s.options;
    if (!a || !b) return null;
    if (s.slot === "machine") {
      return { text: `${spokenDigits(this.index.label("machine", a))} or ${spokenDigits(this.index.label("machine", b))}?`, ids: [a, b] };
    }
    if (s.slot.startsWith("part:")) {
      return { text: `${spokenDigits(this.index.label("part", a))} or ${spokenDigits(this.index.label("part", b))}?`, ids: [a, b] };
    }
    if (s.slot.startsWith("qty:")) {
      const line = action.parts[Number(s.slot.slice(4))];
      return { text: `${spokenDigits(line.partLabel)}: quantity ${spokenDigits(a)} or ${spokenDigits(b)}?`, ids: [a, b] };
    }
    return null;
  }

  private async answerRead(action: Action): Promise<Out> {
    if (action.name === "check_stock") {
      const p = action.parts[0];
      const n = await this.executor.stock(p.partId);
      const recordId = this.executor.partRecordId?.(p.partId);
      const text = recordId
        ? `Found ${p.partLabel}. CMMS part ID ${spokenDigits(recordId)}. Current stock: ${n}.`
        : n ? `${p.partLabel}: ${n} in stock.` : `${p.partLabel}: none in stock.`;
      return { ...operational("answer", text, { kind: "stock", label: p.partLabel, quantity: n, recordId }),
        result: { partId: p.partId, label: p.partLabel, quantity: n, ...(recordId ? { cmmsPartId: recordId } : {}) } };
    }
    if (action.name === "list_work_orders") {
      const rows = await this.executor.openWorkOrders(action.machineId!);
      const first = rows[0];
      const text = first ? `${action.machineLabel} has ${rows.length} open work order${rows.length !== 1 ? "s" : ""}. `
        + `First order ${spokenDigits(String(first.id))}: ${first.issue || "no description"}. The full list is on the screen.`
        : `${action.machineLabel} has no open work orders.`;
      return operational("answer", text, { kind: "orders", machine: action.machineLabel, orders: rows },
        { result: { machineId: action.machineId, orders: rows } });
    }
    return say("error", "I cannot read that action.");
  }

  // ------------------------------------------------------------------ worker's reply to the read-back
  async handleReply(session: Session, text: string, trace = new TurnTrace(newId(), "user_reply"), source?: NativeReplyEvidence): Promise<Out> {
    const clip = session.utterance;
    try {
      let out: Out;
      if (session.executing) out = await this.handleReplyInner(session, text, trace);
      else if (session.requireAudioEvidence && (session.pending || session.replayable || session.clarification)) {
        const pending = session.pending, replayable = session.replayable, clarification = session.clarification;
        const generation = session.requestGeneration;
        const context = pending ?? replayable;
        const challenge = context ? context.steps[context.step].challenge : null;
        if (!clip?.quality?.usable) out = this.denyConfirmation(session, trace, challenge, "audio",
          ["audio_missing_or_unusable", ...source?.failureReasons?.() ?? []]);
        else if (clip.lastSeq === undefined || source?.clipSeq !== clip.lastSeq
          || !source.text.trim() || !source.isCurrent()) {
          out = this.denyConfirmation(session, trace, challenge, "source", [
            "native_source_missing_or_stale",
            ...(!source ? ["native_source_absent"] : source.failureReasons?.() ?? []),
            ...(source && source.clipSeq !== clip.lastSeq ? ["native_clip_sequence_mismatch"] : []),
          ]);
        }
        else {
          const [heard, state] = await trace.stageAsync("confirmation_second_listen",
            () => this.secondListenResult(session, {}, { confirmation: true }, trace));
          if (session.pending !== pending || session.replayable !== replayable || session.clarification !== clarification
            || session.requestGeneration !== generation) throw new Cancelled();
          const matches = (evidence: string) => {
            if (isReadbackQuestion(text)) return isReadbackQuestion(evidence);
            if (isReadbackQuestion(evidence)) return false;
            if (challenge && this.checkChallenge(challenge, text) === "match") return this.checkChallenge(challenge, evidence) === "match";
            return classifyReply(text) === classifyReply(evidence)
              && numbers(normalize(text)) === numbers(normalize(evidence));
          };
          const failures = [
            state !== "ok" ? `second_listen_${state}` : null,
            !heard?.transcript ? "transcript_missing" : null,
            heard?.confidence === null || heard?.confidence === undefined || heard.confidence < .5 ? "confidence_insufficient" : null,
            heard?.dropped?.length ? "identifiers_dropped" : null,
            session.utterance !== clip ? "capture_changed" : null,
            !source.isCurrent() ? "native_source_changed" : null,
            challenge?.kind === "machine" && this.checkChallenge(challenge, text) === "match"
              && heard?.machineId !== challenge.expect ? "machine_identity_mismatch" : null,
            !matches(source.text) ? "native_wording_mismatch" : null,
            heard?.transcript && !matches(heard.transcript) ? "second_wording_mismatch" : null,
          ].filter((failure): failure is string => failure !== null);
          if (!source.isCurrent()) failures.push(...source.failureReasons?.() ?? []);
          if (failures.length) {
            const onlySourceChanged = failures.every(failure => failure === "native_source_changed"
              || failure === "native_audio_generation_changed" || failure === "native_transcript_changed"
              || failure === "native_transcript_partial" || failure === "native_source_consumed"
              || failure === "native_clip_unbound" || failure === "native_transcript_empty");
            out = this.denyConfirmation(session, trace, challenge, state === "timeout" || state === "error"
              ? "service" : onlySourceChanged ? "source" : "verification", [...new Set(failures)]);
          } else out = await this.handleReplyInner(session, text, trace);
        }
      } else out = await this.handleReplyInner(session, text, trace);
      out.trace = trace.summary();
      // A correction's words are the next request: keep that speech for the proposal Live is about to make.
      if (out.status !== "correction" && (!session.clarification || session.clarification.blocked)) session.consumeSpeech(clip);
      return out;
    } finally {
      this.stats.recordTrace(trace);
    }
  }

  private denyConfirmation(session: Session, trace: TurnTrace, challenge: Challenge | null,
    denial: "audio" | "source" | "verification" | "service", failures: string[]): Out {
    session.unclearCount++;
    this.audit.log(trace.turnId, "confirmation_evidence_conflict", { failures, denial,
      retry_count: session.unclearCount, retry_limit: this.cfg.maxUnclearReplies,
      readback_played: session.readbackPlayed, step: session.pending?.step ?? null });
    if (session.unclearCount > this.cfg.maxUnclearReplies) {
      this.dropPending(session, "confirmation_evidence_limit", trace.turnId);
      session.replayable = null;
      session.clarification = null;
      return operational("cancelled", "Confirmation could not be verified after repeated attempts. Nothing was submitted. Cancelled; start again when the audio is clearer, or use the keyboard alternative for a new request.",
        { kind: "cancelled", confirmationLimit: true }, { reason: "confirmation_evidence_limit" });
    }
    const expectedMachine = challenge?.kind === "machine" ? this.index.label("machine", challenge.expect) : undefined;
    if (denial === "source") return operational("unclear",
      "The complete new confirmation could not be linked to its recording. Wait until I finish speaking, pause briefly, then give your whole reply. If this repeats, use the keyboard alternative for a new request, or cancel.",
      { kind: "confirmation", challenge, confirmWord: this.cfg.confirmWord, denial, expectedMachine },
      { reason: "confirmation_evidence_conflict", denial, failures });
    if (denial === "service") return operational("unclear",
      "The confirmation service is temporarily unavailable. Nothing was submitted. Try again later or cancel.",
      { kind: "confirmation", challenge, confirmWord: this.cfg.confirmWord, denial, expectedMachine },
      { reason: "confirmation_evidence_conflict", denial, failures,
        instruction: "Verification is unavailable, not a hearing correction. Do not retry a tool or action automatically. Wait for the worker to retry later or cancel." });
    return operational("unclear", `Confirmation could not be verified (${failures.join(", ")}). ${expectedMachine
      ? `Say the full registered name ${expectedMachine}, or its digits separately,` : "Repeat your complete reply,"} or cancel.`,
      { kind: "confirmation", challenge, confirmWord: this.cfg.confirmWord, denial, expectedMachine },
      { reason: "confirmation_evidence_conflict", denial, failures });
  }

  private async handleReplyInner(session: Session, text: string, trace: TurnTrace): Promise<Out> {
    if (session.executing) return operational("in_progress", "The confirmed submission is still in progress. Do not repeat it.", { kind: "in_progress" });
    if (!session.pending && session.replayable && isReadbackQuestion(text)) {
      session.pending = { ...session.replayable };
      session.replayable = null;
    }
    if (!session.pending && session.replayable && classifyReply(text) === "reject") {
      session.replayable = null;
      return operational("cancelled", "Okay, cancelled.", { kind: "cancelled" });
    }
    const p = session.pending;
    if (!p) return session.clarification ? this.handleClarification(session, text, trace)
      : operational("nothing_pending", "", { kind: "nothing_pending" });
    if (isReadbackQuestion(text)) {
      const current = fingerprint(p.action, dataVersion(this.conn));
      const changed = current !== p.fingerprint;
      if (changed) { p.fingerprint = current; p.step = 0; }
      p.readback = p.steps[p.step].text;
      session.readbackPlayed = false;
      this.audit.log(p.turnId, "readback_replayed", { step: p.step, data_changed: changed });
      return operational("readback_again", (changed ? "Details changed. " : "") + p.readback,
        { kind: "readback", action: p.action, step: p.step, challenge: p.steps[p.step].challenge, confirmWord: this.cfg.confirmWord, changed },
        { instruction: p.steps[p.step].challenge ? CHALLENGE_INSTRUCTION : "This repeats the pending request, not a new action. Wait for the full readback to play, then call user_reply with the worker's actual answer." });
    }
    const kind = classifyReply(text);
    const step = p.steps[p.step];
    const ch = step.challenge;
    const answer = ch ? this.checkChallenge(ch, text) : null;
    this.audit.log(p.turnId, "reply", { text, class: kind, challenge: answer, step: p.step, readback_played: session.readbackPlayed });

    // With a challenge, the worker's words must match the expected number or name; "haan" alone is not enough.
    const confirmed = ch ? answer === "match" : kind === "confirm";
    if (kind === "reject") {
      this.dropPending(session, "rejected", p.turnId);
      session.clarification = null;
      session.replayable = null;
      return operational("cancelled", "Okay, cancelled.", { kind: "cancelled" });
    }
    if (confirmed) {
      if (!session.readbackPlayed) {
        // an early or filler answer does not count: the full read-back must finish playing first
        return say("ignored_early", "");
      }
      if (session.utterance?.quality?.usable === false || (session.requireAudioEvidence && !session.utterance?.quality)) {
        return this.denyConfirmation(session, trace, ch, "audio", ["audio_missing_or_unusable"]);
      }
      const current = fingerprint(p.action, dataVersion(this.conn));
      if (current !== p.fingerprint) {
        p.fingerprint = current;
        p.step = 0;
        p.readback = p.steps[0].text;
        session.readbackPlayed = false;
        this.audit.log(p.turnId, "data_changed_reread", {});
        return operational("readback_again", "Details changed. " + p.readback,
          { kind: "readback", action: p.action, step: 0, challenge: p.steps[0].challenge, confirmWord: this.cfg.confirmWord, changed: true },
          p.steps[0].challenge ? { instruction: CHALLENGE_INSTRUCTION } : {});
      }
      if (p.step < p.steps.length - 1) { // next order line: it needs its own full read-back and confirm
        p.step += 1;
        p.readback = p.steps[p.step].text;
        session.readbackPlayed = false;
        session.unclearCount = 0;
        this.audit.log(p.turnId, "step_confirmed", { step: p.step - 1 });
        return operational("readback", p.readback,
          { kind: "readback", action: p.action, step: p.step, challenge: p.steps[p.step].challenge, confirmWord: this.cfg.confirmWord },
          { step: p.step, steps: p.steps.length,
          ...(p.steps[p.step].challenge ? { instruction: CHALLENGE_INSTRUCTION } : {}) });
      }
      const idem = sha256Hex(`${session.id}:${p.fingerprint}`).slice(0, 20);
      session.pending = null;
      session.executing = true;
      session.onSubmission?.(true);
      let out;
      try {
        out = await trace.stageAsync("execute", async () => this.executor.execute(p.action, {
          idemKey: idem, user: session.user, tier: p.tier, onStage: name => trace.onStage?.(name),
        }));
      } catch (error) {
        if (!(error instanceof CmmsError)) throw error;
        this.audit.log(p.turnId, "cmms_error", { code: error.code, http_status: error.httpStatus, idem_key: idem });
        return operational("error", `${error.message} No successful submission was confirmed.`,
          { kind: "cmms_error", code: error.code, httpStatus: error.httpStatus }, { reason: error.code });
      } finally {
        session.executing = false;
        session.onSubmission?.(false);
      }
      this.audit.log(p.turnId, out.ok ? "executed" : "cmms_" + out.kind, { result: out, idem_key: idem });
      return operational(out.kind === "approval" ? "approval_requested" : out.ok ? "executed"
        : out.kind === "unknown" ? "submission_unknown" : out.kind === "unsupported" ? "blocked" : "error", out.say,
        { kind: "outcome", result: out, machine: p.action.machineLabel, partCount: p.action.parts.length }, { result: out });
    }

    // A different number than the one read back, or new details: it is a correction, never a confirm.
    if (ch?.kind === "machine" && answer === "none" && /^compress \d+$/u.test(normalize(text))
      && numbers(normalize(text)) === numbers(normalize(this.index.label("machine", ch.expect)))) {
      return this.denyConfirmation(session, trace, ch, "verification", ["unapproved_machine_wording"]);
    }
    if (answer === "mismatch" || kind === "correct") {
      this.dropPending(session, "corrected", p.turnId);
      session.replayable = null;
      session.clarification = { name: p.action.name, args: { machine: p.action.machineLabel, issue: p.action.issue,
        ...(p.action.parts.length <= 1 ? { part: p.action.parts[0]?.partLabel, quantity: p.action.parts[0]?.qty }
          : { parts: p.action.parts.map(part => ({ part: part.partLabel, quantity: part.qty })) }) },
        field: ch?.kind === "quantity" ? "quantity" : answer === "mismatch" ? "machine" : "issue", attempts: 0, blocked: false };
      return say("correction", "", {
        instruction: "The worker corrected the details. Call the proposal tool again using the corrected details they "
          + "just said. Say nothing until the tool returns.",
      });
    }

    session.unclearCount += 1;
    if (session.unclearCount > this.cfg.maxUnclearReplies) {
      this.dropPending(session, "unclear_limit", p.turnId);
      return operational("cancelled", "I did not understand, so I cancelled it. Tell me again when ready.", { kind: "cancelled" });
    }
    return operational("unclear", ch ? `Please say the ${ch.prompt} to confirm, or no to cancel.` : `Please say ${this.cfg.confirmWord} to confirm, or no to cancel.`,
      { kind: "confirmation", challenge: ch, confirmWord: this.cfg.confirmWord }, ch ? { instruction: CHALLENGE_INSTRUCTION } : {});
  }

  /**
   * Does the worker's answer match the challenge? Numbers are compared as digits ("one four", "fourteen",
   * "chaudah" and "14" are all 14); a name without digits is matched through the resolver.
   */
  checkChallenge(ch: Challenge, text: string): "match" | "mismatch" | "none" {
    if (/(?:^|\s)[+\-\u2212]\s*\p{N}/u.test(text)) return "none";
    const said = numbers(normalize(text ?? "")).split(",").filter(Boolean);
    if (ch.kind === "quantity") {
      if (!said.length) return "none";
      return said.length === 1 && said[0] === ch.expect && this.challengeWords(ch, text) ? "match" : "mismatch";
    }
    const kind: Kind = ch.kind;
    const want = numbers(normalize(this.index.label(kind, ch.expect))).split(",").filter(Boolean);
    if (want.length) {
      if (!said.length) return "none";
      if (said.join(",") !== want.join(",")) return "mismatch";
      return this.challengeWords(ch, text) ? "match" : "none";
    }
    const r = this.index.resolve(kind, text ?? "");
    if (r.status !== "resolved") return "none";
    return top(r)!.id === ch.expect && this.challengeWords(ch, text) ? "match" : "mismatch";
  }

  private challengeWords(ch: Challenge, text: string): boolean {
    const label = ch.kind === "quantity" ? "" : normalize(this.index.label(ch.kind, ch.expect));
    const aliases = ch.kind === "quantity" ? "" : this.conn.prepare(
      "SELECT alias FROM aliases WHERE kind=? AND record_id=? AND status='approved'",
    ).all(ch.kind, ch.expect).map(row => normalize(String(row.alias))).join(" ");
    const allowed = new Set((label + " " + aliases + " machine number name quantity part confirm yes haan hai ka is the "
      + "मशीन का नंबर नाम मात्रा पार्ट है हाँ हो क्रमांक संख्या").split(/\s+/));
    return normalize(text).split(/\s+/).every(word => /^\d+$/.test(word) || allowed.has(word));
  }

  /** What the browser shows while the read-back plays: the order in large text, the current line marked. */
  card(session: Session): OrderCard | null {
    const p = session.pending;
    if (!p) return null;
    const a = p.action;
    const lines: OrderCard["lines"] = [];
    if (a.machineId) lines.push({ label: "Machine", value: a.machineLabel, step: 0 });
    if (a.issue) lines.push({ label: "Problem", value: a.issue, step: 0 });
    a.parts.forEach((x, i) => lines.push({ label: "Part", value: `${x.partLabel} × ${x.qty}`, step: i }));
    const ch = p.steps[p.step].challenge;
    return {
      title: TITLES[a.name] ?? a.name, tier: p.tier, step: p.step, steps: p.steps.length, lines,
      confirm: ch ? `Say the ${ch.prompt} to confirm` : `Say "${this.cfg.confirmWord}" to confirm`, check: p.check,
    };
  }

  // ------------------------------------------------------------------ events from the audio path
  /** New questions and proposals supersede pending actions, never confirm them. */
  beginRequest(session: Session, trace: TurnTrace): number {
    const generation = ++session.requestGeneration;
    session.unclearCount = 0;
    if (session.pending) this.dropPending(session, "superseded", trace.turnId);
    session.clarification = null;
    session.replayable = null;
    return generation;
  }

  resetSession(session: Session, reason: string): void {
    session.requestGeneration++;
    if (session.pending) this.dropPending(session, reason, session.pending.turnId);
    session.clarification = null;
    session.replayable = null;
    session.consumeSpeech(session.utterance);
  }

  /** Client reports the read-back finished playing. Only now can a confirm count. */
  onPlaybackDone(session: Session): void {
    if (session.pending) {
      session.readbackPlayed = true;
      this.audit.log(session.pending.turnId, "readback_played", {});
    }
  }

  /** Worker interrupted before the read-back finished (or a function call was cancelled). */
  invalidate(session: Session, reason: string): void {
    session.requestGeneration++;
    if (session.pending && !session.readbackPlayed) {
      session.replayable = session.pending;
      this.dropPending(session, reason, session.pending.turnId);
    }
  }

  private dropPending(session: Session, reason: string, turnId: string): void {
    this.audit.log(turnId, "pending_dropped", { reason });
    session.pending = null;
    session.readbackPlayed = false;
  }
}
