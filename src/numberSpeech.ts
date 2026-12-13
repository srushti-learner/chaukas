import { asciiDigits, DIGIT_NAMES, TEEN_NAMES, LANGUAGE_LOCALES, type Language } from "./language.js";

export interface NumberSpeech {
  identifierLanguage: Language;
  numberLanguage: Language;
}
export const DEFAULT_NUMBER_SPEECH: Readonly<NumberSpeech> = { identifierLanguage: "en", numberLanguage: "en" };
export type SpokenNumber = { role: "identifier" | "quantity"; value: string };
export type NumberPreference = { kind: "none" | "clarify" }
  | { kind: "change"; field: keyof NumberSpeech; language: Language };
export function numberPreference(text: string): NumberPreference {
  const identifier = /\b(?:digits?|identifiers?|ticket|bearing|model|codes?|ids?)\b|अंक|टिकट|आईडी|অঙ্ক|টিকিট|இலக்க|அடையாள|అంకె|ఐడీ/iu.test(text);
  const quantity = /\b(?:quantit(?:y|ies)|counts?|ordinary numbers?)\b|मात्रा|गिनती|পরিমাণ|எண்ணிக்கை|పరిమాణ/iu.test(text);
  const number = /\bnumbers?\b|नंबर|संख्या|সংখ্যা|எண்|సంఖ్య/iu.test(text);
  if ((!identifier && !quantity && !number)
    || !/speak|say|read|repeat|understand|language|switch|return|back|\bin\b|mein|में|बोल|सुन|समझ|भाष|সুন|বল|பேச|சொல்|చెప్ప|భాష/iu.test(text)) return { kind: "none" };
  const names: Record<Language, RegExp> = {
    en: /\benglish\b|इंग्लिश|अंग्रेज़ी|अंग्रेजी|ইংরেজি|ஆங்கில|ఇంగ్లీష్/iu,
    hi: /\bhindi\b|हिंदी|हिन्दी|হিন্দি|இந்தி|హిందీ/iu,
    mr: /\bmarathi\b|मराठी|মারাঠি|மராத்தி|మరాఠీ/iu,
    bn: /\b(?:bengali|bangla)\b|बंगाली|বাংলা|வங்காள|బెంగాలీ/iu,
    ta: /\btamil\b|तमिल|தமிழ்|తమిళం/iu,
    te: /\btelugu\b|तेलुगु|తెలుగు|தெலுங்கு/iu,
  };
  const languages = (Object.keys(names) as Language[]).filter(language => {
    const match = names[language].exec(text);
    if (!match) return false;
    const before = text.slice(0, match.index), after = text.slice(match.index + match[0].length);
    return !/(?:not|don't understand|cannot understand|can't understand|not able to understand)\s*$/iu.test(before)
      && !/(?:do not|don't|never)\s+(?:speak|say|read|use)(?:\s+in)?\s*$/iu.test(before)
      && !/^\s*(?:नहीं|नहि|nahi|नको)/iu.test(after)
      && !(language === "en" && /^.{0,30}(?:नहीं समझ|समझ नहीं|नही समज)/u.test(after));
  });
  if (languages.length !== 1 || identifier && quantity) return { kind: "clarify" };
  return { kind: "change", field: identifier ? "identifierLanguage" : "numberLanguage", language: languages[0] };
}

export function identifierDigits(value: string, language: Language = "en"): string {
  return asciiDigits(value).replace(/\d+/g, digits => [...digits].map(d => DIGIT_NAMES[language][Number(d)]).join(" "));
}

const SMALL: Partial<Record<Language, readonly string[]>> = {
  hi: [...DIGIT_NAMES.hi, ...TEEN_NAMES.hi,
    ..."इक्कीस|बाईस|तेईस|चौबीस|पच्चीस|छब्बीस|सत्ताईस|अट्ठाईस|उनतीस|तीस|इकतीस|बत्तीस|तैंतीस|चौंतीस|पैंतीस|छत्तीस|सैंतीस|अड़तीस|उनतालीस|चालीस|इकतालीस|बयालीस|तैंतालीस|चवालीस|पैंतालीस|छियालीस|सैंतालीस|अड़तालीस|उनचास|पचास|इक्यावन|बावन|तिरपन|चौवन|पचपन|छप्पन|सत्तावन|अट्ठावन|उनसठ|साठ|इकसठ|बासठ|तिरसठ|चौंसठ|पैंसठ|छियासठ|सड़सठ|अड़सठ|उनहत्तर|सत्तर|इकहत्तर|बहत्तर|तिहत्तर|चौहत्तर|पचहत्तर|छिहत्तर|सतहत्तर|अठहत्तर|उनासी|अस्सी|इक्यासी|बयासी|तिरासी|चौरासी|पचासी|छियासी|सतासी|अट्ठासी|नवासी|नब्बे|इक्यानवे|बानवे|तिरानवे|चौरानवे|पचानवे|छियानवे|सत्तानवे|अट्ठानवे|निन्यानवे".split("|")],
  mr: [...DIGIT_NAMES.mr, ...TEEN_NAMES.mr,
    ..."एकवीस|बावीस|तेवीस|चोवीस|पंचवीस|सव्वीस|सत्तावीस|अठ्ठावीस|एकोणतीस|तीस|एकतीस|बत्तीस|तेहतीस|चौतीस|पस्तीस|छत्तीस|सदतीस|अडतीस|एकोणचाळीस|चाळीस|एकेचाळीस|बेचाळीस|त्रेचाळीस|चव्वेचाळीस|पंचेचाळीस|सेहेचाळीस|सत्तेचाळीस|अठ्ठेचाळीस|एकोणपन्नास|पन्नास|एकावन्न|बावन्न|त्रेपन्न|चोपन्न|पंचावन्न|छप्पन्न|सत्तावन्न|अठ्ठावन्न|एकोणसाठ|साठ|एकसष्ट|बासष्ट|त्रेसष्ट|चौसष्ट|पासष्ट|सहासष्ट|सदुसष्ट|अडुसष्ट|एकोणसत्तर|सत्तर|एकाहत्तर|बहात्तर|त्र्याहत्तर|चौऱ्याहत्तर|पंच्याहत्तर|शहात्तर|सत्याहत्तर|अठ्ठ्याहत्तर|एकोणऐंशी|ऐंशी|एक्याऐंशी|ब्याऐंशी|त्र्याऐंशी|चौऱ्याऐंशी|पंच्याऐंशी|शहाऐंशी|सत्त्याऐंशी|अठ्ठ्याऐंशी|एकोणनव्वद|नव्वद|एक्याण्णव|ब्याण्णव|त्र्याण्णव|चौऱ्याण्णव|पंच्याण्णव|शहाण्णव|सत्त्याण्णव|अठ्ठ्याण्णव|नव्याण्णव".split("|")],
  bn: [...DIGIT_NAMES.bn, ...TEEN_NAMES.bn,
    ..."একুশ|বাইশ|তেইশ|চব্বিশ|পঁচিশ|ছাব্বিশ|সাতাশ|আটাশ|ঊনত্রিশ|ত্রিশ|একত্রিশ|বত্রিশ|তেত্রিশ|চৌত্রিশ|পঁয়ত্রিশ|ছত্রিশ|সাঁইত্রিশ|আটত্রিশ|ঊনচল্লিশ|চল্লিশ|একচল্লিশ|বিয়াল্লিশ|তেতাল্লিশ|চুয়াল্লিশ|পঁয়তাল্লিশ|ছেচল্লিশ|সাতচল্লিশ|আটচল্লিশ|ঊনপঞ্চাশ|পঞ্চাশ|একান্ন|বাহান্ন|তিপ্পান্ন|চুয়ান্ন|পঞ্চান্ন|ছাপ্পান্ন|সাতান্ন|আটান্ন|ঊনষাট|ষাট|একষট্টি|বাষট্টি|তেষট্টি|চৌষট্টি|পঁয়ষট্টি|ছেষট্টি|সাতষট্টি|আটষট্টি|ঊনসত্তর|সত্তর|একাত্তর|বাহাত্তর|তিয়াত্তর|চুয়াত্তর|পঁচাত্তর|ছিয়াত্তর|সাতাত্তর|আটাত্তর|ঊনআশি|আশি|একাশি|বিরাশি|তিরাশি|চুরাশি|পঁচাশি|ছিয়াশি|সাতাশি|আটাশি|ঊননব্বই|নব্বই|একানব্বই|বিরানব্বই|তিরানব্বই|চুরানব্বই|পঁচানব্বই|ছিয়ানব্বই|সাতানব্বই|আটানব্বই|নিরানব্বই".split("|")],
};
const TENS: Record<"en" | "ta" | "te", readonly string[]> = {
  en: ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"],
  ta: ["", "", "இருபது", "முப்பது", "நாற்பது", "ஐம்பது", "அறுபது", "எழுபது", "எண்பது", "தொண்ணூறு"],
  te: ["", "", "ఇరవై", "ముప్పై", "నలభై", "యాభై", "అరవై", "డెబ్బై", "ఎనభై", "తొంభై"],
};
const TA_COMBINING = ["", "", "இருபத்து", "முப்பத்து", "நாற்பத்து", "ஐம்பத்து", "அறுபத்து", "எழுபத்து", "எண்பத்து", "தொண்ணூற்று"];
const SCALES: Record<Language, readonly (readonly [bigint, string])[]> = {
  en: [[1000000000000000000n, "quintillion"], [1000000000000000n, "quadrillion"], [1000000000000n, "trillion"], [1000000000n, "billion"], [1000000n, "million"], [1000n, "thousand"], [100n, "hundred"]],
  hi: [[10000000n, "करोड़"], [100000n, "लाख"], [1000n, "हज़ार"], [100n, "सौ"]],
  mr: [[10000000n, "कोटी"], [100000n, "लाख"], [1000n, "हजार"], [100n, "शंभर"]],
  bn: [[10000000n, "কোটি"], [100000n, "লাখ"], [1000n, "হাজার"], [100n, "শো"]],
  ta: [[10000000n, "கோடி"], [100000n, "லட்சம்"], [1000n, "ஆயிரம்"], [100n, "நூறு"]],
  te: [[10000000n, "కోట్లు"], [100000n, "లక్షలు"], [1000n, "వేలు"], [100n, "వందలు"]],
};
function cardinal(value: bigint, language: Language): string {
  for (const [scale, label] of SCALES[language]) if (value >= scale) {
    const rest = value % scale;
    return `${cardinal(value / scale, language)} ${label}${rest ? ` ${cardinal(rest, language)}` : ""}`;
  }
  const n = Number(value);
  if (n < 10) return DIGIT_NAMES[language][n];
  if (n <= 20) return TEEN_NAMES[language][n - 10];
  const small = SMALL[language];
  if (small) return small[n];
  if (language !== "en" && language !== "ta" && language !== "te") throw new Error("Missing cardinal language");
  return `${language === "ta" && n % 10 ? TA_COMBINING[Math.floor(n / 10)] : TENS[language][Math.floor(n / 10)]}${n % 10 ? ` ${DIGIT_NAMES[language][n % 10]}` : ""}`;
}
const POINT: Record<Language, string> = { en: "point", hi: "दशमलव", mr: "दशांश", bn: "দশমিক", ta: "புள்ளி", te: "దశాంశం" };
const MINUS: Record<Language, string> = { en: "minus", hi: "ऋण", mr: "ऋण", bn: "ঋণাত্মক", ta: "கழித்தல்", te: "మైనస్" };
const PLUS: Record<Language, string> = { en: "plus", hi: "धन", mr: "धन", bn: "ধনাত্মক", ta: "கூட்டல்", te: "ప్లస్" };

export const NATIVE_NUMBER_WORDS = [...new Set((["hi", "mr", "bn", "ta", "te"] as const).flatMap(language =>
  [...DIGIT_NAMES[language], ...TEEN_NAMES[language], ...(SMALL[language] ?? []),
    ...(language === "ta" || language === "te" ? TENS[language] : []),
    ...(language === "ta" ? TA_COMBINING : []), ...SCALES[language].map(([, word]) => word),
    POINT[language], MINUS[language], PLUS[language]]).filter(Boolean))];

export function quantityNumber(value: string, language: Language = "en"): string {
  const match = asciiDigits(value).match(/^([+-]?)(0|[1-9]\d*)(?:\.(\d+))?$/);
  if (!match) throw new Error("Invalid spoken quantity");
  const [, sign, whole, fraction] = match;
  if (whole.length > 100) throw new Error("Spoken quantity is oversized");
  return `${sign ? (sign === "-" ? MINUS[language] : PLUS[language]) + " " : ""}${cardinal(BigInt(whole), language)}`
    + (fraction ? ` ${POINT[language]} ${identifierDigits(fraction, language)}` : "");
}
export function speakNumber(number: SpokenNumber, style: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  return number.role === "identifier" ? identifierDigits(number.value, style.identifierLanguage)
    : quantityNumber(number.value, style.numberLanguage);
}

/** Unstructured source numbers are codes unless an explicit unit identifies a quantity. */
export function sourceNumberText(text: string, style: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const source = asciiDigits(text);
  return source.replace(/[\p{L}]+\d[\p{L}\p{N}]*(?:[-/_][\p{L}\p{N}]+)*|[\p{L}\p{N}]+(?:[-/_][\p{L}\p{N}]+)+|[+-]?\d+(?:\.\d+)?/gu,
    (value: string, offset: number) => {
      if (!/\d/.test(value)) return value;
      const after = source.slice(offset + value.length);
      return /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)
        && /^\s*(?:pieces?|pcs|units?|parts?|tickets?|orders?|hours?|minutes?|seconds?|days?|years?|mm\b|bar\b|rpm\b|kWh\b|kW\b|Hz\b|%|पीस|पार्ट|घंट|मिनट|दिन|साल)/iu.test(after)
        ? quantityNumber(value, style.numberLanguage) : identifierDigits(value, style.identifierLanguage);
    });
}

export function calendarNumberDate(value: string, language: Language = "en"): string {
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))?$/.test(value))
    throw new Error("A calendar date needs an exact date and explicit time zone for timestamps");
  const date = new Date(value), day = value.slice(0, 10);
  if (!Number.isFinite(date.getTime()) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day)
    throw new Error("Invalid calendar date");
  const month = new Intl.DateTimeFormat(LANGUAGE_LOCALES[language], { month: "long", timeZone: "UTC" }).format(date);
  const n = (value: number) => quantityNumber(String(value), language);
  const calendar = `${month} ${n(date.getUTCDate())}, year ${n(date.getUTCFullYear())}`;
  if (value.length === 10) return calendar;
  const component = (value: number, unit: string) => `${n(value)} ${unit}${value === 1 ? "" : "s"}`;
  return `${calendar} at ${component(date.getUTCHours(), "hour")} ${component(date.getUTCMinutes(), "minute")} ${component(date.getUTCSeconds(), "second")}`
    + (date.getUTCMilliseconds() ? ` ${component(date.getUTCMilliseconds(), "millisecond")}` : "") + " UTC";
}

const ENGLISH_NUMBER_WORDS = [...DIGIT_NAMES.en, ...TEEN_NAMES.en, ...TENS.en.filter(Boolean),
  ...SCALES.en.map(([, word]) => word), "point", "minus", "plus"];
const englishRun = new RegExp(`\\b(?:${ENGLISH_NUMBER_WORDS.join("|")})(?:[ -]+(?:${ENGLISH_NUMBER_WORDS.join("|")}))*\\b`, "g");
// Speech transcripts often drop the Devanagari nukta (सुपरवाइजर for सुपरवाइज़र); it is not a different spoken word.
const clean = (text: string) => asciiDigits(text.normalize("NFKC")).toLowerCase().replace(/\u093C/gu, "")
  .replace(/(^|[^\p{L}\p{N}-])([+-]?\d+(?:\.\d+)?)/gu, (_match, prefix: string, value: string) =>
    prefix + value.replace(/^-/, "minus ").replace(/^\+/, "plus ").replace(".", " point "))
  .replace(/[^\p{L}\p{M}\d\s]/gu, " ").replace(/\s+/g, " ").trim();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function expectedEnglishValue(phrase: string): string | undefined {
  const words = phrase.split(" "), sign = words[0] === "minus" ? "-" : words[0] === "plus" ? "+" : "";
  if (sign) words.shift();
  const point = words.indexOf("point"), whole = point < 0 ? words : words.slice(0, point);
  const fraction = point < 0 ? undefined : words.slice(point + 1);
  if (!whole.length || fraction && (!fraction.length || fraction.some(word => !DIGIT_NAMES.en.includes(word)))) return;
  const suffix = fraction ? "." + fraction.map(word => DIGIT_NAMES.en.indexOf(word)).join("") : "";
  if (whole.every(word => DIGIT_NAMES.en.includes(word)))
    return sign + whole.map(word => DIGIT_NAMES.en.indexOf(word)).join("") + suffix;
  let total = 0n, group = 0n;
  for (const word of whole) {
    const digit = DIGIT_NAMES.en.indexOf(word), teen = TEEN_NAMES.en.indexOf(word), tens = TENS.en.indexOf(word);
    const scale = SCALES.en.find(([, name]) => name === word)?.[0];
    if (digit >= 0) group += BigInt(digit);
    else if (teen >= 0) group += BigInt(teen + 10);
    else if (tens >= 2) group += BigInt(tens * 10);
    else if (scale === 100n) group *= scale;
    else if (scale) { total += group * scale; group = 0n; }
    else return;
  }
  const value = sign + String(total + group) + suffix;
  return quantityNumber(value) === phrase ? value : undefined;
}
function expectedNativeValue(phrase: string, language: Language): string | undefined {
  const words = phrase.split(" "), digits = DIGIT_NAMES[language].map(clean);
  const sign = words[0] === clean(MINUS[language]) ? "-" : words[0] === clean(PLUS[language]) ? "+" : "";
  if (sign) words.shift();
  const point = words.indexOf(clean(POINT[language])), whole = point < 0 ? words : words.slice(0, point);
  const fraction = point < 0 ? undefined : words.slice(point + 1);
  if (!whole.length || fraction && (!fraction.length || fraction.some(word => !digits.includes(word)))) return;
  const suffix = fraction ? "." + fraction.map(word => digits.indexOf(word)).join("") : "";
  if (whole.every(word => digits.includes(word))) return sign + whole.map(word => digits.indexOf(word)).join("") + suffix;
  const parse = (input: string): bigint | undefined => {
    for (const [scale, label] of SCALES[language]) {
      const marker = ` ${clean(label)}`, at = input.lastIndexOf(marker);
      if (at < 0 || input[at + marker.length] && input[at + marker.length] !== " ") continue;
      const first = parse(input.slice(0, at)), rest = input.slice(at + marker.length).trim();
      const remainder = rest ? parse(rest) : 0n;
      if (first === undefined || remainder === undefined) return;
      return first * scale + remainder;
    }
    for (let value = 0; value < 100; value++) if (clean(cardinal(BigInt(value), language)) === input) return BigInt(value);
  };
  const wholeValue = parse(whole.join(" "));
  if (wholeValue === undefined || String(wholeValue).length > 100) return;
  const value = sign + String(wholeValue) + suffix;
  return clean(quantityNumber(value, language)) === phrase ? value : undefined;
}
const nativeNumberPattern = [...new Set(NATIVE_NUMBER_WORDS.map(clean))].sort((a, b) => b.length - a.length).join("|");
const nativeRun = new RegExp(`(?<![\\p{L}\\p{M}])(?:${nativeNumberPattern})(?:\\s+(?:${nativeNumberPattern}))*(?![\\p{L}\\p{M}])`, "gu");

/** General prose may use "one" as an article; other exact numeric phrases need typed slots. */
export function hasUnformattedNumberWords(text: string): boolean {
  const normal = clean(text);
  return [...normal.matchAll(englishRun)].some(match => {
    const value = expectedEnglishValue(match[0]);
    return value !== undefined && value !== "1";
  }) || [...normal.matchAll(nativeRun)].some(match =>
    (["hi", "mr", "bn", "ta", "te"] as const).some(language => {
      const value = expectedNativeValue(match[0], language);
      return value !== undefined && value !== "1";
    }));
}

/** Match only exact renderings of the approved phrase, not a fuzzy parser of provider speech. */
export function approvedNumberSpeechMatches(expected: string, heard: string): boolean {
  const normal = clean(expected), alternatives: { start: number; end: number; phrase: string; value: string }[] = [];
  for (const match of normal.matchAll(englishRun)) {
    const value = expectedEnglishValue(match[0]);
    if (value !== undefined) alternatives.push({ start: match.index, end: match.index + match[0].length, phrase: match[0], value });
  }
  for (const match of normal.matchAll(nativeRun)) {
    const value = (["hi", "mr", "bn", "ta", "te"] as const).map(language => expectedNativeValue(match[0], language))
      .find(value => value !== undefined);
    if (value !== undefined) alternatives.push({ start: match.index, end: match.index + match[0].length, phrase: match[0], value });
  }
  alternatives.sort((a, b) => a.start - b.start);
  let pattern = "", offset = 0;
  for (const form of alternatives) {
    pattern += escape(normal.slice(offset, form.start)) + `(?:${escape(form.phrase)}|${escape(clean(form.value))})`;
    offset = form.end;
  }
  pattern += escape(normal.slice(offset));
  return new RegExp(`^${pattern}$`, "u").test(clean(heard));
}
