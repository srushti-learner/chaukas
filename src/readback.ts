/**
 * Read-back text and the fingerprint that binds a spoken confirm to one exact action.
 *
 * The fingerprint is a hash of the canonical action plus the master-data version. If the action changes
 * (correction, interruption) or the data changes before the confirm, the fingerprint no longer matches,
 * so an old "haan" can never approve a different action.
 */
import { createHash } from "node:crypto";
import { type Action, canonical } from "./actions.js";
import { asciiDigits, DIGIT_NAMES, TEEN_NAMES, NATIVE_TERMS, hasLanguageScript, type Language } from "./language.js";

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

/**
 * Digit-only rendering for codes and canonical readbacks. Safety speech adds this breakdown after the
 * natural number; the order card retains the original digits.
 */
export function spokenDigits(s: string, language: Language = "en"): string {
  return asciiDigits(s).replace(/\d+/g, (m) => [...m].map((d) => DIGIT_NAMES[language][Number(d)]).join(" "));
}

const DIGIT_CUE: Record<Language, string> = {
  en: "digits", hi: "अंक", mr: "अंक", bn: "অঙ্ক", ta: "இலக்கங்கள்", te: "అంకెలు",
};
const EQUIPMENT_TERMS = new Set(["compressor", "press", "pump", "lathe", "mill", "motor", "conveyor", "tank", "machine", "line"]);

/** Larger whole numbers stay numeric for native audio; codes never lose their leading zeros. */
export function spokenQuantity(value: string, language: Language = "en", safety = false): string {
  const text = asciiDigits(value);
  if (!/^(?:0|[1-9]\d*)$/.test(text)) return spokenDigits(value, language);
  const n = text.length <= 2 ? Number(text) : 21;
  const whole = n < 10 ? DIGIT_NAMES[language][n] : n <= 20 ? TEEN_NAMES[language][n - 10] : text;
  return safety && text.length > 1
    ? `${whole}—${DIGIT_CUE[language]} ${[...text].map(d => DIGIT_NAMES[language][Number(d)]).join(", ")}`
    : whole;
}

const HINDI_CARDINALS = [
  ...DIGIT_NAMES.hi, ...TEEN_NAMES.hi,
  "इक्कीस", "बाईस", "तेईस", "चौबीस", "पच्चीस", "छब्बीस", "सत्ताईस", "अट्ठाईस", "उनतीस", "तीस",
  "इकतीस", "बत्तीस", "तैंतीस", "चौंतीस", "पैंतीस", "छत्तीस", "सैंतीस", "अड़तीस", "उनतालीस", "चालीस",
  "इकतालीस", "बयालीस", "तैंतालीस", "चवालीस", "पैंतालीस", "छियालीस", "सैंतालीस", "अड़तालीस", "उनचास", "पचास",
  "इक्यावन", "बावन", "तिरपन", "चौवन", "पचपन", "छप्पन", "सत्तावन", "अट्ठावन", "उनसठ", "साठ",
  "इकसठ", "बासठ", "तिरसठ", "चौंसठ", "पैंसठ", "छियासठ", "सड़सठ", "अड़सठ", "उनहत्तर", "सत्तर",
  "इकहत्तर", "बहत्तर", "तिहत्तर", "चौहत्तर", "पचहत्तर", "छिहत्तर", "सतहत्तर", "अठहत्तर", "उनासी", "अस्सी",
  "इक्यासी", "बयासी", "तिरासी", "चौरासी", "पचासी", "छियासी", "सतासी", "अट्ठासी", "नवासी", "नब्बे",
  "इक्यानवे", "बानवे", "तिरानवे", "चौरानवे", "पंचानवे", "छियानवे", "सत्तानवे", "अट्ठानवे", "निन्यानवे",
];
const HINDI_SCALES: readonly (readonly [number, string])[] = [
  [10000000, "करोड़"], [100000, "लाख"], [1000, "हज़ार"], [100, "सौ"],
];

function hindiCardinal(value: number): string {
  for (const [scale, name] of HINDI_SCALES) {
    if (value >= scale) {
      const remainder = value % scale;
      return `${hindiCardinal(Math.floor(value / scale))} ${name}${remainder ? ` ${hindiCardinal(remainder)}` : ""}`;
    }
  }
  return HINDI_CARDINALS[value];
}

/** Ordinary verified work-order numbers only; codes and leading-zero identifiers stay digit-oriented. */
export function spokenWorkOrderId(value: string, language: Language = "en"): string {
  const text = asciiDigits(value);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isSafeInteger(Number(text))) return spokenDigits(value, language);
  return language === "hi" ? hindiCardinal(Number(text)) : spokenQuantity(text, language);
}

export function spokenEquipment(label: string, language: Language = "en", safety = false): string {
  const match = asciiDigits(label).match(/^(.+\p{L})\s+((?:0|[1-9]\d*))$/u);
  if (!match) return spokenDigits(label, language);
  const [, base, number] = match;
  const term = language === "en" || !EQUIPMENT_TERMS.has(base.toLowerCase()) ? undefined : Object.entries(NATIVE_TERMS)
    .find(([native, canonical]) => canonical === base.toLowerCase() && hasLanguageScript(native, language));
  return `${term?.[0] ?? base} ${spokenQuantity(number, language, safety)}`;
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

const partLine = (p: Action["parts"][number], natural = false) =>
  `${spokenDigits(p.partLabel)}, quantity ${natural ? spokenQuantity(String(p.qty), "en", true) : spokenDigits(String(p.qty))}`;

/**
 * The read-back, one order line per step: step 0 is the machine, the problem and the first part; every further
 * part line is its own step. Short read-backs are listened to; long ones are where people stop listening.
 */
export function readbackSteps(action: Action, opts: { confirmWord?: string; challenge?: Challenge | null; natural?: boolean } = {}): Step[] {
  const confirmWord = opts.confirmWord ?? "haan";
  const ch = opts.challenge ?? null;
  const m = opts.natural ? spokenEquipment(action.machineLabel, "en", true) : spokenDigits(action.machineLabel);
  const line = (p: Action["parts"][number]) => partLine(p, opts.natural);
  const lines: string[] = [];
  if (action.name === "report_breakdown") {
    let s = `${m}, ${action.issue.trim()}.`;
    if (action.parts[0]) s += ` ${line(action.parts[0])}.`;
    lines.push(s);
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
