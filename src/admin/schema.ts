import type { Db } from "../db.js";

const prepared = new WeakSet<Db>();

/** Columns the engineer's decisions write. Added here, not in src/db.ts, so stream A's schema is untouched. */
export function ensureAdminSchema(conn: Db): void {
  if (prepared.has(conn)) return;
  const add = (table: string, columns: string[]) => {
    const have = new Set(conn.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name)));
    for (const column of columns) if (!have.has(column.split(" ")[0])) conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
  };
  add("approvals", ["decided_by TEXT", "decided_at REAL", "decision_reason TEXT", "notified_at REAL"]);
  add("work_orders", ["updated_by TEXT", "updated_at REAL", "note TEXT"]);
  prepared.add(conn);
}
