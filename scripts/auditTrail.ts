/**
 * Local audit trail for the loopback voice demo.
 *
 * The demo keeps its database in memory, so its audit rows (dialogue act, plan validation, repair, reply,
 * recovery, write) vanish when the process stops, and `/audit/:turn` is deliberately closed to signed-in
 * sessions. `AuditTrail` mirrors new rows into an append-only JSONL file under the gitignored `.cache/`
 * directory; `formatTimeline` renders that file turn by turn for `npm run audit-view`. Local demo only:
 * the server's audit access policy is unchanged.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Db } from "../src/db.js";

export const AUDIT_TRAIL_DIR = path.join(".cache", "voice-audit");

/** One audit row as written to the trail: the `audit` table with its payload decoded. */
export interface AuditEntry {
  id: number;
  ts: number;
  turn_id: string | null;
  kind: string;
  payload: Record<string, unknown>;
}

interface AuditRow { id: number; ts: number; turn_id: string | null; kind: string; payload: string | null }

function decodePayload(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : { value };
  } catch {
    return { raw };
  }
}

/** Mirrors rows appended to the `audit` table into a JSONL file, each row exactly once. */
export class AuditTrail {
  private lastId = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly conn: Db, readonly file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
  }

  /** Appends every row added since the previous flush and returns how many were written. */
  flush(): number {
    const rows = this.conn.prepare("SELECT id,ts,turn_id,kind,payload FROM audit WHERE id>? ORDER BY id")
      .all(this.lastId) as unknown as AuditRow[];
    if (rows.length === 0) return 0;
    const lines = rows.map(row => JSON.stringify({
      id: Number(row.id), ts: row.ts, turn_id: row.turn_id, kind: row.kind, payload: decodePayload(row.payload),
    } satisfies AuditEntry));
    appendFileSync(this.file, `${lines.join("\n")}\n`);
    this.lastId = Number(rows[rows.length - 1].id);
    return rows.length;
  }

  /** Flushes on an interval; a failed flush is reported and retried on the next tick. */
  start(intervalMs = 1000): void {
    this.stop(false);
    this.timer = setInterval(() => {
      try { this.flush(); } catch (error) { console.error(`audit trail flush failed: ${String(error)}`); }
    }, intervalMs);
    this.timer.unref();
  }

  /** Stops the interval and, unless told otherwise, writes any remaining rows. */
  stop(flush = true): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (flush) this.flush();
  }
}

/** Parses trail text, skipping blank or partially written lines. */
export function parseAuditTrail(text: string): AuditEntry[] {
  const entries: AuditEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Partial<AuditEntry>;
      if (typeof value.kind === "string" && typeof value.ts === "number")
        entries.push({ id: Number(value.id ?? 0), ts: value.ts, turn_id: value.turn_id ?? null, kind: value.kind,
          payload: value.payload && typeof value.payload === "object" ? value.payload : {} });
    } catch { /* a line still being written */ }
  }
  return entries;
}

export interface AuditTurn { turnId: string; entries: AuditEntry[] }

/** Groups entries by turn, ordered by each turn's first row. Rows without a turn form their own group. */
export function groupTurns(entries: readonly AuditEntry[]): AuditTurn[] {
  const turns = new Map<string, AuditEntry[]>();
  for (const entry of entries) {
    const key = entry.turn_id ?? "(no turn)";
    const list = turns.get(key);
    if (list) list.push(entry); else turns.set(key, [entry]);
  }
  return [...turns].map(([turnId, list]) => ({ turnId, entries: list }));
}

/** Audit kinds that mean an interpretation or operation went wrong; the timeline flags them with `!`. */
const PROBLEM = /fail|error|validation|repair|recovery|skipped/u;

export interface TimelineOptions {
  /** Show only the last N turns (default: all). */
  last?: number;
  /** Show only this turn id. */
  turn?: string;
  /** Do not truncate payloads. */
  full?: boolean;
  /** Formats a timestamp in seconds; defaults to local HH:MM:SS.mmm. */
  clock?: (ts: number) => string;
}

function localClock(ts: number): string {
  const date = new Date(ts * 1000), pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/** Renders the trail as a per-turn timeline, newest turn last. */
export function formatTimeline(entries: readonly AuditEntry[], options: TimelineOptions = {}): string {
  const clock = options.clock ?? localClock;
  let turns = groupTurns(entries);
  if (options.turn) turns = turns.filter(turn => turn.turnId === options.turn);
  if (options.last !== undefined && options.last > 0) turns = turns.slice(-options.last);
  if (turns.length === 0) return "No audit rows yet. Speak to Chaukas, then run this again (or use --follow).";
  return turns.map(turn => {
    const problems = turn.entries.filter(entry => PROBLEM.test(entry.kind)).length;
    const header = `── turn ${turn.turnId} · ${clock(turn.entries[0].ts)} · ${turn.entries.length} rows`
      + (problems ? ` · ${problems} problem${problems === 1 ? "" : "s"}` : "");
    return [header, ...turn.entries.map(entry => formatEntry(entry, clock, options.full))].join("\n");
  }).join("\n\n");
}

export function formatEntry(entry: AuditEntry, clock: (ts: number) => string = localClock, full = false): string {
  const payload = JSON.stringify(entry.payload);
  const shown = full || payload.length <= 280 ? payload : `${payload.slice(0, 277)}...`;
  return `${PROBLEM.test(entry.kind) ? "!" : " "} ${clock(entry.ts)}  ${entry.kind.padEnd(24)} ${shown}`;
}
