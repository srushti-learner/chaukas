/**
 * Fuzzy string similarity, same definition as rapidfuzz's `fuzz.ratio` (the Python version used it):
 *   ratio(a, b) = 100 * (1 - indel_distance / (len(a) + len(b))),  indel_distance = len(a) + len(b) - 2 * LCS
 *
 * LATENCY: the query is fixed while we score it against every alias, so we precompile the query once into
 * bit masks and compute each LCS with the bit-parallel algorithm (one pass over the alias, a few integer ops
 * per character). Queries longer than 30 characters fall back to the plain dynamic-programming LCS.
 */

const MAX_BITS = 30;

export function lcsLengthDP(a: string, b: string): number {
  if (!a.length || !b.length) return 0;
  let prev = new Uint16Array(b.length + 1);
  let cur = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      cur[j] = ca === b.charCodeAt(j - 1) ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

function popcount(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** A query compiled once, then scored against many choices. */
export class Pattern {
  private masks: Map<number, number> | null = null;
  private full = 0;

  constructor(readonly text: string) {
    const m = text.length;
    if (m > 0 && m <= MAX_BITS) {
      this.masks = new Map();
      for (let i = 0; i < m; i++) {
        const c = text.charCodeAt(i);
        this.masks.set(c, (this.masks.get(c) ?? 0) | (1 << i));
      }
      this.full = (1 << m) - 1; // m <= 30, so sums stay inside 31-bit integers
    }
  }

  lcs(b: string): number {
    if (!this.masks) return lcsLengthDP(this.text, b);
    const full = this.full;
    let s = full;
    for (let j = 0; j < b.length; j++) {
      const u = s & (this.masks.get(b.charCodeAt(j)) ?? 0);
      s = ((s + u) | (s - u)) & full;
    }
    return this.text.length - popcount(s);
  }

  ratio(b: string): number {
    const total = this.text.length + b.length;
    if (total === 0) return 100;
    const dist = total - 2 * this.lcs(b);
    return (1 - dist / total) * 100;
  }
}

export function ratio(a: string, b: string): number {
  return new Pattern(a).ratio(b);
}

export interface Match {
  choice: string;
  score: number;
  index: number;
}

/** Best `limit` matches, highest score first, ties by position (like rapidfuzz `process.extract`). */
export function extract(query: string, choices: string[], limit: number): Match[] {
  const p = new Pattern(query);
  const all: Match[] = choices.map((c, i) => ({ choice: c, score: p.ratio(c), index: i }));
  all.sort((x, y) => y.score - x.score || x.index - y.index);
  return all.slice(0, limit);
}

/** Single best match at or above `cutoff`, or null (like rapidfuzz `process.extractOne`). */
export function extractOne(query: string, choices: string[], cutoff: number): Match | null {
  const p = new Pattern(query);
  let best: Match | null = null;
  choices.forEach((c, i) => {
    const s = p.ratio(c);
    if (s >= cutoff && (best === null || s > best.score)) best = { choice: c, score: s, index: i };
  });
  return best;
}
