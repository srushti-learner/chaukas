/** Audit trace. Append-only rows; every decision in a turn is recorded so any action can be reconstructed. */
import type { Db } from "./db.js";

export interface AuditRow {
  ts: number;
  kind: string;
  payload: Record<string, unknown>;
}

export class Audit {
  constructor(private conn: Db) {}

  log(turnId: string, kind: string, payload: Record<string, unknown> = {}): void {
    this.conn.prepare("INSERT INTO audit(ts,turn_id,kind,payload) VALUES(?,?,?,?)")
      .run(Date.now() / 1000, turnId, kind, JSON.stringify(payload ?? {}));
  }

  forTurn(turnId: string): AuditRow[] {
    const rows = this.conn.prepare("SELECT ts,kind,payload FROM audit WHERE turn_id=? ORDER BY id").all(turnId) as {
      ts: number; kind: string; payload: string | null;
    }[];
    return rows.map((r) => ({ ts: r.ts, kind: r.kind, payload: JSON.parse(r.payload || "{}") }));
  }
}
