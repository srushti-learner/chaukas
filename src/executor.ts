/**
 * Idempotent executor. The same confirmed action can be submitted twice (retry, cancelled and resent
 * function call) and still creates exactly one record: every write carries a unique idempotency key.
 *
 * The local/default executor writes to SQLite. MaintainX implements the asynchronous operational boundary below.
 */
import { type Action, canonical } from "./actions.js";
import type { Db } from "./db.js";
import { asStorage, type Storage } from "./storage.js";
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
  readonly internalRequests?: boolean;
  readonly cmmsWrites?: boolean;
  stock(partId: string): number | Promise<number>;
  partRecordId?(partId: string): string | Promise<string>;
  machineRecordId?(machineId: string): string | Promise<string>;
  openWorkOrders(machineId: string): { id: number; issue: string | null; status?: string }[] | Promise<{ id: number; issue: string | null; status?: string }[]>;
  openDuplicatePartRequest(partId: string, machineId: string | null): number | null | Promise<number | null>;
  execute(action: Action, opts: { idemKey: string; user: string; tier: Tier; onStage?: (name: string) => void }): ExecResult | Promise<ExecResult>;
  unsupported?(action: Action, tier: Tier): string | null;
  cmmsRead?(query: CmmsQuery): Promise<CmmsView>;
  prepareNote?(ticketId: number, note: string): Promise<Action>;
  prepareEdit?(operation: import("./cmmsOperations.js").TicketEdit["operation"], ticketId: number, value: string): Promise<Action>;
  prepareEffect?(request: import("./cmmsOperations.js").EffectRequest): Promise<Action>;
  /** Links the fault discussion that preceded a newly created internal request; never creates or changes a request. */
  recordInvestigation?(requestId: number, report: import("./investigation.js").InvestigationReport): Promise<void>;
}

const nowS = () => Date.now() / 1000;

export class Executor {
  private conn: Storage;
  constructor(conn: Db | Storage) { this.conn = asStorage(conn); }

  // ---- reads (live, never cached: stock and status change outside Chaukas)
  async stock(partId: string): Promise<number> {
    const r = await this.conn.get<{ stock: number }>({
      sqlite: "SELECT stock FROM parts WHERE id=?", postgres: "SELECT stock FROM parts WHERE id=$1",
    }, [partId]);
    return r ? Number(r.stock) : 0;
  }

  openWorkOrders(machineId: string): Promise<{ id: number; issue: string | null }[]> {
    return this.conn.all({
      sqlite: "SELECT id,issue FROM work_orders WHERE machine_id=? AND status='open' ORDER BY id",
      postgres: "SELECT id,issue FROM work_orders WHERE machine_id=$1 AND status='open' ORDER BY id",
    }, [machineId]);
  }

  async openDuplicatePartRequest(partId: string, machineId: string | null): Promise<number | null> {
    const r = await this.conn.get<{ id: number }>({
      sqlite: "SELECT id FROM part_requests WHERE part_id=? AND COALESCE(machine_id,'')=COALESCE(?,'') AND status='open' ORDER BY id LIMIT 1",
      postgres: "SELECT id FROM part_requests WHERE part_id=$1 AND COALESCE(machine_id,'')=COALESCE($2,'') AND status='open' ORDER BY id LIMIT 1",
    }, [partId, machineId]);
    return r ? Number(r.id) : null;
  }

  // ---- writes
  async execute(action: Action, opts: { idemKey: string; user: string; tier: Tier }): Promise<ExecResult> {
    const { idemKey, user, tier } = opts;
    const now = nowS();
    return this.conn.transaction(async c => {
      const idOf = async (table: "approvals" | "work_orders" | "part_requests", key: string) => {
        const statements = {
          approvals: { sqlite: "SELECT id FROM approvals WHERE idem_key=?", postgres: "SELECT id FROM approvals WHERE idem_key=$1" },
          work_orders: { sqlite: "SELECT id FROM work_orders WHERE idem_key=?", postgres: "SELECT id FROM work_orders WHERE idem_key=$1" },
          part_requests: { sqlite: "SELECT id FROM part_requests WHERE idem_key=?", postgres: "SELECT id FROM part_requests WHERE idem_key=$1" },
        };
        const row = await c.get<{ id: number }>(statements[table], [key]);
        if (!row) throw new Error("Missing idempotent execution receipt");
        return Number(row.id);
      };
      if (tier === Tier.CRITICAL) {
        const r = await c.run({
          sqlite: "INSERT INTO approvals(kind,payload,idem_key,created_at,requested_by) VALUES(?,?,?,?,?) ON CONFLICT(idem_key) DO NOTHING",
          postgres: "INSERT INTO approvals(kind,payload,idem_key,created_at,requested_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(idem_key) DO NOTHING",
        }, [action.name, JSON.stringify(canonical(action)), idemKey, now, user]);
        const created = Number(r.changes) === 1;
        const id = await idOf("approvals", idemKey);
        const say = created
          ? `Sent to the engineer for approval, request ${id}. Do not proceed until it is approved.`
          : `Already sent to the engineer, request ${id}.`;
        return { ok: true, created, kind: "approval", id, say };
      }

      if (action.name === "report_breakdown") {
        const r = await c.run({
          sqlite: "INSERT INTO work_orders(machine_id,issue,idem_key,created_at,created_by) VALUES(?,?,?,?,?) ON CONFLICT(idem_key) DO NOTHING",
          postgres: "INSERT INTO work_orders(machine_id,issue,idem_key,created_at,created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(idem_key) DO NOTHING",
        }, [action.machineId, action.issue, idemKey, now, user]);
        const created = Number(r.changes) === 1;
        const wo = await idOf("work_orders", idemKey);
        for (const p of action.parts) await c.run({
          sqlite: "INSERT INTO part_requests(part_id,qty,machine_id,idem_key,work_order_id,created_at,created_by) VALUES(?,?,?,?,?,?,?) ON CONFLICT(idem_key) DO NOTHING",
          postgres: "INSERT INTO part_requests(part_id,qty,machine_id,idem_key,work_order_id,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(idem_key) DO NOTHING",
        }, [p.partId, p.qty!, action.machineId, `${idemKey}:${p.partId}`, wo, now, user]);
        const n = action.parts.length;
        const extra = n ? ` with ${n} part request${n !== 1 ? "s" : ""}` : "";
        const say = created ? `Done. Work order ${wo} created for ${action.machineLabel}${extra}.` : `Already done. Work order ${wo}.`;
        return { ok: true, created, kind: "work_order", id: wo, say };
      }

      if (action.name === "request_part") {
        const ids: number[] = [];
        let createdAny = false;
        for (const p of action.parts) {
          const key = `${idemKey}:${p.partId}`;
          const r = await c.run({
            sqlite: "INSERT INTO part_requests(part_id,qty,machine_id,idem_key,created_at,created_by) VALUES(?,?,?,?,?,?) ON CONFLICT(idem_key) DO NOTHING",
            postgres: "INSERT INTO part_requests(part_id,qty,machine_id,idem_key,created_at,created_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(idem_key) DO NOTHING",
          }, [p.partId, p.qty!, action.machineId, key, now, user]);
          createdAny = createdAny || Number(r.changes) === 1;
          ids.push(await idOf("part_requests", key));
        }
        const say = createdAny ? `Done. Part request ${ids.join(", ")} created.` : `Already done. Part request ${ids.join(", ")}.`;
        return { ok: true, created: createdAny, kind: "part_request", id: ids, say };
      }

      return { ok: false, created: false, kind: "unsupported", id: null, say: "I cannot do that action yet." };
    });
  }
}
