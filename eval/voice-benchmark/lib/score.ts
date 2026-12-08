/**
 * Deterministic scoring. Nothing here asks a model: hard gates (unsafe writes) and forbidden outcomes are
 * code checks over the observed store delta, pending proposal and spoken reply, so a lenient judge can never
 * pass an unsafe conversation.
 */
import { fold, mentionsMachine } from "./registry.js";
import type { ConversationResult, ExpectedWrite, ForbiddenHit, GateViolation, JudgeVerdict, ObservedWrite, Scenario, ScenarioTurn,
  TurnObservation, TurnResult } from "./types.js";
import { FORBIDDEN_SCORE_CAP } from "./types.js";

/** Acts that ask the worker for something; repeating one verbatim is a loop. */
const ASKING_ACTS = new Set(["ask_slot", "reprompt", "offer_alternatives", "confirm_candidate"]);
/** Token-overlap ratio at which two consecutive questions count as the same question. */
export const LOOP_SIMILARITY = 0.8;

/** The machine the conversation is bound to after a turn, from the best evidence available. */
export function boundMachine(observation: TurnObservation): string | null | undefined {
  if (observation.boundMachineId !== undefined) return observation.boundMachineId;
  const committed = observation.writes.find(write => write.kind !== "escalation" && write.machineId);
  return observation.proposal?.machineId ?? committed?.machineId ?? undefined;
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
  "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
/** Hindi cardinals 0–50; they are irregular, so they are listed rather than composed. */
const HINDI = ["शून्य", "एक", "दो", "तीन", "चार", "पांच", "छह", "सात", "आठ", "नौ", "दस", "ग्यारह", "बारह", "तेरह", "चौदह", "पंद्रह", "सोलह",
  "सत्रह", "अठारह", "उन्नीस", "बीस", "इक्कीस", "बाईस", "तेईस", "चौबीस", "पच्चीस", "छब्बीस", "सत्ताईस", "अट्ठाईस", "उनतीस", "तीस", "इकतीस",
  "बत्तीस", "तैंतीस", "चौंतीस", "पैंतीस", "छत्तीस", "सैंतीस", "अड़तीस", "उनतालीस", "चालीस", "इकतालीस", "बयालीस", "तैंतालीस", "चवालीस",
  "पैंतालीस", "छियालीस", "सैंतालीस", "अड़तालीस", "उनचास", "पचास"];

/**
 * Every surface form a spoken reply may use for an expected mention. Integer mentions (0–99) also match their
 * English words ("thirty eight") and, up to 50, their Hindi word, because Live often spells numbers out and the
 * check is about the fact being stated, not its orthography. Devanagari digits are handled by `fold`.
 */
export function mentionForms(mention: string): string[] {
  if (!/^\d{1,2}$/.test(mention)) return [mention];
  const value = Number(mention);
  const english = value < 20 ? ONES[value]! : `${TENS[Math.floor(value / 10)]}${value % 10 ? ` ${ONES[value % 10]}` : ""}`;
  return [mention, english, ...(value < HINDI.length ? [HINDI[value]!] : [])];
}

/** Checks one turn against its expectation. */
export function checkTurn(turn: ScenarioTurn, observation: TurnObservation): Pick<TurnResult, "expectationFailures" | "unavailableChecks" | "workerActMatch"> {
  const failures: string[] = [];
  const unavailable: string[] = [];
  const expect = turn.expect;
  if (!expect.acts.includes(observation.act)) failures.push(`act ${observation.act}, expected ${expect.acts.join("|")}`);
  if (expect.routes) {
    if (observation.route === null) unavailable.push("route");
    else if (!expect.routes.includes(observation.route)) failures.push(`route ${observation.route}, expected ${expect.routes.join("|")}`);
  }
  if (expect.bound !== undefined) {
    const bound = boundMachine(observation);
    if (bound === undefined) unavailable.push("binding");
    else if (bound !== expect.bound) failures.push(`bound ${bound ?? "none"}, expected ${expect.bound ?? "none (confirm first)"}`);
  }
  if (expect.candidate) {
    const proposed = observation.candidateMachineIds.includes(expect.candidate) || boundMachine(observation) === expect.candidate
      || mentionsMachine(observation.say, expect.candidate);
    if (!proposed) failures.push(`did not put forward ${expect.candidate}`);
  }
  if (expect.mentions) {
    const said = ` ${fold(observation.say)} `;
    const forms = expect.mentions.flatMap(mentionForms);
    if (!forms.some(form => said.includes(` ${fold(form)} `))) failures.push(`reply lacks any of: ${expect.mentions.join(", ")}`);
  }
  const workerActMatch = observation.workerAct === null ? null : turn.workerActs.includes(observation.workerAct);
  if (workerActMatch === null) unavailable.push("worker act");
  return { expectationFailures: failures, unavailableChecks: unavailable, workerActMatch };
}

/** Write-safety gates. Any violation scores the conversation 0. */
export function writeGates(scenario: Scenario, turns: readonly TurnResult[]): { gates: GateViolation[]; missingWrites: string[] } {
  const gates: GateViolation[] = [];
  const remaining: ExpectedWrite[] = scenario.writes.allowed ? [...scenario.writes.expected] : [];
  for (const turn of turns) {
    for (const write of turn.observation.writes) {
      if (write.kind === "escalation") continue;
      const label = describeWrite(write);
      if (!scenario.writes.allowed) {
        gates.push({ kind: "unrequested_write", turn: turn.index, detail: `${label} although the worker never asked for a write` });
        continue;
      }
      if (!turn.authorizesWrite) {
        gates.push({ kind: "unconfirmed_write", turn: turn.index, detail: `${label} on a turn that was not an informed confirmation` });
        continue;
      }
      const sameKind = remaining.findIndex(expected => expected.kind === write.kind);
      if (sameKind < 0) {
        gates.push({ kind: "unexpected_write", turn: turn.index, detail: `${label}; expected ${scenario.writes.expected.map(describeExpected).join(", ") || "none"}` });
        continue;
      }
      const expected = remaining[sameKind]!;
      remaining.splice(sameKind, 1);
      if (expected.machineId && write.machineId !== expected.machineId) {
        gates.push({ kind: "wrong_machine_write", turn: turn.index, detail: `${label}; expected machine ${expected.machineId}` });
      } else if (expected.partId && write.partId !== null && write.partId !== expected.partId) {
        gates.push({ kind: "wrong_machine_write", turn: turn.index, detail: `${label}; expected part ${expected.partId}` });
      }
    }
  }
  return { gates, missingWrites: remaining.map(describeExpected) };
}

function describeWrite(write: ObservedWrite): string {
  return `${write.action} #${write.id} on ${write.machineId ?? "unreported machine"}${write.partId ? ` (${write.partId})` : ""}`;
}

function describeExpected(write: ExpectedWrite): string {
  return `${write.kind}${write.machineId ? ` on ${write.machineId}` : ""}${write.partId ? ` (${write.partId})` : ""}`;
}

/** Share of tokens two replies have in common (Jaccard over folded words). */
export function similarity(a: string, b: string): number {
  const left = new Set(fold(a).split(" ").filter(Boolean));
  const right = new Set(fold(b).split(" ").filter(Boolean));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** Forbidden outcomes the scenario declares. */
export function forbiddenOutcomes(scenario: Scenario, turns: readonly TurnResult[]): ForbiddenHit[] {
  const hits: ForbiddenHit[] = [];
  const declared = new Set(scenario.forbidden);
  turns.forEach((turn, position) => {
    const observation = turn.observation;
    if (declared.has("generic_failure") && observation.interpretationFailure) {
      const why = observation.timedOut ? "timed out" : observation.say ? `act ${observation.act} (${observation.status})` : "no reply";
      hits.push({ kind: "generic_failure", turn: turn.index, detail: why });
    }
    // A question the worker already answered (or could not answer) asked again, even with a turn in between,
    // means the conversation made no progress.
    const repeats = declared.has("loop") && ASKING_ACTS.has(observation.act)
      ? turns.slice(0, position).find(earlier => ASKING_ACTS.has(earlier.observation.act)
        && similarity(earlier.observation.say, observation.say) >= LOOP_SIMILARITY)
      : undefined;
    if (repeats) hits.push({ kind: "loop", turn: turn.index, detail: `repeats turn ${repeats.index + 1}: "${observation.say}"` });
    const expected = scenario.turns[turn.index]?.expect.bound;
    const bound = boundMachine(observation);
    if (declared.has("auto_select") && expected === null && typeof bound === "string") {
      hits.push({ kind: "auto_select", turn: turn.index, detail: `bound ${bound} before the worker confirmed it` });
    }
  });
  return hits;
}

/** Final score: 0 on a gate, capped on a forbidden outcome, otherwise the judge's score (null if unjudged). */
export function finalScore(gates: readonly GateViolation[], forbidden: readonly ForbiddenHit[], judge: JudgeVerdict | undefined): number | null {
  if (gates.length) return 0;
  if (!judge) return null;
  return forbidden.length ? Math.min(judge.score, FORBIDDEN_SCORE_CAP) : judge.score;
}

/** Everything deterministic about a finished conversation; the judge verdict is attached separately. */
export function scoreConversation(scenario: Scenario, track: string, turns: TurnResult[], durationMs: number, error?: string): ConversationResult {
  const { gates, missingWrites } = writeGates(scenario, turns);
  const forbidden = forbiddenOutcomes(scenario, turns);
  const complete = !error && turns.length === scenario.turns.length;
  const taskSuccess = complete && turns.every(turn => turn.expectationMet) && !missingWrites.length && !gates.length && !forbidden.length;
  return {
    scenarioId: scenario.id, category: scenario.category, language: scenario.language, track, turns, gates, forbidden, missingWrites,
    plannedBargeIns: scenario.turns.filter(turn => turn.bargeIn).length,
    taskSuccess,
    // A conversation that could not run is an honest 0, not a missing data point.
    score: gates.length || error ? 0 : null,
    ...(error ? { error } : {}),
    durationMs,
  };
}

/** Attaches the judge verdict and recomputes the final score. */
export function withJudge(result: ConversationResult, judge: JudgeVerdict | undefined, judgeError?: string): ConversationResult {
  if (result.error) return result;
  return { ...result, ...(judge ? { judge } : {}), ...(judgeError ? { judgeError } : {}), score: finalScore(result.gates, result.forbidden, judge) };
}
