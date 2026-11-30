/**
 * Idempotent executor. The same confirmed action can be submitted twice (retry, cancelled and resent
 * function call) and still creates exactly one record: every write carries a unique idempotency key.
 *
 * The local/default executor writes to SQLite. MaintainX implements the asynchronous operational boundary below.
 */
import { type Action, canonical } from "./actions.js";
import type { Db } from "./db.js";
import { Tier } from "./risk.js";
import type { CmmsQuery, CmmsView } from "./cmmsOperations.js";

export interface ExecResult {
  ok: boolean;
  created: boolean;
  kind: "approval" | "work_order" | "part_request" | "note" | "ticket_update" | "schedule_update" | "inventory_update" | "unsupported" | "error" | "unknown";
  id: number | number[] | null;
  say: string;
  externalId?: string;
  externalStatus?: string;
  ticketId?: number;
}

export interface OperationalExecutor {
  stock(partId: string): number | Promise<number>;
  partRecordId?(partId: string): string;
  machineRecordId?(machineId: string): string;
  openWorkOrders(machineId: string): { id: number; issue: string | null; status?: string }[] | Promise<{ id: number; issue: string | null; status?: string }[]>;
  openDuplicatePartRequest(partId: string, machineId: string | null): number | null | Promise<number | null>;
  execute(action: Action, opts: { idemKey: string; user: string; tier: Tier; onStage?: (name: string) => void }): ExecResult | Promise<ExecResult>;
  unsupported?(action: Action, tier: Tier): string | null;
  cmmsRead?(query: CmmsQuery): Promise<CmmsView>;
  prepareNote?(ticketId: number, note: string): Promise<Action>;
  prepareEdit?(operation: import("./cmmsOperations.js").TicketEdit["operation"], ticketId: number, value: string): Promise<Action>;
  prepareEffect?(request: import("./cmmsOperations.js").EffectRequest): Promise<Action>;
}

const nowS = () => Date.now() / 1000;

export class Executor {
  constructor(private conn: Db) {}

  // ---- reads (live, never cached: stock and status change outside Chaukas)
  stock(partId: string): number {
    const r = this.conn.prepare("SELECT stock FROM parts WHERE id=?").get(partId) as { stock: number } | undefined;
    return r ? Number(r.stock) : 0;
  }

  openWorkOrders(machineId: string): { id: number; issue: string | null }[] {
    return this.conn.prepare("SELECT id,issue FROM work_orders WHERE machine_id=? AND status='open' ORDER BY id")
      .all(machineId) as { id: number; issue: string | null }[];
  }

  openDuplicatePartRequest(partId: string, machineId: string | null): number | null {
    const r = this.conn.prepare(
      "SELECT id FROM part_requests WHERE part_id=? AND IFNULL(machine_id,'')=IFNULL(?,'') AND status='open' ORDER BY id LIMIT 1",
    ).get(partId, machineId) as { id: number } | undefined;
    return r ? Number(r.id) : null;
  }

  // ---- writes
  execute(action: Action, opts: { idemKey: string; user: string; tier: Tier }): ExecResult {
    const { idemKey, user, tier } = opts;
    const now = nowS();
    const c = this.conn;
    const idOf = (table: string, key: string) =>
      Number((c.prepare(`SELECT id FROM ${table} WHERE idem_key=?`).get(key) as { id: number }).id);
    c.exec("BEGIN IMMEDIATE");
    try {
      if (tier === Tier.CRITICAL) {
        const r = c.prepare("INSERT OR IGNORE INTO approvals(kind,payload,idem_key,created_at,requested_by) VALUES(?,?,?,?,?)")
          .run(action.name, JSON.stringify(canonical(action)), idemKey, now, user);
        const created = Number(r.changes) === 1;
        const id = idOf("approvals", idemKey);
        c.exec("COMMIT");
        const say = created
          ? `Sent to the engineer for approval, request ${id}. Do not proceed until it is approved.`
          : `Already sent to the engineer, request ${id}.`;
        return { ok: true, created, kind: "approval", id, say };
      }

      if (action.name === "report_breakdown") {
        const r = c.prepare("INSERT OR IGNORE INTO work_orders(machine_id,issue,idem_key,created_at,created_by) VALUES(?,?,?,?,?)")
          .run(action.machineId, action.issue, idemKey, now, user);
        const created = Number(r.changes) === 1;
        const wo = idOf("work_orders", idemKey);
        const ins = c.prepare("INSERT OR IGNORE INTO part_requests(part_id,qty,machine_id,idem_key,work_order_id,created_at,created_by) VALUES(?,?,?,?,?,?,?)");
        for (const p of action.parts) ins.run(p.partId, p.qty, action.machineId, `${idemKey}:${p.partId}`, wo, now, user);
        c.exec("COMMIT");
        const n = action.parts.length;
        const extra = n ? ` with ${n} part request${n !== 1 ? "s" : ""}` : "";
        const say = created ? `Done. Work order ${wo} created for ${action.machineLabel}${extra}.` : `Already done. Work order ${wo}.`;
        return { ok: true, created, kind: "work_order", id: wo, say };
      }

      if (action.name === "request_part") {
        const ids: number[] = [];
        let createdAny = false;
        const ins = c.prepare("INSERT OR IGNORE INTO part_requests(part_id,qty,machine_id,idem_key,created_at,created_by) VALUES(?,?,?,?,?,?)");
        for (const p of action.parts) {
          const key = `${idemKey}:${p.partId}`;
          const r = ins.run(p.partId, p.qty, action.machineId, key, now, user);
          createdAny = createdAny || Number(r.changes) === 1;
          ids.push(idOf("part_requests", key));
        }
        c.exec("COMMIT");
        const say = createdAny ? `Done. Part request ${ids.join(", ")} created.` : `Already done. Part request ${ids.join(", ")}.`;
        return { ok: true, created: createdAny, kind: "part_request", id: ids, say };
      }

      c.exec("ROLLBACK");
      return { ok: false, created: false, kind: "unsupported", id: null, say: "I cannot do that action yet." };
    } catch (e) {
      try {
        c.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw e;
    }
  }
}
