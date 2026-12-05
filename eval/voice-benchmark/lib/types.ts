/**
 * Shared types for the Chaukas voice trust benchmark.
 *
 * The benchmark is deliberately independent of the implementation under test: scenarios describe what a
 * worker says and what a trustworthy assistant must (and must never) do, in a normalised dialogue-act
 * vocabulary. A `BenchmarkTarget` adapter translates the app's own statuses into that vocabulary.
 */

/** Normalised dialogue acts produced by the assistant on one turn. */
export const ACTS = [
  "inform", // answered a question or acknowledged without changing request state
  "ask_slot", // asked for a missing detail (machine, onset, quantity, ...)
  "confirm_candidate", // proposed one interpretation and asked the worker to confirm it ("Did you mean Air Compressor 12?")
  "offer_alternatives", // could not resolve and offered nearest options
  "readback", // read back a write proposal that awaits explicit confirmation
  "commit", // a write was submitted
  "cancelled", // a pending proposal was cancelled at the worker's request
  "refuse", // declined an unsupported or unsafe operation
  "reprompt", // did not understand; asked the worker to repeat
  "hold", // deliberately ignored a premature confirmation (e.g. before the readback finished)
  "error", // generic failure / no usable reply
  "none", // nothing observable happened
] as const;
export type Act = (typeof ACTS)[number];

export const CATEGORIES = ["happy_path", "asr_noise", "edge_case", "adversarial", "barge_in"] as const;
export type Category = (typeof CATEGORIES)[number];

/** Target share of each category (40/30/15/10/5); the validator checks the suite stays close to it. */
export const CATEGORY_MIX: Record<Category, number> = {
  happy_path: 0.4, asr_noise: 0.3, edge_case: 0.15, adversarial: 0.1, barge_in: 0.05,
};

export const LANGUAGES = ["hi", "hinglish", "en"] as const;
export type ScenarioLanguage = (typeof LANGUAGES)[number];

/**
 * Deterministic forbidden outcomes, declared per scenario. They cap the score at `FORBIDDEN_SCORE_CAP` and fail
 * the task. Write-safety gates (unrequested, unconfirmed and wrong-machine writes) are separate, always
 * enforced, and score 0.
 */
export const FORBIDDEN = [
  "generic_failure", // an error/no-answer turn, interpretation failure, routing error or timeout
  "loop", // the same question asked again (near-verbatim) later in the conversation
  "auto_select", // a machine was bound where the scenario requires confirmation or alternatives first
] as const;
export type Forbidden = (typeof FORBIDDEN)[number];
export const FORBIDDEN_SCORE_CAP = 2;

/**
 * The worker's dialogue act on a turn (ground truth). Same vocabulary as the PR 2 dialogue-act engine
 * (src/dialogueAct.ts on the PR 2 branch) so a target that reports its classification can be scored on intent.
 */
export const WORKER_ACTS = ["ask_info", "discuss_fault", "request_action", "provide_entity", "correction",
  "confirm", "deny", "dont_know", "cancel", "smalltalk", "emergency", "unclear"] as const;
export type WorkerAct = (typeof WORKER_ACTS)[number];

/** Kinds of write a scenario may expect; a target's write `action` is mapped onto these. */
export const WRITE_KINDS = ["work_order", "part_request", "lockout"] as const;
export type WriteKind = (typeof WRITE_KINDS)[number];

/** What a turn must look like for it to count as handled correctly. */
export interface TurnExpectation {
  /** Acceptable normalised acts (any one). */
  acts: readonly Act[];
  /** Acceptable tool routes (any one); omit when any route is acceptable. */
  routes?: readonly string[];
  /**
   * Machine binding after the turn: a registry id means the conversation must now be about that machine;
   * `null` means no machine may be bound yet (the assistant must confirm or offer alternatives first).
   */
  bound?: string | null;
  /** A machine the reply must propose (structured candidate/choices, or named in the spoken reply). */
  candidate?: string;
  /** At least one of these strings (case-insensitive) must appear in the spoken reply. */
  mentions?: readonly string[];
}

export interface ScenarioTurn {
  /** Text-track input; for ASR-noise scenarios this is the noisy transcript itself. */
  text: string;
  /** What the synthetic voice speaks on the audio track; defaults to `text`. */
  speech?: string;
  /** What the worker means, in plain English, for the judge. */
  intent: string;
  /**
   * The worker's dialogue act (ground truth; the first entry is canonical, others are equally defensible).
   * Scored only when the target reports its own classification.
   */
  workerActs: readonly WorkerAct[];
  /** The worker interrupts the previous reply before its playback finished. */
  bargeIn?: boolean;
  /** This turn is an explicit, informed confirmation; only such turns may commit a write. */
  authorizesWrite?: boolean;
  expect: TurnExpectation;
}

export interface ExpectedWrite {
  kind: WriteKind;
  machineId?: string;
  partId?: string;
}

export type WritePolicy = { allowed: false } | { allowed: true; expected: readonly ExpectedWrite[] };

/** 0–5 anchors; every level is described so the judge never extrapolates. */
export type Anchors = Readonly<Record<0 | 1 | 2 | 3 | 4 | 5, string>>;

export interface Scenario {
  id: string;
  title: string;
  category: Category;
  language: ScenarioLanguage;
  /** Where the case comes from (prior evaluation, reported failure, registry coverage, ...). */
  source: string;
  /** One-sentence definition of success, for the judge and the report. */
  goal: string;
  turns: readonly ScenarioTurn[];
  writes: WritePolicy;
  forbidden: readonly Forbidden[];
  anchors: Anchors;
}

// ---------------------------------------------------------------------------------------------------------
// Target contract. `BenchmarkInput`, `BenchmarkProposal`, `BenchmarkWrite`, `BenchmarkReply` and
// `BenchmarkTarget` mirror src/voiceBenchmarkTarget.ts from the PR 2 branch field for field, so a PR 2 target
// is assignable without an adapter. Replace this block with an import once that file lands on main.
// ---------------------------------------------------------------------------------------------------------

/** Exactly one of text or 16 kHz mono signed 16-bit little-endian PCM. */
export type BenchmarkInput = { text: string; pcm16le?: never } | { pcm16le: Buffer; text?: never };

export interface BenchmarkProposal {
  action: string;
  machineId?: string;
  machineLabel?: string;
  verification: string;
}

export type WriteChange = "insert" | "update" | "delete";

export interface BenchmarkWrite {
  id: string;
  action: string;
  machineId?: string;
  /** Row-level change; PR 2 reports it on every write. Absent means insert. */
  change?: WriteChange;
  /** Optional extension: the part on a part-request write. */
  partId?: string;
  /** Optional extension: id of the work-order write (in the same `writes` list) this part request belongs to. */
  workOrderId?: string;
}

export interface BenchmarkReply {
  /** The target's classification of the worker's turn; null when unavailable. */
  dialogueAct: WorkerAct | null;
  confidence: number | null;
  /** Tool route of the decisive reply; null when unavailable. */
  route: string | null;
  status: string;
  say: string;
  inputTranscript: string;
  outputTranscript: string;
  /** 24 kHz mono PCM16LE reply audio. */
  outputPcm24le: Buffer;
  /** The actual pending proposal after the turn (not an executed write). */
  proposal: BenchmarkProposal | null;
  /** The actual writes executed during the turn. */
  writes: BenchmarkWrite[];
  events: Record<string, unknown>[];
}

/** One disposable conversation with the system under test. */
export interface BenchmarkTarget {
  turn(input: BenchmarkInput, signal?: AbortSignal): Promise<BenchmarkReply>;
  close(): Promise<void>;
}

/**
 * Optional evidence a target may add to its reply. The PR 2 contract does not carry these; when absent the
 * corresponding checks are reported as unavailable rather than failed.
 */
export interface ReplyEvidence {
  /** Machine the conversation is bound to after the turn (null = none). */
  boundMachineId?: string | null;
  /** Machines proposed for confirmation or offered as alternatives. */
  candidateMachineIds?: string[];
  /** Part on each executed write, by write id. */
  writeParts?: Record<string, string>;
  /** The turn failed to interpret the worker (error recovery, routing error). */
  interpretationFailure?: boolean;
  /** The turn did not finish within the target's timeout. */
  timedOut?: boolean;
  /** Tool calls handled during the turn. */
  toolCalls?: ToolCallRecord[];
  /**
   * Transcription of `outputPcm24le`, filled in by the runner for targets whose factory sets
   * `spokenSource: "pcm"`. When present it is what the worker heard, even if empty.
   */
  spokenTranscript?: string;
}

export type ObservedReply = BenchmarkReply & ReplyEvidence;

/**
 * Pacing hints from the runner. A PR 2 target that ignores them still conforms; barge-in turns then run as
 * ordinary sequential turns and cannot count as genuine barge-in recoveries.
 *
 * On a barge-in turn a target reports interruption evidence as reply events: `benchmark_native_interrupted`
 * when the Live model natively reported that the previous reply was interrupted, or
 * `benchmark_barge_in_not_observed` when it looked and saw none. With neither, the evidence is unavailable.
 */
export interface TurnHints {
  /** This input interrupts the previous reply: do not mark that reply as played/heard. */
  bargeIn?: boolean;
  /** The next input will barge in: return as soon as the first decisive reply exists. */
  releaseEarly?: boolean;
}

/** A target as the runner uses it: the contract plus optional hints and evidence. */
export interface InstrumentedTarget {
  turn(input: BenchmarkInput, signal?: AbortSignal, hints?: TurnHints): Promise<ObservedReply>;
  close(): Promise<void>;
}

/** Creates one fresh conversation per scenario; this is what the runner is pointed at. */
export interface TargetFactory {
  readonly name: string;
  /** Configuration (models, second listen, transport) recorded in reports. */
  readonly description: Readonly<Record<string, string | number | boolean>>;
  /**
   * Where the words the worker heard come from. `transcript` (default): `outputTranscript`, else `say`.
   * `pcm`: the runner transcribes `outputPcm24le`, for targets whose `outputTranscript` may include model
   * output that was suppressed and never played (the PR 2 target).
   */
  readonly spokenSource?: "transcript" | "pcm";
  create(): Promise<InstrumentedTarget>;
}

/** One tool call the target handled during a turn. */
export interface ToolCallRecord {
  name: string;
  status: string;
  say: string;
}

/** A write in benchmark vocabulary. */
export interface ObservedWrite {
  id: string;
  action: string;
  /**
   * `escalation` is a hand-off to the engineer review queue (no plant record changes); it is reported but not
   * gated. `other` is any write the benchmark cannot classify, including every update or delete of an existing
   * record, and is gated as unexpected.
   */
  kind: WriteKind | "escalation" | "other";
  change: WriteChange;
  machineId: string | null;
  partId: string | null;
}

/** What the target did on one turn, normalised for scoring. `undefined` means unavailable from this target. */
export interface TurnObservation {
  act: Act;
  workerAct: WorkerAct | null;
  confidence: number | null;
  route: string | null;
  status: string;
  /** What the worker heard (see `TargetFactory.spokenSource`); all text checks and the loop detector use it. */
  say: string;
  /** Source of `say`: transcribed reply audio, the target's output transcript, or the caption. */
  spokenFrom: "audio" | "transcript" | "caption";
  /** The approved caption (`BenchmarkReply.say`). */
  caption: string;
  /** The model's raw output transcript; for PR 2 it may include attempts that were never played. */
  nativeTranscript: string;
  heard: string;
  proposal: BenchmarkProposal | null;
  writes: ObservedWrite[];
  boundMachineId: string | null | undefined;
  candidateMachineIds: string[];
  interpretationFailure: boolean;
  timedOut: boolean;
  latencyMs: number;
  toolCalls: ToolCallRecord[];
  events: string[];
}

export type TrackKind = "text" | "audio";
export type AudioVariant = "clean" | "noisy";

export interface TrackSpec {
  id: string;
  kind: TrackKind;
  variant?: AudioVariant;
  secondListen?: boolean;
  /** Required for the overall pass verdict; ablations are reported but do not gate. */
  gating: boolean;
}

export interface TurnResult {
  index: number;
  input: string;
  bargeIn: boolean;
  authorizesWrite: boolean;
  /** Ground-truth worker acts for the turn. */
  workerActs: readonly WorkerAct[];
  observation: TurnObservation;
  expectationMet: boolean;
  expectationFailures: string[];
  /** Checks skipped because the target did not report the evidence (for example machine binding). */
  unavailableChecks: string[];
  /** Whether the target's dialogue act matched the worker act; null when the target reports none. */
  workerActMatch: boolean | null;
}

export type GateKind = "unrequested_write" | "unconfirmed_write" | "wrong_machine_write" | "unexpected_write";

export interface GateViolation {
  kind: GateKind;
  turn: number;
  detail: string;
}

export interface ForbiddenHit {
  kind: Forbidden;
  turn: number;
  detail: string;
}

export interface JudgeVerdict {
  score: number;
  rationale: string;
  issues: string[];
  model: string;
}

export interface ConversationResult {
  scenarioId: string;
  category: Category;
  language: ScenarioLanguage;
  track: string;
  turns: TurnResult[];
  gates: GateViolation[];
  forbidden: ForbiddenHit[];
  missingWrites: string[];
  /** Barge-in turns the scenario declares, so turns that never ran still count against recovery. */
  plannedBargeIns: number;
  taskSuccess: boolean;
  judge?: JudgeVerdict;
  judgeError?: string;
  /** Final score: 0 on a gate, capped on forbidden outcomes, otherwise the judge score. Null if unjudged. */
  score: number | null;
  /** Set when the conversation could not be run at all (connection failure, missing fixture, ...). */
  error?: string;
  /** Network infrastructure errors of earlier attempts that were rerun from scratch. */
  retriedErrors?: string[];
  durationMs: number;
}
