import { DEFAULT_NUMBER_SPEECH, type NumberSpeech } from "./numberSpeech.js";

/** Languages with reviewed, locally varied conversational scaffolding. Others keep a single reviewed form. */
export type PhrasedLanguage = "en" | "hi" | "mr";
export type Phrase = Readonly<Record<PhrasedLanguage, string>>;
export type Variants<T> = readonly [T, ...T[]];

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
