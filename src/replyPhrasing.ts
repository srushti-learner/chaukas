import { DEFAULT_NUMBER_SPEECH, type NumberSpeech } from "./numberSpeech.js";
import { foreignScriptLeak, hasLanguageScript, type Language } from "./language.js";

/** Languages with reviewed, locally varied conversational scaffolding. Others keep a single reviewed form. */
export type PhrasedLanguage = "en" | "hi" | "mr";
export type Phrase = Readonly<Record<PhrasedLanguage, string>>;
export type Variants<T> = readonly [T, ...T[]];

// Only interpersonal wording is permitted in a model-proposed opening. Plant facts, instructions,
// identifiers, and safety advice remain gateway-owned rather than passing through this vocabulary.
export const SUPPORTIVE_WORDS: Record<Language, string> = {
  en: "i i'm i’ll i'll me my we we're we’ll we'll us our you you're you've your what that this it is are am have has had and but for to with here together hear heard hearing listen listening understand understood see appreciate thank thanks telling sharing said say saying shared told help helping support can will let let's please work through don't don’t panic",
  hi: "मैं मैंने मुझे मेरी मेरे मेरा हम हमें हमारी हमारा आप आपको आपकी आपके आपका आपने तुम तुम्हारी तुम्हारे तुम्हें इस इसे यह ये उस उसके उसकी जो बात बातें बारे कहा कहने बता बताया बताई बताने सुना सुनी सुन सुनकर सुनती सुनूँगी सुनूंगी समझ समझती समझी समझा समझकर समझूँगी समझूंगी गई गया रही रहा हूँ हूं है हैं हो साथ साथ-साथ मदद करती करता करूँगी करूंगी करूँ करू कर सकते सकती सकते हैं करेंगे करें चलिए बताइए कृपया घबराइए घबराएं घबराएँ मत नहीं चिंता फिक्र फ़िक्र कीजिए कीजिये के की का को में और लिए यहाँ यहां जी अच्छा ज़रूर जरूर बिल्कुल धन्यवाद शुक्रिया",
  mr: "मी मला माझी माझ्या आपण आपणाला आपली आपल्या तुमची तुमच्या तुमचे तुम्ही तुम्हाला तुमच्यासोबत सोबत हे ही या जे जेव्हा म्हणालात सांगितले सांगितलं सांगता सांगितल्याबद्दल ऐकले ऐकलं ऐकते ऐकून समजले समजलं समजते समजून आहे आहोत आहेत मदत करते करेन करू शकते करूया चला नक्की घाबरू नका धन्यवाद आणि बद्दल ची च्या साठी",
  bn: "আমি আমাকে আমার আমরা আমাদের আপনি আপনার আপনাকে আপনারা এই এটি যা যে কথা কথাটি কথাটা সম্পর্কে বললেন বলেছেন বলার বলারজন্য শুনেছি শুনছি শুনে বুঝেছি বুঝতে বুঝলাম পারছি পাশে সঙ্গে আছি আছে সাহায্য করছি করব করতে পারি চলুন ধন্যবাদ এবং জন্য একসাথে",
  ta: "நான் எனக்கு என்னுடைய நாம் நீங்கள் உங்கள் உங்களுக்கு இந்த இது அதை இதைப் அதைப் பற்றி சொன்ன சொன்னதை சொன்னது சொல்வதை கூறிய கூறியது கேட்டேன் கேட்டு புரிகிறது புரிந்தது புரிந்துகொண்டேன் புரிந்து இருக்கிறேன் இருக்கிறோம் உதவி உதவுகிறேன் உதவுவேன் செய்ய செய்கிறேன் செய்யலாம் முடியும் சேர்ந்து உடன் நன்றி மற்றும்",
  te: "నేను నాకు నా మనం మన మీరు మీ మీకు మీతో మీతోనే ఈ అది విషయం గురించి మాట మాటలు చెప్పిన చెప్పింది చెప్పినది చెప్పినందుకు విన్నాను వింటున్నాను అర్థమైంది అర్థం చేసుకున్నాను అర్థమవుతోంది ఉన్నాను ఉన్నాం సహాయం చేస్తాను చేస్తున్నాను చేయగలను చేయడానికి కలిసి ధన్యవాదాలు మరియు",
};

/** Accept a generated acknowledgement only when it cannot carry plant facts or operational instructions. */
export function supportiveOpening(value: unknown, language: Language): string | undefined {
  if (typeof value !== "string") return;
  const text = value.normalize("NFKC").trim();
  if (!text || text.length > 160 || /[^\p{L}\p{M}\s.,!।'’-]/u.test(text)
    || !hasLanguageScript(text, language) || foreignScriptLeak(text, language)) return;
  const words = text.toLowerCase().replace(/’/gu, "'").match(/[\p{L}\p{M}]+(?:'[\p{L}\p{M}]+)*/gu) ?? [];
  const allowed = new Set(SUPPORTIVE_WORDS[language].normalize("NFKC").toLowerCase().replace(/’/gu, "'").split(/\s+/u));
  if (words.length < 2 || words.length > 25 || words.some(word => !allowed.has(word))) return;
  if (language === "hi") {
    const calm = new Set(["घबराइए", "घबराएं", "घबराएँ"]);
    for (let i = 0; i < words.length; i++) {
      if (words[i] === "नहीं" && !calm.has(words[i - 1])) return;
      if (words[i] === "मत" && !calm.has(words[i - 1]) && !calm.has(words[i + 1])
        && !(["चिंता", "फिक्र", "फ़िक्र"].includes(words[i - 1]) && ["कीजिए", "कीजिये", "करें"].includes(words[i + 1]))) return;
    }
  }
  return /[.!।]$/u.test(text) ? text : `${text}${language === "hi" || language === "bn" ? "।" : "."}`;
}

/**
 * Per-session conversational memory for read-only scaffolding.
 *
 * Each slot rotates to the next reviewed variant on every new reply, so consecutive turns never repeat the same
 * wording verbatim. Choices are pinned per reply object: one turn renders the same operation several times
 * (English for audit, then the worker's language), and every render must agree.
 * Facts are never stored here, only which reviewed wording was used.
 */
export class ReplyMemory {
  readonly #last = new Map<string, number>();
  readonly #offered = new Set<string>();
  readonly #pinned = new WeakMap<object, Map<string, number>>();

  index(owner: object, slot: string, count: number): number {
    if (!Number.isInteger(count) || count < 1) throw new RangeError("A phrasing slot needs at least one variant.");
    const pinned = this.#pins(owner), key = `index:${slot}`, prior = pinned.get(key);
    if (prior !== undefined) return prior % count;
    const last = this.#last.get(slot);
    const next = last === undefined ? 0 : (last + 1) % count;
    this.#last.set(slot, next);
    pinned.set(key, next);
    return next;
  }

  /** True only for the first reply in this session that asks for the flag. */
  once(owner: object, flag: string): boolean {
    const pinned = this.#pins(owner), key = `once:${flag}`, prior = pinned.get(key);
    if (prior !== undefined) return prior === 1;
    const first = !this.#offered.has(flag);
    this.#offered.add(flag);
    pinned.set(key, first ? 1 : 0);
    return first;
  }

  #pins(owner: object): Map<string, number> {
    let pinned = this.#pinned.get(owner);
    if (!pinned) this.#pinned.set(owner, pinned = new Map());
    return pinned;
  }
}

const sessions = new WeakMap<object, ReplyMemory>();

/**
 * Each live session owns its NumberSpeech object, so it doubles as the session key without widening call sites.
 * The shared default is stateless, which keeps renders without a session deterministic.
 */
export function sessionReplyMemory(numbers: Readonly<NumberSpeech>): ReplyMemory | undefined {
  if (numbers === DEFAULT_NUMBER_SPEECH) return undefined;
  let memory = sessions.get(numbers);
  if (!memory) sessions.set(numbers, memory = new ReplyMemory());
  return memory;
}

/** Without memory the first reviewed variant is used, so tests and audits stay deterministic. */
export function vary<T>(memory: ReplyMemory | undefined, owner: object, slot: string, variants: Variants<T>): T {
  return variants[memory ? memory.index(owner, slot, variants.length) : 0];
}

export function offerOnce(memory: ReplyMemory | undefined, owner: object, flag: string): boolean {
  return memory ? memory.once(owner, flag) : true;
}

export function phrased(language: string): language is PhrasedLanguage {
  return language === "en" || language === "hi" || language === "mr";
}
