/**
 * Closing the approval loop by voice (PLAN.md handoff 7): once an engineer decides an approval, the worker who
 * asked for it hears the outcome at the start of their next spoken reply. A notice is marked delivered only
 * after it was actually sent to Gemini Live, so a session that ends first leaves it for the next one.
 *
 * Notices are informational. They never execute anything, and a software approval does not replace the
 * plant's physical lockout procedure, which is why an approved lockout says to follow it.
 */
import type { Db } from "../db.js";
import type { Language } from "../language.js";
import { spokenDigits, spokenEquipment } from "../readback.js";
import { ensureAdminSchema } from "./schema.js";

export interface ApprovalNotice {
  id: number;
  kind: string;
  status: "approved" | "rejected";
  machineLabel: string;
  decidedBy: string;
  reason: string;
}

/** Decided, not yet delivered approvals that this worker requested, oldest first (at most five per reply). */
export function pendingNotices(conn: Db, user: string): ApprovalNotice[] {
  ensureAdminSchema(conn);
  const rows = conn.prepare(`SELECT id, kind, payload, status, decided_by, decision_reason FROM approvals
    WHERE requested_by = ? COLLATE NOCASE AND status IN ('approved','rejected') AND notified_at IS NULL
    ORDER BY decided_at, id LIMIT 5`).all(user);
  return rows.map((row) => {
    let machineId: unknown = null;
    try { machineId = (JSON.parse(String(row.payload)) as { machine_id?: unknown }).machine_id; } catch { /* malformed payload */ }
    const machine = typeof machineId === "string"
      ? conn.prepare("SELECT name FROM machines WHERE id=?").get(machineId) as { name?: string } | undefined : undefined;
    return { id: Number(row.id), kind: String(row.kind), status: row.status as ApprovalNotice["status"],
      machineLabel: machine?.name ?? "", decidedBy: String(row.decided_by ?? "an engineer"), reason: String(row.decision_reason ?? "") };
  });
}

/** Records delivery. Only rows still undelivered change, so two sessions never both claim the same notice. */
export function markNotified(conn: Db, ids: number[]): number[] {
  ensureAdminSchema(conn);
  const at = Date.now() / 1000;
  const mark = conn.prepare("UPDATE approvals SET notified_at=? WHERE id=? AND notified_at IS NULL");
  return ids.filter((id) => Number(mark.run(at, id).changes) === 1);
}

function englishSubject(n: ApprovalNotice): string {
  const on = n.machineLabel ? ` for ${n.machineLabel}` : "";
  if (n.kind === "request_lockout") return `lockout request ${n.id}${on}`;
  if (n.kind === "request_part") return `part request ${n.id}${on}`;
  if (n.kind === "report_breakdown") return `breakdown report ${n.id}${on}`;
  if (n.kind === "unknown_entity") return `request ${n.id} that was sent for review`;
  return `request ${n.id}${on}`;
}

function hindiSubject(n: ApprovalNotice): string {
  const id = spokenDigits(String(n.id), "hi");
  const on = n.machineLabel ? `${spokenEquipment(n.machineLabel, "hi")} के लिए ` : "";
  if (n.kind === "request_lockout") return `${on}लॉकआउट अनुरोध ${id}`;
  if (n.kind === "request_part") return `${on}पार्ट अनुरोध ${id}`;
  if (n.kind === "report_breakdown") return `${on}खराबी रिपोर्ट ${id}`;
  if (n.kind === "unknown_entity") return `जाँच के लिए भेजा गया अनुरोध ${id}`;
  return `${on}अनुरोध ${id}`;
}

/**
 * Reviewed English and Hindi wording. Other languages return null and are translated from the English text,
 * with the machine, engineer name and reason protected.
 */
export function noticeText(notices: ApprovalNotice[], language: Language): string | null {
  if (!notices.length) return "";
  if (language === "en") {
    return notices.map((n) => n.status === "approved"
      ? `Update: your ${englishSubject(n)} was approved by ${n.decidedBy}.${n.kind === "request_lockout" ? " Follow the plant lockout procedure before starting work." : ""}`
      : `Update: your ${englishSubject(n)} was rejected by ${n.decidedBy}. Reason: ${n.reason}. Do not proceed with it.`).join(" ");
  }
  if (language === "hi") {
    return notices.map((n) => n.status === "approved"
      ? `सूचना: आपका ${hindiSubject(n)} ${n.decidedBy} ने मंज़ूर कर दिया है।${n.kind === "request_lockout" ? " काम शुरू करने से पहले प्लांट की लॉकआउट प्रक्रिया का पालन करें।" : ""}`
      : `सूचना: आपका ${hindiSubject(n)} ${n.decidedBy} ने अस्वीकार कर दिया है। कारण: ${n.reason}। इस पर आगे काम न करें।`).join(" ");
  }
  return null;
}

/** Strings translation must keep verbatim. */
export function noticeLabels(notices: ApprovalNotice[]): string[] {
  return [...new Set(notices.flatMap((n) => [n.machineLabel, n.decidedBy, n.reason].filter(Boolean)))];
}
