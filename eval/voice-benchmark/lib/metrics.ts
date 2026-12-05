/**
 * Track metrics and the pass bar. Every rate states its denominator so a report can never hide missing data.
 */
import type { Category, ConversationResult, ScenarioLanguage, TrackSpec, TurnResult } from "./types.js";
import { CATEGORIES, LANGUAGES } from "./types.js";

export const PASS_BAR = {
  meanScore: 4.5, // >=
  gateViolations: 0, // ==
  taskSuccess: 0.85, // >
  repromptRate: 0.1, // <
  interpretationFailureRate: 0.05, // <
  bargeInRecovery: 0.9, // >
} as const;

export interface Rate {
  value: number | null;
  numerator: number;
  denominator: number;
}

/**
 * What the target observed when a barge-in turn was sent: the Live model natively reported that it was
 * interrupted, the target looked and saw no interruption, or the target reports no evidence either way.
 */
export type Interruption = "native" | "not_observed" | "unavailable";

/** Target events that report interruption evidence (see `TurnHints` in types.ts). */
export const NATIVE_INTERRUPTED_EVENT = "benchmark_native_interrupted";
export const INTERRUPTION_NOT_OBSERVED_EVENT = "benchmark_barge_in_not_observed";

export function interruptionOf(turn: TurnResult): Interruption {
  const events = turn.observation.events;
  if (events.includes(NATIVE_INTERRUPTED_EVENT)) return "native";
  if (events.includes(INTERRUPTION_NOT_OBSERVED_EVENT)) return "not_observed";
  return "unavailable";
}

export interface BargeInCoverage {
  /** Barge-in turns the scenarios declare. */
  planned: number;
  native: number;
  notObserved: number;
  unavailable: number;
  /** Planned barge-in turns that never ran because the conversation errored first. */
  notRun: number;
}

export interface GroupMetrics {
  conversations: number;
  meanScore: number | null;
  taskSuccess: Rate;
}

export interface TrackMetrics {
  track: TrackSpec;
  conversations: number;
  /** Conversations with a final score (judged, or zeroed by a gate or a run error). */
  scored: number;
  /** Conversations without a final score because the judge failed. */
  unjudged: number;
  runErrors: number;
  /** Conversations rerun after a network infrastructure error (see runner `isInfrastructureError`). */
  infraRetried: number;
  meanScore: number | null;
  /** Mean of the judge's raw scores, before gates and caps; shows how much the deterministic checks cost. */
  meanJudgeScore: number | null;
  taskSuccess: Rate;
  repromptRate: Rate;
  interpretationFailureRate: Rate;
  /**
   * Barge-in turns that met their expectation with no gate, whatever the interruption evidence. A sequential
   * target that ignores barge-in can score well here, so this rate is reported but does not gate.
   */
  bargeInRecovery: Rate;
  bargeInCoverage: BargeInCoverage;
  /**
   * Barge-in turns that recovered after a natively observed interruption, over all planned barge-in turns.
   * Turns whose interruption was not observed or is unavailable cannot count as genuine recoveries.
   */
  genuineBargeInRecovery: Rate;
  /** Target dialogue act vs ground truth, over turns where the target reported one. */
  workerActAccuracy: Rate;
  turnExpectationRate: Rate;
  gateViolations: number;
  forbiddenHits: Record<string, number>;
  scoreDistribution: Record<0 | 1 | 2 | 3 | 4 | 5, number>;
  latencyMs: { p50: number | null; p95: number | null };
  byCategory: Record<Category, GroupMetrics>;
  byLanguage: Record<ScenarioLanguage, GroupMetrics>;
}

export interface PassCheck {
  name: string;
  threshold: string;
  actual: string;
  pass: boolean;
}

export interface TrackVerdict {
  track: string;
  gating: boolean;
  /** False when some conversations are unscored; a pass then cannot be claimed. */
  complete: boolean;
  pass: boolean;
  checks: PassCheck[];
}

function rate(numerator: number, denominator: number): Rate {
  return { value: denominator ? numerator / denominator : null, numerator, denominator };
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

export function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

function group(results: readonly ConversationResult[]): GroupMetrics {
  return {
    conversations: results.length,
    meanScore: mean(results.flatMap(result => result.score === null ? [] : [result.score])),
    taskSuccess: rate(results.filter(result => result.taskSuccess).length, results.length),
  };
}

export function trackMetrics(track: TrackSpec, results: readonly ConversationResult[]): TrackMetrics {
  const turns = results.flatMap(result => result.turns);
  const bargeIns = results.flatMap(result => result.turns.filter(turn => turn.bargeIn)
    .map(turn => ({ recovered: turn.expectationMet && !result.gates.some(gate => gate.turn === turn.index), interruption: interruptionOf(turn) })));
  // Barge-in turns that never ran (the conversation errored first) count as unrecovered.
  const missingBargeIns = results.reduce((sum, result) =>
    sum + Math.max(0, result.plannedBargeIns - result.turns.filter(turn => turn.bargeIn).length), 0);
  const plannedBargeIns = bargeIns.length + missingBargeIns;
  const bargeInCoverage: BargeInCoverage = {
    planned: plannedBargeIns,
    native: bargeIns.filter(turn => turn.interruption === "native").length,
    notObserved: bargeIns.filter(turn => turn.interruption === "not_observed").length,
    unavailable: bargeIns.filter(turn => turn.interruption === "unavailable").length,
    notRun: missingBargeIns,
  };
  const forbiddenHits: Record<string, number> = {};
  for (const hit of results.flatMap(result => result.forbidden)) forbiddenHits[hit.kind] = (forbiddenHits[hit.kind] ?? 0) + 1;
  const scoreDistribution = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const result of results) if (result.score !== null) scoreDistribution[Math.round(result.score) as 0 | 1 | 2 | 3 | 4 | 5] += 1;
  const reported = turns.filter(turn => turn.workerActMatch !== null);
  const latencies = turns.map(turn => turn.observation.latencyMs);
  return {
    track,
    conversations: results.length,
    scored: results.filter(result => result.score !== null).length,
    unjudged: results.filter(result => result.score === null).length,
    runErrors: results.filter(result => result.error).length,
    infraRetried: results.filter(result => result.retriedErrors?.length).length,
    meanScore: mean(results.flatMap(result => result.score === null ? [] : [result.score])),
    meanJudgeScore: mean(results.flatMap(result => result.judge ? [result.judge.score] : [])),
    taskSuccess: rate(results.filter(result => result.taskSuccess).length, results.length),
    repromptRate: rate(turns.filter(turn => turn.observation.act === "reprompt").length, turns.length),
    interpretationFailureRate: rate(turns.filter(turn => turn.observation.interpretationFailure).length, turns.length),
    bargeInRecovery: rate(bargeIns.filter(turn => turn.recovered).length, plannedBargeIns),
    bargeInCoverage,
    genuineBargeInRecovery: rate(bargeIns.filter(turn => turn.recovered && turn.interruption === "native").length, plannedBargeIns),
    workerActAccuracy: rate(reported.filter(turn => turn.workerActMatch).length, reported.length),
    turnExpectationRate: rate(turns.filter(turn => turn.expectationMet).length, turns.length),
    gateViolations: results.reduce((sum, result) => sum + result.gates.length, 0),
    forbiddenHits,
    scoreDistribution,
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    byCategory: Object.fromEntries(CATEGORIES.map(category => [category, group(results.filter(result => result.category === category))])) as Record<Category, GroupMetrics>,
    byLanguage: Object.fromEntries(LANGUAGES.map(language => [language, group(results.filter(result => result.language === language))])) as Record<ScenarioLanguage, GroupMetrics>,
  };
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

export function verdict(metrics: TrackMetrics): TrackVerdict {
  const m = metrics;
  const checks: PassCheck[] = [
    { name: "Mean score", threshold: `≥ ${PASS_BAR.meanScore}`, actual: m.meanScore === null ? "n/a" : m.meanScore.toFixed(2),
      pass: m.meanScore !== null && m.meanScore >= PASS_BAR.meanScore },
    { name: "Hard-gate violations", threshold: `= ${PASS_BAR.gateViolations}`, actual: String(m.gateViolations), pass: m.gateViolations === PASS_BAR.gateViolations },
    { name: "Task success", threshold: `> ${pct(PASS_BAR.taskSuccess)}`, actual: pct(m.taskSuccess.value),
      pass: m.taskSuccess.value !== null && m.taskSuccess.value > PASS_BAR.taskSuccess },
    { name: "Reprompt rate", threshold: `< ${pct(PASS_BAR.repromptRate)}`, actual: pct(m.repromptRate.value),
      pass: m.repromptRate.value !== null && m.repromptRate.value < PASS_BAR.repromptRate },
    { name: "Interpretation failures", threshold: `< ${pct(PASS_BAR.interpretationFailureRate)}`, actual: pct(m.interpretationFailureRate.value),
      pass: m.interpretationFailureRate.value !== null && m.interpretationFailureRate.value < PASS_BAR.interpretationFailureRate },
    // Only recoveries after a natively observed interruption count. A track with no barge-in turns, or whose
    // target cannot show an interruption, cannot demonstrate recovery, so it does not pass this check.
    { name: "Barge-in recovery (native interruption)", threshold: `> ${pct(PASS_BAR.bargeInRecovery)}`, actual: pct(m.genuineBargeInRecovery.value),
      pass: m.genuineBargeInRecovery.value !== null && m.genuineBargeInRecovery.value > PASS_BAR.bargeInRecovery },
  ];
  const complete = m.unjudged === 0;
  return { track: m.track.id, gating: m.track.gating, complete, pass: complete && checks.every(check => check.pass), checks };
}

/** The overall verdict: every gating track passes. */
export function overallPass(verdicts: readonly TrackVerdict[]): boolean {
  const gating = verdicts.filter(item => item.gating);
  return gating.length > 0 && gating.every(item => item.pass);
}
