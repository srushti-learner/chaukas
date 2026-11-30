/**
 * Turn spoken text into a comparable form: lowercase, number words to digits, a phonetic skeleton.
 *
 * Hindi and English number words are mapped to digits so "chhe do shunya paanch" and "six two zero five" both
 * become "6205". Teen words ("chaudah", "fourteen") become 14. Everything else passes through, and the fuzzy
 * and phonetic matching in resolve.ts absorbs spelling differences.
 */
import { extractOne } from "./fuzz.js";
import { asciiDigits, NATIVE_DIGITS, NATIVE_NUMBERS, NATIVE_TERMS } from "./language.js";

export const DIGIT_WORDS: Record<string, number> = {
  ...NATIVE_DIGITS,
  zero: 0, shunya: 0, sifar: 0,
  ek: 1, one: 1,
  do: 2, two: 2,
  teen: 3, three: 3,
  char: 4, chaar: 4, four: 4,
  paanch: 5, panch: 5, five: 5,
  chhe: 6, chhah: 6, che: 6, six: 6,
  saat: 7, seven: 7,
  aath: 8, eight: 8,
  nau: 9, nine: 9,
};

export const TEEN_WORDS: Record<string, number> = {
  ...NATIVE_NUMBERS,
  das: 10, ten: 10, gyarah: 11, eleven: 11, barah: 12, bara: 12, twelve: 12,
  terah: 13, thirteen: 13, chaudah: 14, fourteen: 14, pandrah: 15, fifteen: 15,
  solah: 16, sixteen: 16, satrah: 17, seventeen: 17, atharah: 18, eighteen: 18,
  unnis: 19, nineteen: 19, bees: 20, twenty: 20, pachaas: 50, fifty: 50,
};

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// Longer number words may be misspelled ("chauda" for "chaudah"); short words must match exactly.
const FUZZY_NUMBER_WORDS: [string, string][] = [
  ...Object.entries(TEEN_WORDS).filter(([w]) => w.length >= 5).map(([w, v]): [string, string] => [w, String(v)]),
  ...Object.entries(DIGIT_WORDS).filter(([w]) => w.length >= 5).map(([w, v]): [string, string] => [w, String(v)]),
];
const FUZZY_KEYS = FUZZY_NUMBER_WORDS.map(([w]) => w);
const fuzzyCache = new Map<string, string | null>();

const isDigits = (t: string) => /^[0-9]+$/.test(t);
const isAlpha = (t: string) => /^[a-z]+$/.test(t);

function fuzzyNumber(tok: string): string | null {
  if (tok.length < 5 || !isAlpha(tok)) return null;
  const cached = fuzzyCache.get(tok);
  if (cached !== undefined) return cached;
  const hit = extractOne(tok, FUZZY_KEYS, 85);
  const out = hit ? FUZZY_NUMBER_WORDS[hit.index][1] : null;
  if (fuzzyCache.size > 4096) fuzzyCache.clear();
  fuzzyCache.set(tok, out);
  return out;
}

const SPLIT_ALPHA_DIGIT = /(?<=[\p{L}\p{M}])(?=\d)|(?<=\d)(?=[\p{L}\p{M}])/gu;
const NON_WORD = /[^\p{L}\p{M}0-9\s]+/gu;
const WS = /\s+/g;

export function normalize(text: string): string {
  let t = asciiDigits(text.normalize("NFKC")).toLowerCase().trim();
  t = t.replace(NON_WORD, " ").replace(WS, " ").replace(SPLIT_ALPHA_DIGIT, " ");
  const out: string[] = [];
  const digitRun: string[] = [];
  const flush = () => {
    if (digitRun.length) {
      out.push(digitRun.join(""));
      digitRun.length = 0;
    }
  };
  for (const word of t.split(/\s+/).filter(Boolean)) {
    const tok = NATIVE_TERMS[word] ?? word;
    if (has(TEEN_WORDS, tok)) {
      flush();
      out.push(String(TEEN_WORDS[tok]));
    } else if (has(DIGIT_WORDS, tok)) {
      digitRun.push(String(DIGIT_WORDS[tok]));
    } else if (isDigits(tok)) {
      digitRun.push(tok);
    } else {
      const fz = fuzzyNumber(tok);
      flush();
      out.push(fz ?? tok);
    }
  }
  flush();
  return out.join(" ");
}

const PHON_MAP: [string, string][] = [
  ["chh", "c"], ["ch", "c"], ["sh", "s"], ["kh", "k"], ["gh", "g"], ["ph", "f"], ["th", "t"],
  ["dh", "d"], ["bh", "b"], ["oo", "u"], ["ee", "i"], ["aa", "a"], ["w", "v"], ["z", "j"], ["q", "k"],
];

function phonToken(tok: string): string {
  if (isDigits(tok)) return tok;
  for (const [a, b] of PHON_MAP) tok = tok.replaceAll(a, b);
  if (!tok) return tok;
  const s = tok[0] + tok.slice(1).replace(/[aeiouyh]/g, ""); // drop vowels after the first letter
  return s.replace(/(.)\1+/g, "$1"); // collapse repeats
}

export function phoneticKey(text: string): string {
  return normalize(text).split(" ").filter(Boolean).map(phonToken).join(" ");
}

/** The digit groups in a normalised string, as one comparable key ("press 14" -> "14"). */
export function numbers(textNorm: string): string {
  return (textNorm.match(/\d+/g) ?? []).join(",");
}
