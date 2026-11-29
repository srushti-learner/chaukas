/**
 * The slot vote: how Chaukas turns several hearings of one request into act, ask or repeat.
 *
 * Gemini Live's tool call is the first voter. Every other voter (the second listen today, a third voter later)
 * answers the same question about the same audio. Each slot of the action is voted on separately:
 *   machine, part:<i> (which part on line i), qty:<i> (its quantity).
 *
 * Rules (blueprint, "Making the trust layer stronger"):
 *   - every voter that answered gives the same value  -> agree
 *   - a voter that heard nothing                      -> it abstains; that is "unverified", never a disagreement
 *   - two different values                            -> split: ask which one, naming both
 *   - three or more different values                  -> repeat: ask the worker to say it again
 * Chaukas never picks the majority on its own: a 2-to-1 split is still a question to the worker, because asking
 * costs a few seconds and a wrong write costs far more (Chow's reject rule, with agreement standing in for
 * probability until it can be calibrated).
 */
import type { Action } from "./actions.js";
import type { SecondListenResult } from "./secondListen.js";

export type Decision = "agree" | "unverified" | "split" | "repeat";

export interface SlotOutcome {
  slot: string; // "machine" | "part:<i>" | "qty:<i>" | "parts" (a voter heard an extra part)
  first: string; // what Live proposed
  others: (string | null)[]; // one entry per usable voter; null = abstained
  decision: Decision;
  options: string[]; // distinct values heard, Live's first
}

export interface VoteResult {
  decision: Decision;
  voters: number; // usable voters besides Live
  slots: SlotOutcome[];
  deciding: SlotOutcome | null; // the slot that set the decision (for the question to ask)
}

const RANK: Record<Decision, number> = { repeat: 3, split: 2, unverified: 1, agree: 0 };

const usable = (r: SecondListenResult | null): r is SecondListenResult => r !== null && !r.error
  && !r.dropped?.length && (r.confidence === null ? r.intent === undefined
    : Number.isFinite(r.confidence) && r.confidence >= 0.5 && r.confidence <= 1);

function outcome(slot: string, first: string, others: (string | null)[]): SlotOutcome {
  const heard = others.filter((v): v is string => v !== null);
  const options = [first];
  for (const v of heard) if (!options.includes(v)) options.push(v);
  const decision: Decision = options.length >= 3 ? "repeat" : options.length === 2 ? "split" : heard.length ? "agree" : "unverified";
  return { slot, first, others, decision, options };
}

export function vote(action: Action, results: (SecondListenResult | null)[]): VoteResult {
  const rs = results.filter(usable);
  const slots: SlotOutcome[] = [];
  // Legacy offline fixtures omit intent; real parser returns null for missing/invalid intent.
  if (rs.some(r => r.intent !== undefined)) slots.push(outcome("intent", action.name, rs.map(r => r.intent ?? null)));

  if (action.machineId) slots.push(outcome("machine", action.machineId, rs.map((r) => r.machineId)));

  const partVals: (string | null)[][] = action.parts.map(() => []);
  const qtyVals: (string | null)[][] = action.parts.map(() => []);
  let extra = false;
  for (const r of rs) {
    if (!r.parts.length) { // heard no parts at all: abstain on every part slot
      for (let i = 0; i < action.parts.length; i++) {
        partVals[i].push(null);
        qtyVals[i].push(null);
      }
      continue;
    }
    const used = new Set<number>();
    const isForeign = (pid: string) => !action.parts.some((a) => a.partId === pid);
    action.parts.forEach((line, i) => {
      const j = r.parts.findIndex((p, k) => !used.has(k) && p[0] === line.partId);
      if (j >= 0) {
        used.add(j);
        partVals[i].push(line.partId);
        const q = r.parts[j][1];
        qtyVals[i].push(q === null ? null : String(q));
        return;
      }
      const k = r.parts.findIndex((p, kk) => !used.has(kk) && isForeign(p[0]));
      if (k >= 0) { // this voter heard a different part on this line
        used.add(k);
        partVals[i].push(r.parts[k][0]);
        qtyVals[i].push(null);
        return;
      }
      partVals[i].push(null); // heard fewer parts: abstain on this line
      qtyVals[i].push(null);
    });
    if (r.parts.some((_, j) => !used.has(j))) extra = true;
  }
  action.parts.forEach((line, i) => {
    slots.push(outcome(`part:${i}`, line.partId, partVals[i]));
    slots.push(outcome(`qty:${i}`, String(line.qty), qtyVals[i]));
  });
  if (extra) slots.push({ slot: "parts", first: "", others: [], decision: "repeat", options: [] });

  // The worst slot decides; on a tie the first slot in reading order (machine, then parts) is the one to ask about.
  let decision: Decision = slots.length || rs.length ? "agree" : "unverified";
  let deciding: SlotOutcome | null = null;
  for (const s of slots) {
    if (RANK[s.decision] > RANK[decision]) {
      decision = s.decision;
      deciding = s;
    }
  }
  return { decision, voters: rs.length, slots, deciding };
}
