/**
 * Classify the worker's reply to a read-back: confirm, reject, correct, or unclear.
 *
 * "haan" is only an example word. The supported languages' affirmative words below also count.
 * Anything with new numbers or new content is treated as a correction, never as a confirm.
 * An unclear reply is never treated as a yes.
 */
import { DIGIT_WORDS, TEEN_WORDS } from "./normalize.js";
import { asciiDigits } from "./language.js";

export type ReplyKind = "confirm" | "reject" | "correct" | "unclear";

const CONFIRM = new Set(["haan", "han", "haa", "ha", "ji", "yes", "yeah", "yep", "ok", "okay", "confirm", "confirmed",
  "bilkul", "theek", "thik", "sahi", "right", "correct", "kar", "karo", "done", "ho", "hoy",
  "हाँ", "हां", "हो", "होय", "जी", "ठीक", "सही", "बरोबर", "बिल्कुल",
  "হ্যাঁ", "হ্যা", "ঠিক", "ஆம்", "ஆமாம்", "சரி", "అవును", "సరే"]);
const REJECT = new Set(["no", "nahi", "nahin", "nai", "nako", "galat", "wrong", "cancel", "ruko", "stop", "mat",
  "नहीं", "नही", "नाही", "नको", "मत", "रुको", "थांबा", "रद्द", "गलत", "चुकीचे",
  "না", "বাতিল", "থামুন", "இல்லை", "வேண்டாம்", "நிறுத்து", "ரத்து", "కాదు", "వద్దు", "లేదు", "రద్దు", "ఆపు"]);
const FILLER = new Set(["hai", "he", "hain", "sir", "bhai", "please", "pls", "to", "toh", "na", "ye", "yeh", "wo", "woh",
  "that", "is", "the", "it", "so", "um", "uh", "aur", "dena", "de", "do", "ek",
  "है", "हैं", "आहे", "सर", "कृपया", "करो", "करा", "স্যার", "சார்", "தயவுசெய்து", "సార్", "దయచేసి"]);
// "do" and "ek" are everyday words ("kar do", "ek minute"), so they do not count as numbers here.
const NUMBER_WORDS = new Set([...Object.keys(DIGIT_WORDS), ...Object.keys(TEEN_WORDS)].filter((w) => w !== "do" && w !== "ek"));

const isDigits = (t: string) => /^[0-9]+$/.test(t);

/**
 * Words that only frame a confirmation ("yes, confirm THE WORK ORDER FOR compressor 12", "प्रेस 4 के लिए कन्फर्म करो").
 * They carry no identifier, quantity, negation or new fault content, so dropping them cannot turn a different
 * machine or a refusal into a match. "do"/"ek" are excluded because they can be spoken numbers.
 */
const CONFIRM_FRAMING = new Set(["for", "of", "the", "a", "an", "this", "that", "it", "please", "go", "ahead", "submit",
  "create", "raise", "make", "work", "order", "request", "report", "ticket", "same", "ke", "liye", "lie", "ki",
  "ka", "ko", "kar", "karo", "kardo", "kariye", "kijiye", "karein", "kare", "karna", "wahi", "vahi", "yahi", "wala", "wali", "wale",
  "के", "लिए", "की", "का", "को", "कर", "करो", "करना", "करें", "कीजिए", "करिए", "दीजिए", "वही", "यही", "वाला", "वाली", "वाले",
  "रिक्वेस्ट", "ऑर्डर", "वर्क", "टिकट", "रिपोर्ट",
  // "send it" / "make it" asks for the request already read back; they carry no identifier or quantity.
  "send", "bhej", "bhejo", "bhejiye", "bana", "banao", "banaiye", "भेज", "भेजो", "भेजिए", "भेजें", "बना", "बनाओ", "बनाइए", "बनाएं"]);
const CONFIRM_VERBS = new Set(["कन्फर्म", "कंफर्म", "कन्फ़र्म", "कंफ़र्म", "konfirm"]);
/**
 * Verb stems that take "दो/do" ("give") as a light verb: "भेज दो" = "send it", "कर दो" = "do it". Only right after
 * one of these is "दो" an auxiliary rather than the number two; "प्रेस दो" keeps its number.
 */
const LIGHT_VERB_STEMS = new Set(["कर", "भेज", "बना", "डाल", "दे", "सबमिट", "कन्फर्म", "कंफर्म", "कन्फ़र्म", "कंफ़र्म",
  "confirm", "submit", "kar", "bhej", "bana", "daal", "de", "konfirm"]);
const LIGHT_VERBS = new Set(["दो", "do"]);

/**
 * The part of a reply that the model classified as a confirmation which still needs checking: framing words are
 * removed and spelling variants of "confirm" are canonicalised. Everything else (names, numbers, negations, new
 * details) is kept verbatim so the deterministic readback challenge still decides.
 */
export function confirmationCore(text: string): string {
  const tokens = (text ?? "").normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return tokens.flatMap((token, index) => {
    const lower = token.toLowerCase();
    if (LIGHT_VERBS.has(lower) && index > 0 && LIGHT_VERB_STEMS.has(tokens[index - 1].toLowerCase())) return [];
    if (CONFIRM_VERBS.has(lower)) return ["confirm"];
    return CONFIRM_FRAMING.has(lower) ? [] : [token];
  }).join(" ");
}

export function classifyReply(text: string): ReplyKind {
  const toks = asciiDigits(text ?? "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}0-9]+/gu) ?? [];
  if (!toks.length) return "unclear";
  const phrase = toks.join(" ");
  if (/\b(?:not|never)\s+(?:a\s+)?confirm(?:ed|ation)?\b|\bno\s+confirmation\b/.test(phrase)
    || /(?:पुष्टि|पुष्टी)\s+(?:नहीं|नही|नाही)|(?:pushti|confirmation)\s+(?:nahi|nahin)\b/u.test(phrase)) return "reject";
  if (toks.some(token => ["cancel", "रद्द", "বাতিল", "ரத்து", "రద్దు"].includes(token))
    && toks.some(token => ["request", "order", "report", "अनुरोध", "विनंती", "आदेश", "ऑर्डर", "रिपोर्ट"].includes(token))
    && !toks.some(token => ["but", "instead", "rather", "लेकिन", "बल्कि", "पण", "त्याऐवजी"].includes(token))) return "reject";
  if (/^(?:no )?(?:please )?cancel (?:(?:the|this|my) )?(?:request|report|order|action)(?: please)?$/.test(phrase)
    || /^(?:नहीं )?(?:कृपया )?(?:यह )?(?:अनुरोध|रिपोर्ट|आदेश|ऑर्डर) रद्द (?:कर|करो|करें)(?: (?:दो|दीजिए|दें))?$/.test(phrase)) return "reject";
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
