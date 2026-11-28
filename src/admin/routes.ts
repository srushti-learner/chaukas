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
 *
 * Sign-in (src/admin/roster.ts): with CHAUKAS_AUTH=roster every route except /health and /auth/* needs a
 * signed-in user, and everything here except /auth/* needs an engineer. With CHAUKAS_AUTH=local (development)
 * the single local operator acts as an engineer.
 */
import type http from "node:http";
import { Audit } from "../audit.js";
import type { Db } from "../db.js";
import { Roster, RosterError, type RosterUser, sessionCookie, sessionToken } from "./roster.js";

export const PREFIX = "/api/v1";

export interface AdminContext {
  conn: Db;
  /** Present in roster mode. Absent means the one implicit local operator, with engineer rights. */
  roster?: Roster;
  /** "maintainx" means tickets live in MaintainX, so they are not edited here. */
  cmmsProvider?: string;
}

/** Who is making this request. In local mode, the local operator; in roster mode, the signed-in user if any. */
export type Actor = { name: string; role: "technician" | "engineer"; id?: number };
export const LOCAL_OPERATOR: Actor = { name: "Local operator", role: "engineer" };

export function requestActor(ctx: AdminContext, req: http.IncomingMessage): Actor | undefined {
  if (!ctx.roster) return LOCAL_OPERATOR;
  const user = ctx.roster.userFor(sessionToken(req));
  return user ? actorOf(user) : undefined;
}

const actorOf = (user: RosterUser): Actor => ({ name: user.name, role: user.role, id: user.id });

/** Send a JSON response. */
export function json(res: http.ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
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

async function readObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = await readJson(req); } catch { throw new RosterError("invalid_request", "Expected a JSON object."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RosterError("invalid_request", "Expected a JSON object.");
  return body as Record<string, unknown>;
}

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

const parseId = (value: string) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new RosterError("not_found", "No such record.", 404);
  return id;
};

function reason(value: unknown, required: boolean): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || (required && !value.trim()) || value.length > 2000) {
    throw new RosterError("invalid_request", required ? "Supply a reason (up to 2000 characters)." : "A note is up to 2000 characters.");
  }
  return value.trim();
}

function approvalRow(row: Record<string, unknown>) {
  let payload: unknown = row.payload;
  try { payload = JSON.parse(String(row.payload)); } catch { /* keep raw text */ }
  return { id: Number(row.id), kind: row.kind, payload, status: row.status, created_at: row.created_at, requested_by: row.requested_by,
    decided_by: row.decided_by ?? null, decided_at: row.decided_at ?? null, decision_reason: row.decision_reason ?? null,
    notified_at: row.notified_at ?? null };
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

  if (route === "/health" && method === "GET") {
    json(res, {
      ok: true,
      pending_approvals: Number((ctx.conn.prepare("SELECT COUNT(*) c FROM approvals WHERE status='pending'").get() as { c: number }).c),
      pending_aliases: Number((ctx.conn.prepare("SELECT COUNT(*) c FROM aliases WHERE status='pending'").get() as { c: number }).c),
    });
    return true;
  }

  void route_(req, res, url, ctx, route, method).catch((e) => {
    const known = e instanceof RosterError;
    if (!known) console.error("[chaukas] admin request failed:", e instanceof Error ? e.message : String(e));
    json(res, { error: known ? e.code : "internal_error", message: known ? e.message : "Request failed." }, known ? e.httpStatus : 500);
  });
  return true;
}

async function route_(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: AdminContext, route: string, method: string): Promise<void> {
  // --- Sign-in. Open to everyone who can reach the localhost page.
  if (route.startsWith("/auth/")) {
    const roster = ctx.roster;
    if (route === "/auth/me" && method === "GET") {
      const actor = requestActor(ctx, req);
      json(res, { mode: roster ? "roster" : "local", needsSetup: roster?.isEmpty() ?? false,
        user: actor ? { id: actor.id ?? null, name: actor.name, role: actor.role } : null });
      return;
    }
    if (!roster) throw new RosterError("not_found", "Sign-in is off (CHAUKAS_AUTH=local).", 404);
    if (method !== "POST") throw new RosterError("not_found", "No such route.", 404);
    if (route === "/auth/setup" || route === "/auth/login") {
      const body = await readObject(req);
      if (route === "/auth/setup") roster.setup(body.name, body.pin);
      const { token, user } = roster.login(body.name, body.pin);
      json(res, { user: { id: user.id, name: user.name, role: user.role } }, 200, { "set-cookie": sessionCookie(token) });
      return;
    }
    if (route === "/auth/logout") {
      roster.logout(sessionToken(req));
      json(res, { ok: true }, 200, { "set-cookie": sessionCookie(null) });
      return;
    }
    throw new RosterError("not_found", "No such route.", 404);
  }

  // --- Everything else here is the engineer's.
  const actor = requestActor(ctx, req);
  if (!actor) throw new RosterError("sign_in_required", "Sign in first.", 401);
  if (actor.role !== "engineer") throw new RosterError("forbidden", "Only an engineer can do this.", 403);
  ensureAdminSchema(ctx.conn);
  const audit = new Audit(ctx.conn);

  if (route === "/users" || route.startsWith("/users/")) {
    const roster = ctx.roster;
    if (!roster) throw new RosterError("not_found", "Sign-in is off (CHAUKAS_AUTH=local), so there is no roster.", 404);
    if (route === "/users" && method === "GET") { json(res, { users: roster.list() }); return; }
    if (route === "/users" && method === "POST") {
      const body = await readObject(req);
      const user = roster.create(body.name, body.role, body.pin);
      audit.log(`user:${user.id}`, "user_created", { by: actor.name, name: user.name, role: user.role });
      json(res, user, 201);
      return;
    }
    const m = route.match(/^\/users\/([^/]+)$/);
    if (m && method === "POST") {
      const body = await readObject(req);
      const user = roster.update(parseId(m[1]), { active: body.active, role: body.role, pin: body.pin });
      audit.log(`user:${user.id}`, "user_updated", { by: actor.name, name: user.name, role: user.role, active: user.active,
        pin_changed: body.pin !== undefined });
      json(res, user);
      return;
    }
  }

  if (route === "/approvals" && method === "GET") {
    const status = url.searchParams.get("status") ?? "pending";
    if (!["pending", "approved", "rejected", "all"].includes(status)) throw new RosterError("invalid_request", "status is pending, approved, rejected or all.");
    const rows = status === "all"
      ? ctx.conn.prepare("SELECT * FROM approvals ORDER BY id DESC LIMIT 200").all()
      : ctx.conn.prepare("SELECT * FROM approvals WHERE status=? ORDER BY id DESC LIMIT 200").all(status);
    json(res, { approvals: rows.map(approvalRow) });
    return;
  }
  const approval = route.match(/^\/approvals\/([^/]+)$/);
  if (approval && method === "POST") {
    const id = parseId(approval[1]);
    const body = await readObject(req);
    if (body.decision !== "approved" && body.decision !== "rejected") throw new RosterError("invalid_request", "decision is approved or rejected.");
    const why = reason(body.reason, true);
    const row = ctx.conn.prepare("SELECT * FROM approvals WHERE id=?").get(id);
    if (!row) throw new RosterError("not_found", "No such approval.", 404);
    if (row.status !== "pending") throw new RosterError("already_decided", `This approval is already ${String(row.status)}.`, 409);
    // Four eyes: the person who asked for a safety-critical action cannot also sign it off.
    if (ctx.roster && String(row.requested_by ?? "").toLowerCase() === actor.name.toLowerCase()) {
      throw new RosterError("self_approval", "Another engineer must decide an approval you requested.", 403);
    }
    const changed = ctx.conn.prepare("UPDATE approvals SET status=?,decided_by=?,decided_at=?,decision_reason=? WHERE id=? AND status='pending'")
      .run(body.decision, actor.name, Date.now() / 1000, why, id);
    if (!changed.changes) throw new RosterError("already_decided", "This approval was decided by someone else just now.", 409);
    audit.log(`approval:${id}`, "approval_decided", { id, kind: row.kind, decision: body.decision, reason: why, by: actor.name,
      requested_by: row.requested_by });
    json(res, approvalRow(ctx.conn.prepare("SELECT * FROM approvals WHERE id=?").get(id)!));
    return;
  }

  if (route === "/work-orders" && method === "GET") {
    const status = url.searchParams.get("status") ?? "open";
    if (!["open", "closed", "all"].includes(status)) throw new RosterError("invalid_request", "status is open, closed or all.");
    const rows = status === "all"
      ? ctx.conn.prepare("SELECT * FROM work_orders ORDER BY id DESC LIMIT 200").all()
      : ctx.conn.prepare("SELECT * FROM work_orders WHERE status=? ORDER BY id DESC LIMIT 200").all(status);
    json(res, { work_orders: rows, managed_in: ctx.cmmsProvider === "maintainx" ? "maintainx" : "local" });
    return;
  }
  const order = route.match(/^\/work-orders\/([^/]+)$/);
  if (order && method === "POST") {
    if (ctx.cmmsProvider === "maintainx") throw new RosterError("managed_remotely", "Tickets are managed in MaintainX for this plant.", 409);
    const id = parseId(order[1]);
    const body = await readObject(req);
    if (body.status !== "open" && body.status !== "closed") throw new RosterError("invalid_request", "status is open or closed.");
    const note = reason(body.note, false);
    const row = ctx.conn.prepare("SELECT * FROM work_orders WHERE id=?").get(id);
    if (!row) throw new RosterError("not_found", "No such work order.", 404);
    if (row.status === body.status) throw new RosterError("unchanged", `This work order is already ${body.status}.`, 409);
    ctx.conn.prepare("UPDATE work_orders SET status=?,updated_by=?,updated_at=?,note=? WHERE id=?").run(body.status, actor.name, Date.now() / 1000, note, id);
    audit.log(`work_order:${id}`, "work_order_updated", { id, from: row.status, to: body.status, note, by: actor.name });
    json(res, ctx.conn.prepare("SELECT * FROM work_orders WHERE id=?").get(id));
    return;
  }

  // Stream B, still to come (PLAN.md):
  //   GET  /audit?turn=...               one turn end to end
  //   GET  /aliases?status=pending       candidate aliases learned from corrections
  //   POST /aliases/:id                  { decision } then dbm.bumpDataVersion(conn)
  throw new RosterError("not_found", `No such route: ${method} ${route}`, 404);
}
