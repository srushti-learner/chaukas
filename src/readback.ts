/**
 * Read-back text and the fingerprint that binds a spoken confirm to one exact action.
 *
 * The fingerprint is a hash of the canonical action plus the master-data version. If the action changes
 * (correction, interruption) or the data changes before the confirm, the fingerprint no longer matches,
 * so an old "haan" can never approve a different action.
 */
import { createHash } from "node:crypto";
import { type Action, canonical } from "./actions.js";
import { asciiDigits, NATIVE_TERMS, hasLanguageScript, type Language } from "./language.js";
import { editText, effectText } from "./cmmsOperations.js";
import { DEFAULT_NUMBER_SPEECH, identifierDigits, quantityNumber, sourceNumberText, type NumberSpeech } from "./numberSpeech.js";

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

/** Exact identifiers default to English; explicit session preferences may change digit language. */
export function spokenDigits(s: string, language: Language = "en"): string {
  return identifierDigits(s, language);
}

const EQUIPMENT_TERMS = new Set(["compressor", "press", "pump", "lathe", "mill", "motor", "conveyor", "tank", "machine", "line", "fan"]);

/** Numeric values retain signs, decimal points and leading zeros; codes keep their separators. */
export function spokenQuantity(value: string, language: Language = "en", _safety = false): string {
  if (!/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(asciiDigits(value)))
    return spokenDigits(asciiDigits(value).replace(/^-/, "minus ").replace(/^\+/, "plus ").replace(/\.(?=\d)/g, " point "), language);
  return quantityNumber(value, language);
}

export function spokenNumericText(text: string, style: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  return sourceNumberText(text, style);
}

/** Work-order IDs follow the same English digit policy, without numeric coercion. */
export function spokenWorkOrderId(value: string, language: Language = "en"): string {
  return spokenDigits(value, language);
}

/** Reads and confirmations share one numeric presentation policy. */
export function spokenReadNumber(value: string, language: Language): string {
  return spokenQuantity(value, language);
}

export function spokenEquipment(label: string, language: Language = "en", _safety = false,
  style: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const match = asciiDigits(label).match(/^(.+\p{L})\s+((?:0|[1-9]\d*))$/u);
  if (!match || !EQUIPMENT_TERMS.has(match[1].split(/\s+/).at(-1)!.toLowerCase())) return spokenDigits(label, style.identifierLanguage);
  const [, base, number] = match;
  const term = language === "en" || !EQUIPMENT_TERMS.has(base.toLowerCase()) ? undefined : Object.entries(NATIVE_TERMS)
    .find(([native, canonical]) => canonical === base.toLowerCase() && hasLanguageScript(native, language));
  return `${term?.[0] ?? base} ${spokenQuantity(number, style.numberLanguage)}`;
}

const hasDigits = (s: string) => /\d/.test(s);

/**
 * Active confirmation: instead of "haan", the worker says back the item most likely to be misheard, and
 * Chaukas checks it matches. `step` is the read-back step that asks for it.
 */
export interface Challenge {
  kind: "machine" | "part" | "quantity" | "record";
  expect: string; // record ID, or the quantity as digits
  prompt: string; // "machine number", "machine name", "part number", "part name", "quantity"
  step: number;
}

export function challengeFor(action: Action, maxQty: number): Challenge | null {
  if (action.effect) return { kind: "record", expect: String(action.effect.id), prompt: "record ID, digit by digit", step: 0 };
  if (action.note) return { kind: "record", expect: String(action.note.ticketId), prompt: "ticket ID, digit by digit", step: 0 };
  if (action.edit) return { kind: "record", expect: String(action.edit.ticketId), prompt: "ticket ID, digit by digit", step: 0 };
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

const partLine = (p: Action["parts"][number], style: Readonly<NumberSpeech>) =>
  `${spokenDigits(p.partLabel, style.identifierLanguage)}, quantity ${spokenQuantity(String(p.qty), style.numberLanguage)}`;

/**
 * The read-back, one order line per step: step 0 is the machine, the problem and the first part; every further
 * part line is its own step. Short read-backs are listened to; long ones are where people stop listening.
 */
export function readbackSteps(action: Action, opts: { confirmWord?: string; challenge?: Challenge | null; natural?: boolean; numbers?: Readonly<NumberSpeech> } = {}): Step[] {
  const confirmWord = opts.confirmWord ?? "haan";
  const ch = opts.challenge ?? null;
  const numbers = opts.numbers ?? DEFAULT_NUMBER_SPEECH;
  const id = (value: string) => spokenDigits(value, numbers.identifierLanguage);
  const m = spokenEquipment(action.machineLabel, "en", true, numbers);
  const line = (p: Action["parts"][number]) => partLine(p, numbers);
  const lines: string[] = [];
  if (action.effect) {
    lines.push(`${m}. ${effectText(action.effect, true, numbers)}`);
  } else if (action.edit) {
    lines.push(`Ticket ${id(String(action.edit.ticketId))}, ${m}. ${editText(action.edit, numbers)}. This changes CMMS metadata only, not verified physical work or engineer approval.`);
  } else if (action.note) {
    lines.push(`Append a reported note to ticket ${id(String(action.note.ticketId))}, ${m}. `
      + `Note in the worker's words: "${spokenNumericText(action.note.note, numbers)}". This is a local pilot report, not verified physical work or engineer approval.`);
  } else if (action.name === "report_breakdown") {
    let s = `${m}, ${spokenNumericText(action.issue.trim(), numbers)}.`;
    if (action.parts[0]) s += ` ${line(action.parts[0])}.`;
    // The worker confirms an action, not just a summary: say what "haan" will do.
    lines.push(`${s} This raises a maintenance request.`);
    for (const p of action.parts.slice(1)) lines.push(`Also ${line(p)}.`);
  } else if (action.name === "request_part") {
    const where = action.machineId ? `, for ${m}` : "";
    action.parts.forEach((p, i) => lines.push(i === 0 ? `${line(p)}${where}.` : `Also ${line(p)}.`));
  } else if (action.name === "request_lockout") {
    lines.push(`Lockout request for ${m}. It goes to the engineer for approval.`);
  } else {
    lines.push(`${action.name} ${m} ${action.parts.map(line).join("; ")}.`.replaceAll("  ", " "));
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
