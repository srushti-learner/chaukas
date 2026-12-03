/**
 * Admin API, everything under /api/v1: the engineer's side of the loop.
 *
 * OWNERSHIP: this file and everything else under src/admin/ belongs to stream B (see PLAN.md). Stream A
 * mounted it once in src/server.ts and does not edit it again, so the two streams never touch the same file.
 *
 * Everything the engineer needs is already in the database, created by src/db.ts:
 *
 *   approvals(id, kind, payload, status, idem_key, created_at, requested_by)
 *       One row per safety-critical action a worker confirmed by voice. `status` starts at 'pending'.
 *       `payload` is JSON: the canonical action. Nothing reads these rows today, which is why the loop is
 *       open: a lockout is requested and no one ever sees it.
 *
 *   aliases(id, kind, record_id, alias, lang, source, speaker, status)
 *       How people actually say a machine or part name. `status` is 'approved' or 'pending';
 *       `source` is 'seed', 'drafted' or 'learned'. A correction from a worker lands here as
 *       pending/learned for an engineer to approve.
 *       IMPORTANT: after changing this table, call dbm.bumpDataVersion(conn). The resolver keeps the
 *       approved aliases in memory and reloads only when the data version changes.
 *
 *   audit(id, ts, turn_id, kind, payload)
 *       Several rows per turn: 'readback', 'reply', 'executed', 'vote_split', and so on. `payload` is JSON.
 *       This is what the audit view reads.
 *
 * Add routes in handleAdmin below. It owns its own HTTP methods, so POST is fine here even though the rest
 * of the server is GET-only.
 */
import type http from "node:http";
import type { Db } from "../db.js";

export const PREFIX = "/api/v1";

export interface AdminContext {
  conn: Db;
  cloud?: boolean;
}

/** Send a JSON response. */
export function json(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Read and parse a JSON request body. Rejects bodies over 1 MB. */
export async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as string);
    size += b.length;
    if (size > 1_000_000) throw new Error("body too large");
    chunks.push(b);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Returns true if this request was handled here. The server calls this first, before its own routes, so
 * anything under /api/v1 is stream B's and nothing else is.
 */
export function handleAdmin(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: AdminContext,
): boolean {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + "/")) return false;
  const route = url.pathname.slice(PREFIX.length) || "/";
  const method = req.method ?? "GET";
  if (ctx.cloud) {
    json(res, { code: "pilot_disabled", message: "Cloud pilot administrative mutations and global records are disabled." }, 403);
    return true;
  }

  if (route === "/health" && method === "GET") {
    json(res, {
      ok: true,
      pending_approvals: Number((ctx.conn.prepare("SELECT COUNT(*) c FROM approvals WHERE status='pending'").get() as { c: number }).c),
      pending_aliases: Number((ctx.conn.prepare("SELECT COUNT(*) c FROM aliases WHERE status='pending'").get() as { c: number }).c),
    });
    return true;
  }

  // Stream B: add routes here. Planned, in PLAN.md order:
  //   GET  /approvals?status=pending     list what is waiting for an engineer
  //   POST /approvals/:id                { decision: "approved" | "rejected", reason, by }
  //   GET  /audit?turn=...               one turn end to end
  //   GET  /aliases?status=pending       candidate aliases learned from corrections
  //   POST /aliases/:id                  { decision } then dbm.bumpDataVersion(conn)

  json(res, { error: "no such route", route, method }, 404);
  return true;
}
