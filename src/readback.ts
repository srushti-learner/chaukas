/**
 * Read-back text and the fingerprint that binds a spoken confirm to one exact action.
 *
 * The fingerprint is a hash of the canonical action plus the master-data version. If the action changes
 * (correction, interruption) or the data changes before the confirm, the fingerprint no longer matches,
 * so an old "haan" can never approve a different action.
 */
import { createHash } from "node:crypto";
import { type Action, canonical } from "./actions.js";

/** JSON with object keys sorted, so the same action always hashes the same. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function fingerprint(action: Action, dataVersion: string): string {
  return sha256Hex(stableStringify({ a: canonical(action), v: dataVersion })).slice(0, 24);
}

const capitalize = (w: string) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w);

const DIGIT_NAMES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/**
 * Numbers are read digit by digit, as pilots and controllers do: "Press 14" -> "Press one four". This removes the
 * 14/40 and 15/50 confusion, the most common dangerous mishearing. The order card shows the digits on screen.
 */
export function spokenDigits(s: string): string {
  return s.replace(/\d+/g, (m) => [...m].map((d) => DIGIT_NAMES[Number(d)]).join(" "));
}

const hasDigits = (s: string) => /\d/.test(s);

/**
 * Active confirmation: instead of "haan", the worker says back the item most likely to be misheard, and
 * Chaukas checks it matches. `step` is the read-back step that asks for it.
 */
export interface Challenge {
  kind: "machine" | "part" | "quantity";
  expect: string; // record ID, or the quantity as digits
  prompt: string; // "machine number", "machine name", "part number", "part name", "quantity"
  step: number;
}

export function challengeFor(action: Action, maxQty: number): Challenge | null {
  if (action.name !== "request_lockout") {
    let big = -1;
    action.parts.forEach((p, i) => {
      if (p.qty > maxQty && (big < 0 || p.qty > action.parts[big].qty)) big = i;
    });
    if (big >= 0) return { kind: "quantity", expect: String(action.parts[big].qty), prompt: "quantity", step: big };
  }
  if (action.machineId) {
    return { kind: "machine", expect: action.machineId, prompt: hasDigits(action.machineLabel) ? "machine number" : "machine name", step: 0 };
  }
  const p = action.parts[0];
  if (p) return { kind: "part", expect: p.partId, prompt: hasDigits(p.partLabel) ? "part number" : "part name", step: 0 };
  return null;
}

/** One read-back step: what is said, and whether it ends with a challenge instead of "haan?". */
export interface Step {
  text: string;
  challenge: Challenge | null;
}

const partLine = (p: Action["parts"][number]) => `${spokenDigits(p.partLabel)}, quantity ${spokenDigits(String(p.qty))}`;

/**
 * The read-back, one order line per step: step 0 is the machine, the problem and the first part; every further
 * part line is its own step. Short read-backs are listened to; long ones are where people stop listening.
 */
export function readbackSteps(action: Action, opts: { confirmWord?: string; challenge?: Challenge | null } = {}): Step[] {
  const confirmWord = opts.confirmWord ?? "haan";
  const ch = opts.challenge ?? null;
  const m = spokenDigits(action.machineLabel);
  const lines: string[] = [];
  if (action.name === "report_breakdown") {
    let s = `${m}, ${action.issue.trim()}.`;
    if (action.parts[0]) s += ` ${partLine(action.parts[0])}.`;
    lines.push(s);
    for (const p of action.parts.slice(1)) lines.push(`Also ${partLine(p)}.`);
  } else if (action.name === "request_part") {
    const where = action.machineId ? `, for ${m}` : "";
    action.parts.forEach((p, i) => lines.push(i === 0 ? `${partLine(p)}${where}.` : `Also ${partLine(p)}.`));
  } else if (action.name === "request_lockout") {
    lines.push(`Lockout request for ${m}. It goes to the engineer for approval.`);
  } else {
    lines.push(`${action.name} ${m} ${action.parts.map(partLine).join("; ")}.`.replaceAll("  ", " "));
  }
  return lines.map((text, i) => {
    const challenge = ch && ch.step === i ? ch : null;
    const ask = challenge ? `To confirm, say the ${challenge.prompt}.` : `${capitalize(confirmWord)}?`;
    return { text: `${text} ${ask}`, challenge };
  });
}

/** The first read-back step with a plain "haan?" (kept for callers that need one line). */
export function readbackText(action: Action, confirmWord = "haan"): string {
  return readbackSteps(action, { confirmWord })[0].text;
}
