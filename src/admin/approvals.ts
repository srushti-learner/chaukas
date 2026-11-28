/**
 * Approvals: safety-critical actions a worker confirmed by voice, waiting for an engineer. Decided rows are
 * kept (status, decided_by, decided_at, decision_reason) so the console's Approved, Rejected and All filters
 * are the decision history.
 */
import type { Db } from "../db.js";
import { AdminError } from "./http.js";

export const APPROVAL_FILTERS = ["pending", "approved", "rejected", "all"] as const;
export type ApprovalFilter = typeof APPROVAL_FILTERS[number];
export type Decision = "approved" | "rejected";

const LIST_LIMIT = 200;

export function approvalRow(row: Record<string, unknown>) {
  let payload: unknown = row.payload;
  try { payload = JSON.parse(String(row.payload)); } catch { /* keep raw text */ }
  return { id: Number(row.id), kind: row.kind, payload, status: row.status, created_at: row.created_at, requested_by: row.requested_by,
    decided_by: row.decided_by ?? null, decided_at: row.decided_at ?? null, decision_reason: row.decision_reason ?? null,
    notified_at: row.notified_at ?? null };
}

/** Newest first. */
export function listApprovals(conn: Db, status: ApprovalFilter) {
  const rows = status === "all"
    ? conn.prepare(`SELECT * FROM approvals ORDER BY id DESC LIMIT ${LIST_LIMIT}`).all()
    : conn.prepare(`SELECT * FROM approvals WHERE status=? ORDER BY id DESC LIMIT ${LIST_LIMIT}`).all(status);
  return rows.map(approvalRow);
}

export function parseDecision(value: unknown): Decision {
  if (value !== "approved" && value !== "rejected") throw new AdminError("invalid_request", "decision is approved or rejected.");
  return value;
}

/**
 * Decide a pending approval once. With `fourEyes`, the person who asked for a safety-critical action cannot
 * also sign it off. Returns the updated row and the original requester's details for the audit log.
 */
export function decideApproval(conn: Db, id: number, decision: Decision, reason: string, by: string, fourEyes: boolean) {
  const row = conn.prepare("SELECT * FROM approvals WHERE id=?").get(id);
  if (!row) throw new AdminError("not_found", "No such approval.", 404);
  if (row.status !== "pending") throw new AdminError("already_decided", `This approval is already ${String(row.status)}.`, 409);
  if (fourEyes && String(row.requested_by ?? "").toLowerCase() === by.toLowerCase()) {
    throw new AdminError("self_approval", "Another engineer must decide an approval you requested.", 403);
  }
  const changed = conn.prepare("UPDATE approvals SET status=?,decided_by=?,decided_at=?,decision_reason=? WHERE id=? AND status='pending'")
    .run(decision, by, Date.now() / 1000, reason, id);
  if (!changed.changes) throw new AdminError("already_decided", "This approval was decided by someone else just now.", 409);
  return { kind: row.kind, requested_by: row.requested_by, approval: approvalRow(conn.prepare("SELECT * FROM approvals WHERE id=?").get(id)!) };
}
