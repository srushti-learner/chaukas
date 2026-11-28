/** Tickets raised by voice, in the local CMMS. When MaintainX owns tickets, the console only reads them. */
import type { Db } from "../db.js";
import { AdminError } from "./http.js";

export const WORK_ORDER_FILTERS = ["open", "closed", "all"] as const;
export type WorkOrderFilter = typeof WORK_ORDER_FILTERS[number];
export type WorkOrderStatus = "open" | "closed";

const LIST_LIMIT = 200;

/** Newest first. */
export function listWorkOrders(conn: Db, status: WorkOrderFilter) {
  return status === "all"
    ? conn.prepare(`SELECT * FROM work_orders ORDER BY id DESC LIMIT ${LIST_LIMIT}`).all()
    : conn.prepare(`SELECT * FROM work_orders WHERE status=? ORDER BY id DESC LIMIT ${LIST_LIMIT}`).all(status);
}

export function parseWorkOrderStatus(value: unknown): WorkOrderStatus {
  if (value !== "open" && value !== "closed") throw new AdminError("invalid_request", "status is open or closed.");
  return value;
}

/** Open or close a ticket. Returns the previous status and the updated row. */
export function updateWorkOrder(conn: Db, id: number, status: WorkOrderStatus, note: string, by: string) {
  const row = conn.prepare("SELECT * FROM work_orders WHERE id=?").get(id);
  if (!row) throw new AdminError("not_found", "No such work order.", 404);
  if (row.status === status) throw new AdminError("unchanged", `This work order is already ${status}.`, 409);
  conn.prepare("UPDATE work_orders SET status=?,updated_by=?,updated_at=?,note=? WHERE id=?").run(status, by, Date.now() / 1000, note, id);
  return { from: row.status, workOrder: conn.prepare("SELECT * FROM work_orders WHERE id=?").get(id)! };
}
