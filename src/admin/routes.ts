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
 * This file only routes and checks who is asking. The rules live beside it: approvals.ts, workOrders.ts,
 * roster.ts (people and sign-in), notices.ts (spoken outcomes), schema.ts (decision columns) and http.ts
 * (JSON helpers and AdminError). It owns its own HTTP methods, so POST is fine here even though the rest of
 * the server is GET-only.
 *
 * Sign-in (src/admin/roster.ts): with CHAUKAS_AUTH=roster every route except /health and /auth/* needs a
 * signed-in user, and everything here except /auth/* needs an engineer. With CHAUKAS_AUTH=local (development)
 * the single local operator acts as an engineer.
 */
import type http from "node:http";
import { Audit } from "../audit.js";
import type { Db } from "../db.js";
import { APPROVAL_FILTERS, decideApproval, listApprovals, parseDecision } from "./approvals.js";
import { AdminError, decisionText, json, parseId, readObject, statusFilter } from "./http.js";
import { type Roster, type RosterUser, sessionCookie, sessionToken } from "./roster.js";
import { ensureAdminSchema } from "./schema.js";
import { listWorkOrders, parseWorkOrderStatus, updateWorkOrder, WORK_ORDER_FILTERS } from "./workOrders.js";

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

interface Request {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  ctx: AdminContext;
  route: string;
  method: string;
}

interface EngineerRequest extends Request {
  actor: Actor;
  audit: Audit;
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

  void dispatch({ req, res, url, ctx, route, method }).catch((e) => {
    const known = e instanceof AdminError;
    if (!known) console.error("[chaukas] admin request failed:", e instanceof Error ? e.message : String(e));
    json(res, { error: known ? e.code : "internal_error", message: known ? e.message : "Request failed." }, known ? e.httpStatus : 500);
  });
  return true;
}

async function dispatch(r: Request): Promise<void> {
  if (r.route.startsWith("/auth/")) return authRoutes(r);

  const actor = requestActor(r.ctx, r.req);
  if (!actor) throw new AdminError("sign_in_required", "Sign in first.", 401);
  if (actor.role !== "engineer") throw new AdminError("forbidden", "Only an engineer can do this.", 403);
  ensureAdminSchema(r.ctx.conn);
  const e: EngineerRequest = { ...r, actor, audit: new Audit(r.ctx.conn) };

  if (await userRoutes(e) || await approvalRoutes(e) || await workOrderRoutes(e)) return;
  // Stream B, still to come (PLAN.md):
  //   GET  /audit?turn=...               one turn end to end
  //   GET  /aliases?status=pending       candidate aliases learned from corrections
  //   POST /aliases/:id                  { decision } then dbm.bumpDataVersion(conn)
  throw new AdminError("not_found", `No such route: ${r.method} ${r.route}`, 404);
}

/** Sign-in. Open to everyone who can reach the localhost page. */
async function authRoutes({ req, res, ctx, route, method }: Request): Promise<void> {
  const roster = ctx.roster;
  if (route === "/auth/me" && method === "GET") {
    const actor = requestActor(ctx, req);
    json(res, { mode: roster ? "roster" : "local", needsSetup: roster?.isEmpty() ?? false,
      user: actor ? { id: actor.id ?? null, name: actor.name, role: actor.role } : null });
    return;
  }
  if (!roster) throw new AdminError("not_found", "Sign-in is off (CHAUKAS_AUTH=local).", 404);
  if (method !== "POST") throw new AdminError("not_found", "No such route.", 404);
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
  throw new AdminError("not_found", "No such route.", 404);
}

async function userRoutes({ req, res, ctx, route, method, actor, audit }: EngineerRequest): Promise<boolean> {
  if (route !== "/users" && !route.startsWith("/users/")) return false;
  const roster = ctx.roster;
  if (!roster) throw new AdminError("not_found", "Sign-in is off (CHAUKAS_AUTH=local), so there is no roster.", 404);
  if (route === "/users" && method === "GET") { json(res, { users: roster.list() }); return true; }
  if (route === "/users" && method === "POST") {
    const body = await readObject(req);
    const user = roster.create(body.name, body.role, body.pin);
    audit.log(`user:${user.id}`, "user_created", { by: actor.name, name: user.name, role: user.role });
    json(res, user, 201);
    return true;
  }
  const m = route.match(/^\/users\/([^/]+)$/);
  if (m && method === "POST") {
    const body = await readObject(req);
    const user = roster.update(parseId(m[1]), { active: body.active, role: body.role, pin: body.pin });
    audit.log(`user:${user.id}`, "user_updated", { by: actor.name, name: user.name, role: user.role, active: user.active,
      pin_changed: body.pin !== undefined });
    json(res, user);
    return true;
  }
  return false;
}

async function approvalRoutes({ req, res, url, ctx, route, method, actor, audit }: EngineerRequest): Promise<boolean> {
  if (route === "/approvals" && method === "GET") {
    json(res, { approvals: listApprovals(ctx.conn, statusFilter(url.searchParams.get("status"), APPROVAL_FILTERS, "pending")) });
    return true;
  }
  const m = route.match(/^\/approvals\/([^/]+)$/);
  if (!m || method !== "POST") return false;
  const id = parseId(m[1]);
  const body = await readObject(req);
  const decision = parseDecision(body.decision);
  const reason = decisionText(body.reason, true);
  const result = decideApproval(ctx.conn, id, decision, reason, actor.name, !!ctx.roster);
  audit.log(`approval:${id}`, "approval_decided", { id, kind: result.kind, decision, reason, by: actor.name, requested_by: result.requested_by });
  json(res, result.approval);
  return true;
}

async function workOrderRoutes({ req, res, url, ctx, route, method, actor, audit }: EngineerRequest): Promise<boolean> {
  if (route === "/work-orders" && method === "GET") {
    const status = statusFilter(url.searchParams.get("status"), WORK_ORDER_FILTERS, "open");
    json(res, { work_orders: listWorkOrders(ctx.conn, status), managed_in: ctx.cmmsProvider === "maintainx" ? "maintainx" : "local" });
    return true;
  }
  const m = route.match(/^\/work-orders\/([^/]+)$/);
  if (!m || method !== "POST") return false;
  if (ctx.cmmsProvider === "maintainx") throw new AdminError("managed_remotely", "Tickets are managed in MaintainX for this plant.", 409);
  const id = parseId(m[1]);
  const body = await readObject(req);
  const status = parseWorkOrderStatus(body.status);
  const note = decisionText(body.note, false);
  const { from, workOrder } = updateWorkOrder(ctx.conn, id, status, note, actor.name);
  audit.log(`work_order:${id}`, "work_order_updated", { id, from, to: status, note, by: actor.name });
  json(res, workOrder);
  return true;
}
