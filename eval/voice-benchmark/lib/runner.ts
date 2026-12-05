/**
 * Runs scenarios against a target on one track: one fresh conversation per scenario, bounded concurrency,
 * per-turn deterministic checks, then gates, forbidden outcomes and (optionally) the judge.
 */
import { loadFixture, readManifest, SAMPLE_RATE, type Manifest } from "./audio.js";
import type { Judge } from "./judge.js";
import { observe } from "./observe.js";
import { checkTurn, scoreConversation, withJudge } from "./score.js";
import { OUTPUT_SAMPLE_RATE, type SpeechTranscriber } from "./transcribe.js";
import type { BenchmarkInput, ConversationResult, ObservedReply, Scenario, TargetFactory, TrackSpec, TurnResult } from "./types.js";

export interface RunOptions {
  track: TrackSpec;
  /** Factory for this track's target (second listen and transport are the factory's concern). */
  factory: TargetFactory;
  judge?: Judge;
  /** Transcribes reply audio; required when the factory's `spokenSource` is `pcm`. */
  transcriber?: SpeechTranscriber;
  concurrency?: number;
  /** Hard backstop per turn; a turn that exceeds it aborts the conversation as a run error. */
  turnAbortMs?: number;
  audioDir?: string;
  /** Deadline for creating a target, i.e. connecting to Live (default 60 s). */
  createTimeoutMs?: number;
  /** Deadline for closing a target (default 15 s); a close that hangs is abandoned, not awaited. */
  closeTimeoutMs?: number;
  /** Extra attempts for a conversation that failed on network infrastructure (default 2). */
  infraRetries?: number;
  /** Base backoff before an infrastructure retry; doubles per attempt (default 2000 ms). */
  infraRetryDelayMs?: number;
  /** Clocks for suspension detection; injectable for tests. */
  clock?: Clock;
  log?: (line: string) => void;
}

/**
 * Wall time keeps running while the host sleeps; the monotonic clock (mach_absolute_time / CLOCK_MONOTONIC)
 * does not. A gap between the two means the machine was suspended mid-conversation, which stalls timers and
 * kills sockets: an infrastructure fault, not a property of the system under test.
 */
export interface Clock {
  wall(): number;
  monotonic(): number;
}

const SYSTEM_CLOCK: Clock = { wall: () => Date.now(), monotonic: () => performance.now() };

/** Suspensions shorter than this are timer jitter, not sleep. */
const SUSPEND_THRESHOLD_MS = 5_000;

/**
 * Network-level failures that say nothing about the system under test: DNS, connection resets and refusals,
 * credential refreshes, and the harness's own reply transcription. Timeouts and Live connection closes are
 * deliberately absent: they can be caused by the system itself, so they stay as run errors.
 */
const INFRA_ERROR = /\b(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|socket hang up|fetch failed)\b|oauth2\.googleapis\.com\/token|^target connect timed out|^host suspended|^spoken transcription (failed|timed out)/i;

/** Grace beyond the turn signal before a turn that ignores its abort is abandoned. */
const TURN_GRACE_MS = 15_000;
/** Backstop over the transcriber's own per-attempt timeouts and retries. */
const TRANSCRIBE_DEADLINE_MS = 240_000;

/**
 * Rejects with `${label} timed out after N ms` unless the promise settles first. Every await on the target goes
 * through this, so a hung network call cannot stall a whole benchmark run.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export function isInfrastructureError(message: string): boolean {
  return INFRA_ERROR.test(message);
}

/** The input a scenario turn sends on a track. */
export function turnInput(scenario: Scenario, index: number, track: TrackSpec, audio?: { dir: string; manifest: Manifest }): BenchmarkInput {
  const turn = scenario.turns[index]!;
  if (track.kind === "text") return { text: turn.text };
  if (!audio || !track.variant) throw new Error(`audio track ${track.id} needs fixtures and a variant`);
  return { pcm16le: loadFixture(audio.dir, audio.manifest, scenario, turn, track.variant) };
}

/**
 * Runs one scenario, rerunning it from scratch (fresh target, fresh in-memory store) when it failed on network
 * infrastructure. Retried errors are kept on the result so reports show them.
 */
/**
 * The transcriber for targets that report spoken behaviour as audio, else undefined. Such a target cannot be
 * scored without one, so this throws before any model call.
 */
function spokenTranscriber(options: RunOptions): SpeechTranscriber | undefined {
  if (options.factory.spokenSource !== "pcm") return undefined;
  if (!options.transcriber) throw new Error(`target ${options.factory.name} reports spoken behaviour as audio; a transcriber is required`);
  return options.transcriber;
}

export async function runConversation(scenario: Scenario, options: RunOptions, audio?: { dir: string; manifest: Manifest }): Promise<ConversationResult> {
  spokenTranscriber(options);
  const retries = options.infraRetries ?? 2;
  const retriedErrors: string[] = [];
  for (let attempt = 0; ; attempt++) {
    const result = await attemptConversation(scenario, options, audio);
    if (!result.error || !isInfrastructureError(result.error) || attempt >= retries) {
      return retriedErrors.length ? { ...result, retriedErrors } : result;
    }
    retriedErrors.push(result.error);
    options.log?.(`[${options.track.id}] ${scenario.id} retrying after infrastructure error: ${result.error}`);
    await new Promise(resolve => setTimeout(resolve, (options.infraRetryDelayMs ?? 2000) * 2 ** attempt));
  }
}

async function attemptConversation(scenario: Scenario, options: RunOptions, audio?: { dir: string; manifest: Manifest }): Promise<ConversationResult> {
  const clock = options.clock ?? SYSTEM_CLOCK;
  const wallStart = clock.wall();
  const monotonicStart = clock.monotonic();
  const started = Date.now();
  const turns: TurnResult[] = [];
  let error: string | undefined;
  const transcriber = spokenTranscriber(options);
  const replies: { index: number; reply: ObservedReply; latencyMs: number }[] = [];
  let target;
  try {
    target = await withDeadline(options.factory.create(), options.createTimeoutMs ?? 60_000, "target connect");
    for (let index = 0; index < scenario.turns.length; index++) {
      const spec = scenario.turns[index]!;
      const input = turnInput(scenario, index, options.track, audio);
      const next = scenario.turns[index + 1];
      const turnAbortMs = options.turnAbortMs ?? 120_000;
      const signal = AbortSignal.timeout(turnAbortMs);
      const turnStarted = Date.now();
      const reply = await withDeadline(target.turn(input, signal, { bargeIn: !!spec.bargeIn, releaseEarly: !!next?.bargeIn }),
        turnAbortMs + TURN_GRACE_MS, `turn ${index + 1}`);
      // Latency is measured from the end of the worker's input, so audio duration does not count.
      const inputMs = input.pcm16le ? (input.pcm16le.length / 2 / SAMPLE_RATE) * 1000 : 0;
      replies.push({ index, reply, latencyMs: Math.max(0, Date.now() - turnStarted - inputMs) });
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    if (target) await withDeadline(target.close(), options.closeTimeoutMs ?? 15_000, "target close").catch(() => undefined);
  }
  // Observation waits until every input has been driven: transcribing an early-released reply before the
  // barge-in input would give that reply time to finish playing, so no interruption could happen.
  for (const { index, reply, latencyMs } of replies) {
    if (transcriber) {
      try {
        reply.spokenTranscript = await withDeadline(transcriber.transcribe(reply.outputPcm24le, OUTPUT_SAMPLE_RATE),
          TRANSCRIBE_DEADLINE_MS, "spoken transcription");
      } catch (caught) {
        // A system fault that already ended the conversation stays the reported error.
        error ??= caught instanceof Error ? caught.message : String(caught);
        break;
      }
    }
    const spec = scenario.turns[index]!;
    const observation = observe(reply, latencyMs);
    const check = checkTurn(spec, observation);
    turns.push({
      index, input: spec.speech && options.track.kind === "audio" ? spec.speech : spec.text,
      bargeIn: !!spec.bargeIn, authorizesWrite: !!spec.authorizesWrite, workerActs: spec.workerActs, observation,
      expectationMet: check.expectationFailures.length === 0, ...check,
    });
  }
  const suspendedMs = (clock.wall() - wallStart) - (clock.monotonic() - monotonicStart);
  if (suspendedMs > SUSPEND_THRESHOLD_MS) error = `host suspended for ${Math.round(suspendedMs / 1000)} s during the conversation${error ? ` (${error})` : ""}`;
  const result = scoreConversation(scenario, options.track.id, turns, Date.now() - started, error);
  if (!options.judge || result.error) return result;
  try {
    return withJudge(result, await options.judge.judge(scenario, result));
  } catch (caught) {
    return withJudge(result, undefined, caught instanceof Error ? caught.message : String(caught));
  }
}

/** Runs every scenario on the track; results keep the scenario order regardless of completion order. */
export async function runTrack(scenarios: readonly Scenario[], options: RunOptions): Promise<ConversationResult[]> {
  spokenTranscriber(options);
  const audio = options.track.kind === "audio"
    ? { dir: options.audioDir ?? "eval/voice-benchmark/audio", manifest: readManifest(options.audioDir ?? "eval/voice-benchmark/audio") }
    : undefined;
  const results: ConversationResult[] = new Array(scenarios.length);
  let next = 0;
  const worker = async () => {
    while (next < scenarios.length) {
      const index = next++;
      const scenario = scenarios[index]!;
      const result = await runConversation(scenario, options, audio);
      results[index] = result;
      options.log?.(`[${options.track.id}] ${scenario.id} score=${result.score ?? "?"} task=${result.taskSuccess ? "ok" : "fail"}`
        + `${result.gates.length ? ` gates=${result.gates.map(gate => gate.kind).join(",")}` : ""}${result.error ? ` error=${result.error}` : ""}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, scenarios.length)) }, worker));
  return results;
}
