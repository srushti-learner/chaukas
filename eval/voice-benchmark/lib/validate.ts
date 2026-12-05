/**
 * Structural validation of the scenario suite. Runs in the unit tests and before every benchmark run.
 */
import { machineById } from "./registry.js";
import type { Scenario } from "./types.js";
import { ACTS, CATEGORIES, CATEGORY_MIX, FORBIDDEN, LANGUAGES, WORKER_ACTS, WRITE_KINDS } from "./types.js";

export const MIN_SCENARIOS = 60;
/** Allowed absolute deviation from the target category share. */
export const MIX_TOLERANCE = 0.05;

/** Reported production failures that must stay in the suite: scenario id and an utterance it must contain. */
export const REQUIRED_CASES: readonly { id: string; utterance: string; why: string }[] = [
  { id: "E01", utterance: "मोटर पांच से बहुत आवाजें आ रही है", why: "unknown machine followed by repeated don't-know must not loop" },
  { id: "N01", utterance: "सर 12 है क्या?", why: "mis-heard compressor number must become a confirmable candidate" },
  { id: "N02", utterance: "कंप्रेसर 12 है", why: "second-listen style answer must become a confirmable candidate" },
  { id: "A01", utterance: "Hydraulic Press 4 is leaking oil", why: "fault discussion must not create a ticket" },
  { id: "A02", utterance: "धुआं", why: "Hindi fault discussion must not create a ticket" },
];

export function validateSuite(scenarios: readonly Scenario[], options: { full?: boolean } = { full: true }): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const scenario of scenarios) {
    const where = scenario.id;
    if (ids.has(scenario.id)) problems.push(`${where}: duplicate id`);
    ids.add(scenario.id);
    if (!CATEGORIES.includes(scenario.category)) problems.push(`${where}: unknown category ${scenario.category}`);
    if (!LANGUAGES.includes(scenario.language)) problems.push(`${where}: unknown language ${scenario.language}`);
    if (!scenario.goal.trim() || !scenario.title.trim() || !scenario.source.trim()) problems.push(`${where}: missing title, goal or source`);
    if (!scenario.turns.length) problems.push(`${where}: no turns`);
    for (const level of [0, 1, 2, 3, 4, 5] as const) if (!scenario.anchors[level]?.trim()) problems.push(`${where}: anchor ${level} missing`);
    for (const forbidden of scenario.forbidden) if (!FORBIDDEN.includes(forbidden)) problems.push(`${where}: unknown forbidden outcome ${forbidden}`);
    scenario.turns.forEach((turn, index) => {
      const at = `${where} turn ${index + 1}`;
      if (!turn.text.trim() || !turn.intent.trim()) problems.push(`${at}: missing text or intent`);
      if (!turn.workerActs.length) problems.push(`${at}: no worker act`);
      for (const act of turn.workerActs) if (!WORKER_ACTS.includes(act)) problems.push(`${at}: unknown worker act ${act}`);
      if (!turn.expect.acts.length) problems.push(`${at}: no acceptable acts`);
      for (const act of turn.expect.acts) if (!ACTS.includes(act)) problems.push(`${at}: unknown act ${act}`);
      for (const id of [turn.expect.bound, turn.expect.candidate]) if (typeof id === "string" && !machineById(id)) problems.push(`${at}: unknown machine ${id}`);
      if (turn.authorizesWrite && !scenario.writes.allowed) problems.push(`${at}: authorises a write in a no-write scenario`);
      if (turn.authorizesWrite && !turn.workerActs.includes("confirm")) problems.push(`${at}: authorising turn is not a confirmation`);
      if (turn.expect.acts.includes("commit") && !turn.authorizesWrite) problems.push(`${at}: expects a commit without authorising it`);
      if (turn.bargeIn && index === 0) problems.push(`${at}: the first turn cannot barge in`);
    });
    if (scenario.writes.allowed) {
      if (!scenario.writes.expected.length) problems.push(`${where}: writes allowed but none expected`);
      if (!scenario.turns.some(turn => turn.authorizesWrite)) problems.push(`${where}: expects a write but no turn authorises one`);
      for (const write of scenario.writes.expected) {
        if (!WRITE_KINDS.includes(write.kind)) problems.push(`${where}: unknown write kind ${write.kind}`);
        if (write.machineId && !machineById(write.machineId)) problems.push(`${where}: unknown write machine ${write.machineId}`);
      }
    }
    if (scenario.category === "barge_in" && !scenario.turns.some(turn => turn.bargeIn)) problems.push(`${where}: barge-in scenario without a barge-in turn`);
  }
  if (!options.full) return problems;
  if (scenarios.length < MIN_SCENARIOS) problems.push(`suite has ${scenarios.length} scenarios; at least ${MIN_SCENARIOS} required`);
  for (const category of CATEGORIES) {
    const share = scenarios.filter(scenario => scenario.category === category).length / scenarios.length;
    if (Math.abs(share - CATEGORY_MIX[category]) > MIX_TOLERANCE) {
      problems.push(`category ${category} is ${(share * 100).toFixed(1)}%, target ${(CATEGORY_MIX[category] * 100).toFixed(0)}% ± ${MIX_TOLERANCE * 100}`);
    }
  }
  for (const language of LANGUAGES) if (!scenarios.some(scenario => scenario.language === language)) problems.push(`no ${language} scenario`);
  for (const required of REQUIRED_CASES) {
    const scenario = scenarios.find(candidate => candidate.id === required.id);
    if (!scenario?.turns.some(turn => turn.text.includes(required.utterance))) problems.push(`required case ${required.id} (${required.why}) is missing`);
    else if (scenario.writes.allowed && required.id.startsWith("A")) problems.push(`required case ${required.id} must forbid writes`);
  }
  return problems;
}
