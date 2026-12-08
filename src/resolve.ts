/**
 * Resolve IDs: match what was said to real machine and part records.
 *
 * Order of attempts (all in memory, no database call on the hot path):
 *   1. exact match on a normalised alias            -> resolved, or ambiguous if several records share it
 *   2. fuzzy match on text and on a phonetic key    -> resolved only if clearly ahead, else ambiguous or unknown
 * Numbers are treated as must-match tokens: "press 4" never silently becomes "press 14".
 * A confident wrong match is still possible (noise can turn "press 4" into a clean "press 14"); the second
 * listen and the read-back exist for exactly that case.
 */
import { type Db, dataVersion } from "./db.js";
import { asStorage, readDataVersion, type Storage } from "./storage.js";
import { extract } from "./fuzz.js";
import { normalize, numbers, phoneticKey } from "./normalize.js";

export const NUM_MISMATCH_PENALTY = 0.6;
export const RESOLVE_MIN = 0.88; // best score needed to resolve without asking
export const RESOLVE_MARGIN = 0.12; // lead over the runner-up needed to resolve without asking
export const AMBIGUOUS_MIN = 0.6; // below this the name is treated as unknown
/** Words that say "a machine" without saying which kind, so they never narrow a lookup to a type. */
const GENERIC_EQUIPMENT_WORDS = new Set(["machine", "machines", "mashin", "मशीन", "equipment", "asset", "unit", "line", "लाइन"]);

export type Kind = "machine" | "part";

export interface Candidate {
  kind: Kind;
  id: string;
  label: string;
  score: number;
  alias: string;
}

export interface Resolution {
  status: "resolved" | "ambiguous" | "unknown";
  query: string;
  candidates: Candidate[];
  readShorthand?: true;
}

export const top = (r: Resolution): Candidate | undefined => r.candidates[0];

class Bucket {
  labels = new Map<string, string>();
  aliases = new Map<string, string[]>();
  norms: string[] = [];
  phons: string[] = [];
  nums: string[] = [];
  ids: string[] = [];
  exact = new Map<string, Set<string>>();
}

export class AliasIndex {
  private b: Record<Kind, Bucket> = { machine: new Bucket(), part: new Bucket() };
  private cmmsPartIds = false;
  private cmmsMachineIds = false;
  private unrestricted?: Record<Kind, Bucket>;
  private scope?: Record<Kind, ReadonlySet<string>>;
  private refreshQueue: Promise<void> = Promise.resolve();
  /** The master-data version this index was built from. "" when it was built by hand (tests). */
  version = "";

  // ---- building
  setLabel(kind: Kind, id: string, label: string): void {
    this.b[kind].labels.set(id, label);
  }

  addAlias(kind: Kind, id: string, alias: string): void {
    const b = this.b[kind];
    const n = normalize(alias);
    if (!n) return;
    if (b.exact.get(n)?.has(id)) return;
    b.aliases.set(id, [...(b.aliases.get(id) ?? []), alias]);
    if (!b.exact.has(n)) b.exact.set(n, new Set());
    b.exact.get(n)!.add(id);
    b.norms.push(n);
    b.phons.push(phoneticKey(alias));
    b.nums.push(numbers(n));
    b.ids.push(id);
  }

  /**
   * Load every record and approved alias from the database, replacing whatever is held now.
   *
   * Called at startup and again whenever the master data changes, so an alias an engineer has just approved
   * is live for every worker WITHOUT a server restart. Before this existed the index was read once at start,
   * and an approved alias updated the database, reported success, and was then ignored by the running server.
   */
  load(conn: Db): void {
    this.b = { machine: new Bucket(), part: new Bucket() };
    this.cmmsPartIds = false;
    this.cmmsMachineIds = false;
    for (const r of conn.prepare("SELECT id,name FROM machines").all() as { id: string; name: string }[]) {
      this.setLabel("machine", r.id, r.name);
      this.b.machine.exact.set(normalize(r.id), new Set([r.id]));
    }
    for (const r of conn.prepare("SELECT id,name FROM parts").all() as { id: string; name: string }[]) {
      this.setLabel("part", r.id, r.name);
    }
    const rows = conn.prepare("SELECT kind,record_id,alias FROM aliases WHERE status='approved'").all() as {
      kind: Kind; record_id: string; alias: string;
    }[];
    for (const r of rows) this.addAlias(r.kind, r.record_id, r.alias);
    // Scoped CMMS identifiers are exact keys, never fuzzy/phonetic aliases.
    if (conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cmms_entities'").get()) {
      for (const r of conn.prepare(`SELECT m.id,e.external_id FROM machines m
        JOIN cmms_entities e ON e.kind='machine' AND e.local_id=m.id
        JOIN cmms_scope s ON s.singleton=1`).all() as { id: string; external_id: number }[]) {
        this.cmmsMachineIds = true;
        for (const key of [String(r.external_id), `asset id ${r.external_id}`, `machine id ${r.external_id}`, `id ${r.external_id}`]) {
          const q = normalize(key), exact = this.b.machine.exact;
          if (!exact.has(q)) exact.set(q, new Set());
          exact.get(q)!.add(r.id);
        }
      }
      for (const r of conn.prepare(`SELECT p.id,e.external_id FROM parts p
        JOIN cmms_entities e ON e.kind='part' AND e.local_id=p.id
        JOIN cmms_scope s ON s.singleton=1`).all() as { id: string; external_id: number }[]) {
        this.cmmsPartIds = true;
        for (const key of [r.id, String(r.external_id), `part id ${r.external_id}`, `bearing id ${r.external_id}`, `id ${r.external_id}`]) {
          const q = normalize(key), exact = this.b.part.exact;
          if (!exact.has(q)) exact.set(q, new Set());
          exact.get(q)!.add(r.id);
        }
      }
    }
    this.version = dataVersion(conn);
    this.unrestricted = this.b;
    this.applyScope();
  }

  static fromDb(conn: Db): AliasIndex {
    const idx = new AliasIndex();
    idx.load(conn);
    return idx;
  }

  static async fromStorage(conn: Storage): Promise<AliasIndex> {
    const index = new AliasIndex();
    await index.refreshFromStorage(conn);
    return index;
  }

  refreshFromStorage(conn: Storage): Promise<boolean> {
    const result = this.refreshQueue.then(() => this.loadFromStorage(conn));
    this.refreshQueue = result.then(() => {}, () => {});
    return result;
  }

  private async loadFromStorage(conn: Storage): Promise<boolean> {
    return asStorage(conn).transaction(async tx => {
      const version = await readDataVersion(tx);
      if (this.version !== "" && this.version === version) return false;
      const next = new AliasIndex();
      for (const kind of ["machine", "part"] as const) {
        const sql = kind === "machine" ? "SELECT id,name FROM machines" : "SELECT id,name FROM parts";
        for (const r of await tx.all<{ id: string; name: string }>({ sqlite: sql, postgres: sql })) {
          next.setLabel(kind, r.id, r.name);
          if (kind === "machine") next.b.machine.exact.set(normalize(r.id), new Set([r.id]));
        }
      }
      const aliases = "SELECT kind,record_id,alias FROM aliases WHERE status='approved'";
      for (const r of await tx.all<{ kind: Kind; record_id: string; alias: string }>({ sqlite: aliases, postgres: aliases })) {
        if ((r.kind === "machine" || r.kind === "part") && next.b[r.kind].labels.has(r.record_id)) next.addAlias(r.kind, r.record_id, r.alias);
      }
      const exists = await tx.get({
        sqlite: "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cmms_entities'",
        postgres: "SELECT 1 FROM information_schema.tables WHERE table_schema='chaukas' AND table_name='cmms_entities'",
      });
      if (exists) for (const kind of ["machine", "part"] as const) {
        const sql = kind === "machine"
          ? "SELECT m.id,e.external_id FROM machines m JOIN cmms_entities e ON e.kind='machine' AND e.local_id=m.id JOIN cmms_scope s ON s.singleton=1"
          : "SELECT p.id,e.external_id FROM parts p JOIN cmms_entities e ON e.kind='part' AND e.local_id=p.id JOIN cmms_scope s ON s.singleton=1";
        for (const r of await tx.all<{ id: string; external_id: number }>({ sqlite: sql, postgres: sql })) {
          if (kind === "machine") next.cmmsMachineIds = true; else next.cmmsPartIds = true;
          const keys = kind === "machine"
            ? [String(r.external_id), `asset id ${r.external_id}`, `machine id ${r.external_id}`, `id ${r.external_id}`]
            : [r.id, String(r.external_id), `part id ${r.external_id}`, `bearing id ${r.external_id}`, `id ${r.external_id}`];
          for (const key of keys) {
            const q = normalize(key), exact = next.b[kind].exact;
            if (!exact.has(q)) exact.set(q, new Set());
            exact.get(q)!.add(r.id);
          }
        }
      }
      next.version = version;
      this.b = next.b;
      this.unrestricted = next.b;
      this.cmmsMachineIds = next.cmmsMachineIds;
      this.cmmsPartIds = next.cmmsPartIds;
      this.version = next.version;
      this.applyScope();
      return true;
    });
  }

  /** Reload if the master data changed since this index was built. Returns true if it reloaded. */
  refreshIfStale(conn: Db): boolean {
    if (this.version !== "" && dataVersion(conn) === this.version) return false;
    this.load(conn);
    return true;
  }

  // ---- lookup helpers
  aliasesFor(kind: Kind, id: string): string[] {
    return [...(this.b[kind].aliases.get(id) ?? [])];
  }

  setScope(assets: readonly string[], parts: readonly string[] = []): void {
    this.scope = { machine: new Set(assets), part: new Set(parts) };
    this.unrestricted ??= this.b;
    this.applyScope();
  }

  private applyScope(): void {
    if (!this.scope || !this.unrestricted) return;
    const scoped = { machine: new Bucket(), part: new Bucket() };
    for (const kind of ["machine", "part"] as const) {
      const source = this.unrestricted[kind], target = scoped[kind], allowed = this.scope[kind];
      for (const [id, label] of source.labels) if (allowed.has(id)) {
        target.labels.set(id, label);
        target.aliases.set(id, [...(source.aliases.get(id) ?? [])]);
      }
      for (let i = 0; i < source.ids.length; i++) if (allowed.has(source.ids[i])) {
        target.ids.push(source.ids[i]); target.norms.push(source.norms[i]);
        target.phons.push(source.phons[i]); target.nums.push(source.nums[i]);
      }
      for (const [key, ids] of source.exact) {
        const kept = new Set([...ids].filter(id => allowed.has(id)));
        if (kept.size) target.exact.set(key, kept);
      }
    }
    this.b = scoped;
  }

  label(kind: Kind, id: string): string {
    return this.b[kind].labels.get(id) ?? id;
  }

  options(kind: Kind): [string, string][] {
    return [...this.b[kind].labels.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  }

  exactMentions(kind: Kind, text: string): string[] {
    const query = ` ${normalize(text)} `, found = new Set<string>();
    for (const [alias, ids] of this.b[kind].exact) {
      if (!alias || /^\d+$/.test(alias) || /^(?:bearings?|parts?|brg|बेयरिंग|बियरिंग|पार्ट|বিয়ারিং|பேரிங்|బేరింగ్)$/u.test(alias)) continue;
      if (query.includes(` ${alias} `)) for (const id of ids) found.add(id);
    }
    return [...found];
  }

  /** Read-only shorthand: a numbered suffix of a scoped name, never a new approved write alias. */
  resolveReadMachine(text: string): Resolution {
    const exact = this.resolve("machine", text), q = exact.query;
    if (exact.candidates.some(candidate => candidate.score === 1 && candidate.alias === q)) return exact;
    if (!numbers(q) || q.split(" ").length < 2 || !/\p{L}/u.test(q)) return exact;
    const candidates = this.options("machine")
      .filter(([, label]) => normalize(label).endsWith(` ${q}`) && numbers(normalize(label)) === numbers(q))
      .map(([id, label]): Candidate => ({ kind: "machine", id, label, score: 1, alias: q }));
    return candidates.length ? { status: candidates.length === 1 ? "resolved" : "ambiguous", query: q, candidates, readShorthand: true } : exact;
  }

  private scored(kind: Kind, q: string): Candidate[] {
    const b = this.b[kind];
    if (!b.norms.length) return [];
    const qn = numbers(q);
    const pq = phoneticKey(q);
    const best = new Map<string, Candidate>();
    const consider = (i: number, score: number) => {
      if (b.nums[i] !== qn) score *= NUM_MISMATCH_PENALTY;
      const id = b.ids[i];
      const cur = best.get(id);
      if (cur === undefined || score > cur.score) {
        best.set(id, { kind, id, label: b.labels.get(id) ?? id, score, alias: b.norms[i] });
      }
    };
    for (const m of extract(q, b.norms, 12)) consider(m.index, m.score / 100);
    for (const m of extract(pq, b.phons, 12)) consider(m.index, (0.95 * m.score) / 100);
    return [...best.values()].sort((x, y) => y.score - x.score);
  }

  resolve(kind: Kind, text: string): Resolution {
    const q = normalize(text ?? "");
    if (!q) return { status: "unknown", query: q, candidates: [] };
    const b = this.b[kind];
    const ids = b.exact.get(q);
    if (ids && ids.size) {
      const cands = [...ids].sort().map((id): Candidate => ({ kind, id, label: b.labels.get(id) ?? id, score: 1, alias: q }));
      return { status: cands.length === 1 ? "resolved" : "ambiguous", query: q, candidates: cands };
    }
    if (kind === "part" && this.cmmsPartIds && /^(?:(?:part id|bearing id|id) )?\d+$|^mx p \d+$/.test(q)) {
      return { status: "unknown", query: q, candidates: [] };
    }
    if (kind === "machine" && this.cmmsMachineIds && /^(?:(?:asset id|machine id|id) )?\d+$|^mx a \d+$/.test(q)) {
      return { status: "unknown", query: q, candidates: [] };
    }
    if (kind === "machine") {
      const family = this.options(kind).filter(([, label]) => normalize(label).replace(/\d+/g, " ").trim().replace(/\s+/g, " ") === q);
      if (family.length) return { status: "ambiguous", query: q,
        candidates: family.map(([id, label]) => ({ kind, id, label, score: 1, alias: q })) };
    }
    let scored = this.scored(kind, q);
    if (kind === "machine") {
      // A whole equipment word the worker said ("press") names a type; letter-level fuzz must not trade it for a
      // record that merely contains those letters ("com-press-or 2") because the number happens to agree.
      const typed = this.typeMatches(q);
      if (typed.size) {
        const qn = numbers(q), fuzzed = new Map(scored.map(c => [c.id, c]));
        scored = [...typed].map(id => fuzzed.get(id) ?? { kind, id, label: this.label(kind, id), score: 0, alias: q })
          .sort((x, y) => y.score - x.score || (x.label < y.label ? -1 : 1));
        // The type is certain even when no number agrees: every record of it is a candidate to offer, never "unknown".
        if (!scored.some(c => c.score >= RESOLVE_MIN && numbers(normalize(c.label)) === qn))
          return { status: "ambiguous", query: q, candidates: scored.map(c => ({ ...c, score: Math.max(c.score, AMBIGUOUS_MIN) })) };
      }
    }
    if (!scored.length) return { status: "unknown", query: q, candidates: [] };
    const first = scored[0];
    const second = scored.length > 1 ? scored[1].score : 0;
    if (first.score >= RESOLVE_MIN && first.score - second >= RESOLVE_MARGIN) {
      return { status: "resolved", query: q, candidates: scored.slice(0, 3) };
    }
    if (first.score >= AMBIGUOUS_MIN) return { status: "ambiguous", query: q, candidates: scored.slice(0, 3) };
    return { status: "unknown", query: q, candidates: scored.slice(0, 3) };
  }

  /** Machines one of whose names contains a whole, specific word of the query (generic words like "machine" excluded). */
  private typeMatches(q: string): Set<string> {
    const words = new Set(q.split(" ").filter(w => w.length >= 3 && /^\p{L}+$/u.test(w) && !GENERIC_EQUIPMENT_WORDS.has(w)));
    const found = new Set<string>(), b = this.b.machine;
    if (!words.size) return found;
    for (let i = 0; i < b.norms.length; i++)
      if (b.norms[i].split(" ").some(w => words.has(w))) found.add(b.ids[i]);
    return found;
  }

  shortlist(kind: Kind, text: string, n = 8): [string, string][] {
    const q = normalize(text ?? "");
    return this.scored(kind, q).slice(0, n).map((c): [string, string] => [c.id, c.label]);
  }
}
