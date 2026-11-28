import { afterEach, expect, test } from "vitest";
import { WebSocket } from "ws";
import { createApp, type App, type AppOptions } from "../src/server.js";
import { defaultConfig } from "../src/config.js";
import { DemoKnowledgeProvider, demoManifest, syntheticPdf } from "../scripts/ragFixtures.js";
import { connect, type Db } from "../src/db.js";
import type { Session } from "../src/pipeline.js";

const apps: App[] = [], databases: Db[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const db of databases.splice(0)) db.close();
});

async function serve(options: AppOptions = {}) {
  const conn = connect(":memory:");
  databases.push(conn);
  const app = createApp({ cfg: defaultConfig({ environment: "preproduction", ragEnabled: true }), secondListener: null,
    knowledgeProvider: new DemoKnowledgeProvider(), ...options, conn });
  apps.push(app);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  const base = `http://127.0.0.1:${address.port}`;
  const call = (path: string, body?: unknown, cookie = "") => fetch(base + path, body === undefined ? { headers: { cookie } } : {
    method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify(body),
  });
  const signIn = async (path: string, name: string, pin: string) => {
    const res = await call(path, { name, pin });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")!.split(";")[0];
  };
  return { app, conn, base, call, signIn };
}

async function withEngineerAndTechnician() {
  const s = await serve();
  const engineer = await s.signIn("/api/v1/auth/setup", "Asha", "4826");
  expect((await s.call("/api/v1/users", { name: "Ravi", role: "technician", pin: "1357" }, engineer)).status).toBe(201);
  const technician = await s.signIn("/api/v1/auth/login", "ravi", "1357");
  return { ...s, engineer, technician };
}

test("the first engineer is created once, and sign-in sets an HttpOnly session the server can revoke", async () => {
  const { call, signIn } = await serve();
  expect(await (await call("/api/v1/auth/me")).json()).toMatchObject({ mode: "roster", needsSetup: true, user: null });
  expect((await call("/api/v1/auth/setup", { name: "Asha", pin: "12" })).status).toBe(400);
  const setup = await call("/api/v1/auth/setup", { name: "Asha", pin: "4826" });
  expect(setup.headers.get("set-cookie")).toMatch(/^chaukas_session=[^;]+; HttpOnly; SameSite=Strict; Path=\//);
  expect((await call("/api/v1/auth/setup", { name: "Mallory", pin: "0000" })).status).toBe(409);
  const cookie = await signIn("/api/v1/auth/login", "ASHA", "4826");
  expect(await (await call("/api/v1/auth/me", undefined, cookie)).json()).toMatchObject({ user: { name: "Asha", role: "engineer" } });
  await call("/api/v1/auth/logout", {}, cookie);
  expect(await (await call("/api/v1/auth/me", undefined, cookie)).json()).toMatchObject({ user: null });
});

test("repeated wrong PINs lock the name out", async () => {
  const { call } = await serve();
  await call("/api/v1/auth/setup", { name: "Asha", pin: "4826" });
  for (let i = 0; i < 5; i++) expect((await call("/api/v1/auth/login", { name: "Asha", pin: "0000" })).status).toBe(401);
  expect((await call("/api/v1/auth/login", { name: "Asha", pin: "4826" })).status).toBe(429);
});

test("a technician can ask questions but cannot upload documents, decide approvals, handle tickets or manage users", async () => {
  const { call, technician, engineer, conn } = await withEngineerAndTechnician();
  expect((await call("/api/v1/knowledge/context", undefined, technician)).status).toBe(200);
  expect((await call("/stats", undefined, technician)).status).toBe(200);
  const upload = { manifest: demoManifest(), pdfBase64: syntheticPdf(["Synthetic."]).toString("base64") };
  expect((await call("/api/v1/knowledge/documents", upload, technician)).status).toBe(403);
  expect((await call("/api/v1/knowledge/assets", { asset: "A-1", model: "M", displayName: "A", line: "L" }, technician)).status).toBe(403);
  expect((await call("/api/v1/knowledge/documents/x/decision", { checksum: "c", decision: "revoked", reason: "r" }, technician)).status).toBe(403);
  for (const path of ["/api/v1/approvals", "/api/v1/work-orders", "/api/v1/users", "/audit/turn-1"]) {
    expect((await call(path, undefined, technician)).status).toBe(403);
    expect((await call(path)).status).toBe(401);
  }
  expect((await call("/api/v1/users", { name: "Eve", role: "engineer", pin: "9999" }, technician)).status).toBe(403);
  expect((await call("/api/v1/knowledge/assets", { asset: "A-1", model: "M", displayName: "A", line: "L" }, engineer)).status).toBe(201);
  expect(Number(conn.prepare("SELECT COUNT(*) c FROM users").get()?.c)).toBe(2);
});

test("an engineer decides a pending approval once, with a reason, and cannot sign off their own request", async () => {
  const { call, engineer, conn } = await withEngineerAndTechnician();
  const insert = conn.prepare("INSERT INTO approvals(kind,payload,created_at,requested_by) VALUES(?,?,?,?)");
  const fromTechnician = Number(insert.run("lockout", JSON.stringify({ machine_id: "MCH-014" }), 1, "Ravi").lastInsertRowid);
  const fromEngineer = Number(insert.run("lockout", "{}", 2, "Asha").lastInsertRowid);
  const pending = await (await call("/api/v1/approvals?status=pending", undefined, engineer)).json() as { approvals: { id: number; payload: unknown }[] };
  expect(pending.approvals.map(a => a.id)).toEqual([fromEngineer, fromTechnician]);
  expect(pending.approvals[1].payload).toEqual({ machine_id: "MCH-014" });
  expect((await call(`/api/v1/approvals/${fromTechnician}`, { decision: "approved" }, engineer)).status).toBe(400);
  const decided = await call(`/api/v1/approvals/${fromTechnician}`, { decision: "approved", reason: "Isolation checked" }, engineer);
  expect(decided.status).toBe(200);
  expect(await decided.json()).toMatchObject({ status: "approved", decided_by: "Asha", decision_reason: "Isolation checked" });
  expect((await call(`/api/v1/approvals/${fromTechnician}`, { decision: "rejected", reason: "Changed mind" }, engineer)).status).toBe(409);
  expect((await call(`/api/v1/approvals/${fromEngineer}`, { decision: "approved", reason: "Mine" }, engineer)).status).toBe(403);
  expect((await call("/api/v1/approvals/999", { decision: "approved", reason: "x" }, engineer)).status).toBe(404);
  expect(conn.prepare("SELECT kind FROM audit WHERE turn_id=?").all(`approval:${fromTechnician}`)).toEqual([{ kind: "approval_decided" }]);
});

test("an engineer closes a ticket, which leaves the open list the voice assistant reads", async () => {
  const { call, engineer, conn } = await withEngineerAndTechnician();
  const id = Number(conn.prepare("INSERT INTO work_orders(machine_id,issue,created_by) VALUES(?,?,?)").run("MCH-014", "Leak", "Ravi").lastInsertRowid);
  expect((await (await call("/api/v1/work-orders", undefined, engineer)).json() as { work_orders: unknown[] }).work_orders).toHaveLength(1);
  expect((await call(`/api/v1/work-orders/${id}`, { status: "done" }, engineer)).status).toBe(400);
  const closed = await call(`/api/v1/work-orders/${id}`, { status: "closed", note: "Seal replaced" }, engineer);
  expect(await closed.json()).toMatchObject({ status: "closed", updated_by: "Asha", note: "Seal replaced" });
  expect((await call(`/api/v1/work-orders/${id}`, { status: "closed" }, engineer)).status).toBe(409);
  expect(conn.prepare("SELECT id FROM work_orders WHERE machine_id='MCH-014' AND status='open'").all()).toEqual([]);
});

test("deactivating or demoting a user ends their sessions, and the last engineer is kept", async () => {
  const { call, engineer, technician, conn } = await withEngineerAndTechnician();
  const ravi = Number(conn.prepare("SELECT id FROM users WHERE name='Ravi'").get()?.id);
  const asha = Number(conn.prepare("SELECT id FROM users WHERE name='Asha'").get()?.id);
  expect((await call(`/api/v1/users/${asha}`, { role: "technician" }, engineer)).status).toBe(409);
  expect((await call(`/api/v1/users/${asha}`, { active: false }, engineer)).status).toBe(409);
  expect((await call(`/api/v1/users/${ravi}`, { active: false }, engineer)).status).toBe(200);
  expect((await call("/api/v1/knowledge/context", undefined, technician)).status).toBe(401);
  expect((await call("/api/v1/auth/login", { name: "Ravi", pin: "1357" })).status).toBe(401);
  expect(conn.prepare("SELECT pin_hash FROM users WHERE id=?").get(ravi)?.pin_hash).toMatch(/^scrypt\$/);
});

test("voice requires a signed-in user and carries that user's name and role into the session", async () => {
  let session: Session | undefined;
  const s = await serve({ bridgeFactory: (_cfg, _c, current, send) => {
    session = current;
    return { start: async () => { send("event", { type: "ready", model: "fake" }); }, sendAudio: () => {}, sendText: () => {}, close: () => {},
      setWeatherLocation: () => {} };
  } });
  const engineer = await s.signIn("/api/v1/auth/setup", "Asha", "4826");
  await s.call("/api/v1/users", { name: "Ravi", role: "technician", pin: "1357" }, engineer);
  const technician = await s.signIn("/api/v1/auth/login", "Ravi", "1357");
  const ws = (cookie?: string) => new WebSocket(s.base.replace("http:", "ws:") + "/ws?user=Asha", { origin: s.base, headers: cookie ? { cookie } : {} });
  const first = (socket: WebSocket) => new Promise<string>((resolve, reject) => { socket.once("message", d => resolve(String(d))); socket.once("error", reject); });
  expect(JSON.parse(await first(ws()))).toMatchObject({ type: "access_denied" });
  const socket = ws(technician);
  await first(socket);
  expect(session?.user).toBe("Ravi");
  expect(session?.identity).toMatchObject({ role: "reader", groups: ["technicians"] });
  await s.call("/api/v1/auth/logout", {}, technician);
  expect(() => session!.authorise!()).toThrow("sign-in has ended");
  socket.close();
});
