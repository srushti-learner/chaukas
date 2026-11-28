/**
 * Classify the worker's reply to a read-back: confirm, reject, correct, or unclear.
 *
 * "haan" is only an example word. Any of the confirm words below count, in Hinglish or English.
 * Anything with new numbers or new content is treated as a correction, never as a confirm.
 * An unclear reply is never treated as a yes.
 */
import { DIGIT_WORDS, TEEN_WORDS } from "./normalize.js";
import { asciiDigits } from "./language.js";

export type ReplyKind = "confirm" | "reject" | "correct" | "unclear";

const CONFIRM = new Set(["haan", "han", "haa", "ha", "ji", "yes", "yeah", "yep", "ok", "okay", "confirm", "confirmed",
  "bilkul", "theek", "thik", "sahi", "right", "correct", "kar", "karo", "done", "ho", "hoy",
  "हाँ", "हां", "हो", "होय", "जी", "ठीक", "सही", "बरोबर"]);
const REJECT = new Set(["no", "nahi", "nahin", "nai", "nako", "galat", "wrong", "cancel", "ruko", "stop", "mat",
  "नहीं", "नही", "नाही", "नको", "मत", "रुको", "थांबा", "रद्द", "गलत", "चुकीचे"]);
const FILLER = new Set(["hai", "he", "hain", "sir", "bhai", "please", "pls", "to", "toh", "na", "ye", "yeh", "wo", "woh",
  "that", "is", "the", "it", "so", "um", "uh", "aur", "dena", "de", "do", "ek",
  "है", "हैं", "आहे", "सर", "कृपया", "करो", "करा"]);
// "do" and "ek" are everyday words ("kar do", "ek minute"), so they do not count as numbers here.
const NUMBER_WORDS = new Set([...Object.keys(DIGIT_WORDS), ...Object.keys(TEEN_WORDS)].filter((w) => w !== "do" && w !== "ek"));

const isDigits = (t: string) => /^[0-9]+$/.test(t);

export function classifyReply(text: string): ReplyKind {
  const toks = asciiDigits(text ?? "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}0-9]+/gu) ?? [];
  if (!toks.length) return "unclear";
  const hasNumber = toks.some((t) => isDigits(t) || NUMBER_WORDS.has(t));
  const confirm = toks.filter((t) => CONFIRM.has(t));
  const reject = toks.filter((t) => REJECT.has(t));
  const rest = toks.filter((t) => !CONFIRM.has(t) && !REJECT.has(t) && !FILLER.has(t) && !isDigits(t) && !NUMBER_WORDS.has(t));
  if (confirm.length && reject.length) return "unclear";
  if (reject.length) return hasNumber || rest.length ? "correct" : "reject";
  if (confirm.length) {
    if (hasNumber || rest.length >= 2) return "correct";
    return rest.length ? "unclear" : "confirm";
  }
  return hasNumber || rest.length >= 2 ? "correct" : "unclear";
}
