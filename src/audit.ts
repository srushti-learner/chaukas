/** Audit trace. Append-only rows; every decision in a turn is recorded so any action can be reconstructed. */
import type { Db } from "./db.js";
import { asStorage, type Storage } from "./storage.js";

export interface AuditRow {
  ts: number;
  kind: string;
  payload: Record<string, unknown>;
}

export class Audit {
  private conn: Storage;
  constructor(conn: Db | Storage) { this.conn = asStorage(conn); }

  async log(turnId: string, kind: string, payload: Record<string, unknown> = {}): Promise<void> {
    await this.conn.run({
      sqlite: "INSERT INTO audit(ts,turn_id,kind,payload) VALUES(?,?,?,?)",
      postgres: "INSERT INTO audit(ts,turn_id,kind,payload) VALUES($1,$2,$3,$4)",
    }, [Date.now() / 1000, turnId, kind, JSON.stringify(payload ?? {})]);
  }

  async forTurn(turnId: string): Promise<AuditRow[]> {
    const rows = await this.conn.all<{
      ts: number; kind: string; payload: string | null;
    }>({
      sqlite: "SELECT ts,kind,payload FROM audit WHERE turn_id=? ORDER BY id",
      postgres: "SELECT ts,kind,payload FROM audit WHERE turn_id=$1 ORDER BY id",
    }, [turnId]);
    return rows.map((r) => ({ ts: r.ts, kind: r.kind, payload: JSON.parse(r.payload || "{}") }));
  }
}
