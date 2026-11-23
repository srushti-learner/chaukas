/**
 * The Chaukas trust layer: Gemini proposes, this decides.
 *
 * Flow for a write:  propose -> resolve IDs -> second listen -> risk tier -> read-back -> (worker confirm) -> execute.
 * Flow for a read:   propose -> resolve IDs -> answer straight from the data. No second listen, no read-back.
 *
 * LATENCY notes (see docs/LATENCY.md):
 *   - Everything on the hot path is in memory except the final write.
 *   - The second listen can be STARTED early (when the gateway's light VAD sees the utterance end) so it runs in
 *     parallel with Live; propose() only waits for whatever time is left.
 *   - The function response to Live is returned the moment the read-back text exists.
 */
import { randomBytes } from "node:crypto";
import { type Action, canonical, newAction } from "./actions.js";
import { Audit } from "./audit.js";
import type { Config } from "./config.js";
import { classifyReply } from "./confirm.js";
import { type Db, dataVersion } from "./db.js";
import { Executor } from "./executor.js";
import { fingerprint, readbackText, sha256Hex } from "./readback.js";
import { type AliasIndex, type Kind, type Resolution, top } from "./resolve.js";
import { Tier, tierFor } from "./risk.js";
import { type Hint, type ListenTask, type SecondListenResult, type SecondListener, compare, track } from "./secondListen.js";
import { LatencyStats, TurnTrace } from "./timing.js";

export const newId = (): string => randomBytes(5).toString("hex");

/** Thrown when Live cancels a function call while it is still being handled: send nothing, set nothing. */
export class Cancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "Cancelled";
  }
}

/** The most recent finished utterance and (optionally) the second listen already running on it. */
export interface Clip {
  pcm: Buffer;
  task: ListenTask | null;
}

export interface Pending {
  action: Action;
  fingerprint: string;
  tier: Tier;
  turnId: string;
  readback: string;
}

export class Session {
  id = newId();
  user = "raju";
  pending: Pending | null = null;
  readbackPlayed = false;
  unclearCount = 0;
  unknownStreak = 0;
  utterance: Clip | null = null;
  lastAudioIn = 0;

  constructor(init: Partial<Pick<Session, "user" | "utterance">> = {}) {
    Object.assign(this, init);
  }
}

export interface Out {
  status: string;
  say: string;
  [k: string]: unknown;
}

const say = (status: string, text: string, extra: Record<string, unknown> = {}): Out => ({ status, say: text, ...extra });

type Args = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

/** Python-style int(): whole numbers or digit strings only. */
function toInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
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
  readonly executor: Executor;

  constructor(
    readonly cfg: Config,
    readonly conn: Db,
    readonly index: AliasIndex,
    public sl: SecondListener | null,
    readonly stats: LatencyStats = new LatencyStats(),
  ) {
    this.audit = new Audit(conn);
    this.executor = new Executor(conn);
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
    let task = clip.task;
    if (!task) {
      task = clip.task = this.startSecondListen(clip.pcm, hint, args);
      if (!task) return [null, "disabled"];
      trace.notes.second_listen_started = "at_tool_call";
    } else {
      trace.notes.second_listen_started = "speculative";
    }
    trace.notes.second_listen_ready_at_call = task.done;
    const r = await race(task.promise, this.cfg.secondListenTimeoutS * 1000, signal);
    if (r === ABORTED) throw new Cancelled();
    if (r === TIMEOUT) return [null, "timeout"];
    trace.notes.second_listen_model_ms = Math.round(r.latencyMs * 10) / 10;
    return [r, r.error ? "error" : "ok"];
  }

  // ------------------------------------------------------------------ resolve
  private resolveAction(name: string, a: Args): [Action | null, Out | null] {
    const ix = this.index;
    const action = newAction(name);

    const needMachine = (required: boolean): Out | null => {
      const text = str(a.machine);
      if (!text) return required ? say("clarify", "Which machine?") : null;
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
      if (name === "report_breakdown" && !action.issue) return [null, say("clarify", "What is the problem with it?")];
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
      if (!text) return [null, say("clarify", "Which part?")];
      const r = ix.resolve("part", text);
      const prob = this.entityProblem("part", r, text);
      if (prob) return [null, prob];
      const t = top(r)!;
      const qty = toInt(ln.quantity);
      if (qty === null || qty < 1) return [null, say("clarify", `How many ${t.label}?`)];
      action.parts.push({ partId: t.id, partLabel: t.label, qty });
    }
    return [action, null];
  }

  private entityProblem(kind: Kind, r: Resolution, text: string): Out | null {
    if (r.status === "resolved") return null;
    if (r.status === "ambiguous") {
      const c = r.candidates.slice(0, 3);
      return say("clarify", c.map((x) => x.label).join(" or ") + "?", { candidates: c.map((x) => x.id) });
    }
    return say("unknown", `I did not catch the ${kind} name. Please say it again.`, { unknown_kind: kind, text });
  }

  // ------------------------------------------------------------------ propose
  async propose(session: Session, name: string, args: Args | null, trace?: TurnTrace, signal?: AbortSignal): Promise<Out> {
    const tr = trace ?? new TurnTrace(newId(), name);
    let out: Out;
    try {
      out = await this.proposeInner(session, name, args ?? {}, tr, signal);
    } finally {
      this.stats.recordTrace(tr);
    }
    out.trace = tr.summary();
    return out;
  }

  private async proposeInner(session: Session, name: string, a: Args, trace: TurnTrace, signal?: AbortSignal): Promise<Out> {
    if (session.pending) this.dropPending(session, "superseded", trace.turnId); // a new request replaces the pending one

    const [action, problem] = trace.stage("resolve", () => this.resolveAction(name, a));
    if (problem || !action) {
      this.audit.log(trace.turnId, "problem", { name, args: a, problem });
      if (problem?.status === "unknown") {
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
      const text = trace.stage("answer", () => this.answerRead(action));
      this.audit.log(trace.turnId, "read", { name, action: canonical(action), say: text });
      return say("answer", text);
    }

    // ---- duplicate part request check (live data)
    for (const p of action.parts) {
      const dup = this.executor.openDuplicatePartRequest(p.partId, action.machineId);
      if (dup) {
        this.audit.log(trace.turnId, "duplicate", { part: p.partId, request: dup });
        const where = action.machineId ? ` for ${action.machineLabel}` : "";
        return say("duplicate", `${p.partLabel} is already requested${where}. Request ${dup} is open.`);
      }
    }

    // ---- second listen (usually already running, started when the utterance ended)
    let verdict = "skipped";
    let second: SecondListenResult | null = null;
    if (this.cfg.secondListenEnabled && this.sl) {
      const hint: Hint = { machineId: action.machineId, parts: action.parts.map((p): [string, number] => [p.partId, p.qty]) };
      const [res, state] = await trace.stageAsync("second_listen_wait", () => this.secondListenResult(session, a, hint, trace, signal));
      second = res;
      if (state === "ok" || state === "error") {
        const agree = compare(action, second);
        verdict = agree === true ? "agrees" : agree === false ? "disagrees" : "unverified";
      } else {
        verdict = ({ timeout: "timeout", no_audio: "no_audio", disabled: "skipped" } as Record<string, string>)[state] ?? state;
      }
      if (verdict === "disagrees") {
        this.audit.log(trace.turnId, "second_listen_disagrees", { first: canonical(action), second });
        const opts = action.machineId ? [action.machineLabel] : [];
        if (second?.machineId && second.machineId !== action.machineId) opts.push(this.index.label("machine", second.machineId));
        if (opts.length >= 2) return say("clarify", opts.join(" or ") + "?", { reason: "second_listen_disagrees" });
        return say("clarify", "I am not sure I heard that right. Please say it again.", { reason: "second_listen_disagrees" });
      }
    }
    if (signal?.aborted) throw new Cancelled();

    // ---- risk tier is already known; build the read-back from the structured action
    const [fp, text] = trace.stage("readback_build", () =>
      [fingerprint(action, dataVersion(this.conn)), readbackText(action, this.cfg.confirmWord)] as const);
    session.pending = { action, fingerprint: fp, tier, turnId: trace.turnId, readback: text }; // set last, synchronously
    session.readbackPlayed = false;
    session.unclearCount = 0;
    trace.stage("audit", () => this.audit.log(trace.turnId, "readback", {
      action: canonical(action), tier, second_listen: verdict, fingerprint: fp, text, user: session.user,
      second_listen_raw: second ? second.raw : null,
    }));
    trace.mark("readback_ready");
    return say("readback", text, { tier, second_listen: verdict });
  }

  private answerRead(action: Action): string {
    if (action.name === "check_stock") {
      const p = action.parts[0];
      const n = this.executor.stock(p.partId);
      return n ? `${p.partLabel}: ${n} in stock.` : `${p.partLabel}: none in stock.`;
    }
    if (action.name === "list_work_orders") {
      const rows = this.executor.openWorkOrders(action.machineId!);
      if (!rows.length) return `${action.machineLabel} has no open work orders.`;
      const items = rows.slice(0, 3).map((r) => r.issue || "no description").join("; ");
      return `${action.machineLabel} has ${rows.length} open work order${rows.length !== 1 ? "s" : ""}: ${items}.`;
    }
    return "";
  }

  // ------------------------------------------------------------------ worker's reply to the read-back
  async handleReply(session: Session, text: string): Promise<Out> {
    const trace = new TurnTrace(newId(), "user_reply");
    try {
      return this.handleReplyInner(session, text, trace);
    } finally {
      this.stats.recordTrace(trace);
    }
  }

  private handleReplyInner(session: Session, text: string, trace: TurnTrace): Out {
    const p = session.pending;
    if (!p) return say("nothing_pending", "");
    const kind = classifyReply(text);
    this.audit.log(p.turnId, "reply", { text, class: kind, readback_played: session.readbackPlayed });

    if (kind === "confirm") {
      if (!session.readbackPlayed) {
        // an early or filler "haan" does not count: the full read-back must finish playing first
        return say("ignored_early", "");
      }
      const current = fingerprint(p.action, dataVersion(this.conn));
      if (current !== p.fingerprint) {
        p.fingerprint = current;
        session.readbackPlayed = false;
        this.audit.log(p.turnId, "data_changed_reread", {});
        return say("readback_again", "Details changed. " + p.readback);
      }
      const idem = sha256Hex(`${session.id}:${p.fingerprint}`).slice(0, 20);
      const out = trace.stage("execute", () => this.executor.execute(p.action, { idemKey: idem, user: session.user, tier: p.tier }));
      session.pending = null;
      this.audit.log(p.turnId, "executed", { result: out, idem_key: idem });
      return say(out.kind === "approval" ? "approval_requested" : "executed", out.say, { result: out });
    }

    if (kind === "reject") {
      this.dropPending(session, "rejected", p.turnId);
      return say("cancelled", "Okay, cancelled.");
    }

    if (kind === "correct") {
      this.dropPending(session, "corrected", p.turnId);
      return say("correction", "", {
        instruction: "The worker corrected the details. Call the proposal tool again using the corrected details they "
          + "just said. Say nothing until the tool returns.",
      });
    }

    session.unclearCount += 1;
    if (session.unclearCount > this.cfg.maxUnclearReplies) {
      this.dropPending(session, "unclear_limit", p.turnId);
      return say("cancelled", "I did not understand, so I cancelled it. Tell me again when ready.");
    }
    return say("unclear", `Please say ${this.cfg.confirmWord} to confirm, or no to cancel.`);
  }

  // ------------------------------------------------------------------ events from the audio path
  /** Client reports the read-back finished playing. Only now can a confirm count. */
  onPlaybackDone(session: Session): void {
    if (session.pending) {
      session.readbackPlayed = true;
      this.audit.log(session.pending.turnId, "readback_played", {});
    }
  }

  /** Worker interrupted before the read-back finished (or a function call was cancelled). */
  invalidate(session: Session, reason: string): void {
    if (session.pending && !session.readbackPlayed) this.dropPending(session, reason, session.pending.turnId);
  }

  private dropPending(session: Session, reason: string, turnId: string): void {
    this.audit.log(turnId, "pending_dropped", { reason });
    session.pending = null;
    session.readbackPlayed = false;
  }
}
