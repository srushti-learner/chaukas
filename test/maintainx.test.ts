import { expect, test, vi } from "vitest";
import { connect, count, bumpDataVersion } from "../src/db.js";
import { defaultConfig } from "../src/config.js";
import { newAction } from "../src/actions.js";
import { CmmsError, MaintainXClient, MaintainXExecutor, syncMaintainX } from "../src/maintainx.js";
import { Tier } from "../src/risk.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { AliasIndex } from "../src/resolve.js";
import { createApp } from "../src/server.js";
import { mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MockSecondListener, result } from "../src/secondListen.js";
import { renderOperationalReply } from "../src/operationalReply.js";
import { silence } from "./helpers.js";

const ORG = 55;
const LOCATION = 77;
const asset = { id: 12, name: "Compressor 12", locationId: LOCATION };
const part = { id: 25, name: "Bearing 6205", inStockQuantity: 910, locations: [
  { locationId: LOCATION, availableQuantity: 10, committedQuantities: { reserved: 0, kitted: 0, staged: 0 } },
  { locationId: 88, availableQuantity: 900, committedQuantities: { reserved: 0, kitted: 0, staged: 0 } }] };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const page = (key: string, rows: unknown[]) => ({ [key]: rows, nextCursor: null, nextPageUrl: null });

function fixture(options: { reject?: number; timeout?: boolean; loseReceipt?: boolean; wrongReceipt?: boolean } = {}) {
  const conn = connect();
  let order: Record<string, unknown> | null = null;
  const posts: unknown[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret");
    expect(new Headers(init?.headers).get("x-organization-id")).toBe(String(ORG));
    if (url.pathname.endsWith("/organizations")) return response(page("organizations", [{ id: ORG, name: "Demo org" }]));
    if (url.pathname.endsWith("/locations")) return response(page("locations", [{ id: LOCATION, name: "Demo", organizationId: ORG }]));
    if (url.pathname.endsWith("/assets")) return response(page("assets", [asset]));
    if (url.pathname.endsWith("/parts")) return response(page("parts", [part]));
    if (url.pathname.endsWith("/assets/12")) return response({ asset });
    if (url.pathname.endsWith("/parts/25")) return response({ part });
    if (url.pathname.includes("/workorders/external/")) {
      return order && !options.loseReceipt ? response({ workOrder: order }) : response({}, 404);
    }
    if (url.pathname.endsWith("/workorders") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (options.reject) return response({ message: "test-secret" }, options.reject);
      order = { id: 123, assetId: 12, locationId: LOCATION, organizationId: options.wrongReceipt ? 999 : ORG,
        status: "OPEN", title: body.title, description: body.description, externalId: body.externalId };
      if (options.timeout) throw new Error("Transport containing test-secret");
      return response({ id: 123 });
    }
    if (url.pathname.endsWith("/workorders")) return response(page("workOrders", order ? [{ ...order, asset: { id: 12 } }] : []));
    throw new Error(`Unexpected test URL ${url.pathname}`);
  });
  const client = new MaintainXClient({ apiKey: "test-secret", organizationId: ORG, fetch: fetcher });
  const executor = new MaintainXExecutor(conn, client, ORG, LOCATION, true);
  const action = newAction("report_breakdown");
  action.machineId = "MX-A-12"; action.machineLabel = "Compressor 12"; action.issue = "Stopped";
  const ready = () => syncMaintainX(conn, client, ORG, LOCATION, true);
  const opts = { idemKey: "request-1", user: "test-worker", tier: Tier.WRITE };
  return { conn, client, executor, action, opts, ready, posts, fetcher };
}

test("onboarding imports scoped vendor IDs/names and stock reads never use another location or stale SQLite", async () => {
  const f = fixture();
  expect(await f.ready()).toEqual({ assets: 1, parts: 1 });
  expect(AliasIndex.fromDb(f.conn).resolve("machine", "कंप्रेसर 12").status).toBe("resolved");
  f.conn.prepare("UPDATE parts SET stock=999").run();
  expect(await f.executor.stock("MX-P-25")).toBe(10);
  expect(() => new MaintainXExecutor(f.conn, f.client, ORG, 88)).toThrow("database_scope_mismatch");
});

test("CMMS part record IDs resolve exactly, remain distinct from bearing models and cannot fuzzy-match another ID", async () => {
  const f = fixture(); await f.ready();
  const ix = AliasIndex.fromDb(f.conn);
  for (const query of ["25", "part id two five", "bearing id 25", "MX-P-25"]) {
    expect(ix.resolve("part", query)).toMatchObject({ status: "resolved", candidates: [{ id: "MX-P-25", label: "Bearing 6205" }] });
  }
  for (const query of ["26", "part id 26", "part id 6205", "MX-P-26"]) {
    expect(ix.resolve("part", query)).toMatchObject({ status: "unknown", candidates: [] });
  }
  expect(ix.resolve("part", "Bearing 6205").status).toBe("resolved");
  expect(ix.resolve("machine", "25").status).not.toBe("resolved");
  f.conn.prepare("INSERT INTO parts(id,name,stock) VALUES('other','25',0)").run();
  f.conn.prepare("INSERT INTO aliases(kind,record_id,alias,source,status) VALUES('part','other','25','test','approved')").run();
  ix.load(f.conn);
  expect(ix.resolve("part", "25").status).toBe("ambiguous");
  f.conn.close();
});

test("a scoped CMMS part ID lookup returns its record identity and fresh zero stock, not a missing-part claim", async () => {
  const f = fixture(); await f.ready();
  f.fetcher.mockResolvedValueOnce(response({ part: { ...part, locations: [
    { locationId: LOCATION, availableQuantity: 0, committedQuantities: { reserved: 0, kitted: 0, staged: 0 } }] } }));
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), f.conn, AliasIndex.fromDb(f.conn), null,
    undefined, undefined, f.executor);
  const out = await c.propose(new Session(), "check_stock", { part: "part id two five" });
  expect(out).toMatchObject({ status: "answer", result: { partId: "MX-P-25", cmmsPartId: "25", quantity: 0 },
    operation: { kind: "stock", recordId: "25", quantity: 0, includeRecordId: true } });
  expect(out.say).toContain("Bearing six two zero five");
  expect(out.say).toContain("zero pieces available");
  expect(out.say).toContain("CMMS part ID two five");
  expect(f.posts).toHaveLength(0);
  f.conn.close();
});

test("name-based stock omits unsolicited vendor ID; explicit-ID and exact-ID queries keep it", async () => {
  const f = fixture(); await f.ready();
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), f.conn, AliasIndex.fromDb(f.conn), null,
    undefined, undefined, f.executor);
  for (const [partName, explicit, include] of [
    ["Bearing 6205", false, false], ["Bearing 6205", true, true], ["25", false, true], ["bearing id 25", false, true], ["MX-P-25", false, true],
  ] as const) {
    const out = await c.propose(new Session(), "check_stock", { part: partName, include_record_id: explicit });
    expect(out.operation).toMatchObject({ kind: "stock", includeRecordId: include });
    expect(out.result).toMatchObject({ cmmsPartId: "25", quantity: 10, label: "Bearing 6205" });
    expect(renderOperationalReply(out.operation, "hi")?.includes("आईडी")).toBe(include);
  }
  expect(f.posts).toHaveLength(0); f.conn.close();
});

test("mapped breakdown creates one real-shaped vendor request, stores receipt and resolves retries by externalId", async () => {
  const f = fixture(); await f.ready();
  const out = await f.executor.execute(f.action, f.opts);
  expect(out).toMatchObject({ ok: true, created: true, kind: "work_order", id: 123, externalStatus: "OPEN" });
  expect(f.posts[0]).toMatchObject({ assetId: 12, locationId: LOCATION, type: "REACTIVE", description: "Stopped",
    externalId: out.externalId, externalData: { chaukasWorker: "test-worker" } });
  expect((await f.executor.execute(f.action, f.opts)).created).toBe(false);
  expect(f.posts).toHaveLength(1);
  expect(count(f.conn, "work_orders")).toBe(0);
  expect(await f.executor.openWorkOrders("MX-A-12")).toEqual([{ id: 123, issue: "Breakdown: Compressor 12 (OPEN)", status: "OPEN" }]);
});

test("scoped onboarding accepts actual location replies omitting organizationId but rejects a conflicting organisation", async () => {
  const f = fixture();
  f.fetcher.mockResolvedValueOnce(response(page("organizations", [{ id: ORG, name: "Demo org" }])))
    .mockResolvedValueOnce(response(page("locations", [{ id: LOCATION, name: "Demo" }])));
  expect(await f.ready()).toEqual({ assets: 1, parts: 1 });
  f.fetcher.mockResolvedValueOnce(response(page("organizations", [{ id: ORG, name: "Demo org" }])))
    .mockResolvedValueOnce(response(page("locations", [{ id: LOCATION, organizationId: 999 }])));
  await expect(f.ready()).rejects.toMatchObject({ code: "location_scope_mismatch" });
  expect(count(f.conn, "machines")).toBe(1);
});

test("lost POST response reconciles a created ticket without repeating the write", async () => {
  const f = fixture({ timeout: true }); await f.ready();
  expect(await f.executor.execute(f.action, f.opts)).toMatchObject({ ok: true, id: 123 });
  expect(f.posts).toHaveLength(1);
});

test("unresolved timeout remains durable and a restarted executor performs lookup only", async () => {
  const f = fixture({ timeout: true, loseReceipt: true }); await f.ready();
  expect(await f.executor.execute(f.action, f.opts)).toMatchObject({ ok: false, kind: "unknown" });
  const restarted = new MaintainXExecutor(f.conn, f.client, ORG, LOCATION, true);
  expect(await restarted.execute(f.action, f.opts)).toMatchObject({ ok: false, kind: "unknown" });
  expect(await restarted.execute(f.action, { ...f.opts, idemKey: "new-session" })).toMatchObject({ ok: false, kind: "unknown" });
  expect(f.posts).toHaveLength(1);
  expect(f.conn.prepare("SELECT state FROM cmms_submissions").get()).toMatchObject({ state: "unknown" });
});

test("HTTP failure is explicit, redacted, not retried and never falls back to a local ticket", async () => {
  const f = fixture({ reject: 403 }); await f.ready();
  const out = await f.executor.execute(f.action, f.opts);
  expect(out).toMatchObject({ ok: false, kind: "error" });
  expect(out.say).toContain("403"); expect(out.say).not.toContain("test-secret");
  expect((await f.executor.execute(f.action, f.opts)).ok).toBe(false);
  expect(f.posts).toHaveLength(1);
  expect(count(f.conn, "work_orders")).toBe(0);
});

test("receipt scope mismatch is not success and missing mappings make no remote writes", async () => {
  const f = fixture({ wrongReceipt: true }); await f.ready();
  expect(await f.executor.execute(f.action, f.opts)).toMatchObject({ ok: false, kind: "unknown" });
  f.action.machineId = "MCH-012";
  await expect(f.executor.execute(f.action, { ...f.opts, idemKey: "new" })).rejects.toMatchObject({ code: "mapping_missing" });
  expect(f.posts).toHaveLength(1);
});

test("part requests, supplied breakdown parts, critical actions and read-only mode fail closed", async () => {
  const f = fixture(); await f.ready();
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), f.conn, AliasIndex.fromDb(f.conn), null,
    undefined, undefined, f.executor);
  for (const [name, args] of [
    ["report_breakdown", { machine: "Compressor 12", issue: "Stopped", parts: [{ part: "Bearing 6205", quantity: 2 }] }],
    ["request_part", { part: "Bearing 6205", quantity: 2 }],
    ["request_lockout", { machine: "Compressor 12" }],
  ] as const) {
    const s = new Session();
    expect((await c.propose(s, name, args)).status).toBe("blocked");
    expect(s.pending).toBeNull();
  }
  const readonly = new MaintainXExecutor(f.conn, f.client, ORG, LOCATION);
  expect(await readonly.execute(f.action, f.opts)).toMatchObject({ kind: "unsupported", ok: false });
  expect(f.posts).toHaveLength(0);
});

test("voice cancellation/correction and early confirmation do not submit; concurrent confirmation submits once", async () => {
  const f = fixture(); await f.ready();
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx", secondListenEnabled: false }), f.conn,
    AliasIndex.fromDb(f.conn), null, undefined, undefined, f.executor);
  const s = new Session();
  const propose = () => c.propose(s, "report_breakdown", { machine: "Compressor 12", issue: "Stopped" });
  await propose();
  expect((await c.handleReply(s, "12")).status).toBe("ignored_early");
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "no")).status).toBe("cancelled");
  await propose(); c.onPlaybackDone(s);
  expect((await c.handleReply(s, "no compressor 2")).status).toBe("correction");
  expect(f.posts).toHaveLength(0);
  await propose(); c.onPlaybackDone(s);
  const first = c.handleReply(s, "12");
  expect((await c.handleReply(s, "12")).status).toBe("in_progress");
  expect((await c.propose(s, "report_breakdown", { machine: "Compressor 12", issue: "Other" })).status).toBe("in_progress");
  expect((await first).status).toBe("executed");
  expect(f.posts).toHaveLength(1);
});

test("missing-machine context survives wrong part tools, bounds recovery and fills only an explicitly spoken scoped number", async () => {
  const f = fixture(); await f.ready();
  const sl = new MockSecondListener({ fn: () => result({ machineId: "MX-A-12", confidence: 0.95 }) });
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), f.conn, AliasIndex.fromDb(f.conn), sl,
    undefined, undefined, f.executor);
  const s = new Session({ utterance: { pcm: silence(), task: null } });
  expect(await c.propose(s, "report_breakdown", { machine: "unknown", issue: "असामान्य आवाज" })).toMatchObject({ status: "clarify", field: "machine" });
  expect(sl.calls).toBe(0);
  expect(await c.propose(s, "request_part", { part: "कंप्रेसर", quantity: 12 })).toMatchObject({ reason: "entity_kind_mismatch" });
  expect(s.clarification).toMatchObject({ name: "report_breakdown", args: { issue: "असामान्य आवाज" } });
  expect(await c.propose(s, "request_part", { part: "Compressor", quantity: 12 })).toMatchObject({ status: "blocked", reason: "clarification_limit" });
  expect((await c.propose(s, "request_part", { part: "Compressor", quantity: 12 })).say).toBe("");
  expect(count(f.conn, "approvals")).toBe(0);
  s.addUtterance(silence());
  expect(await c.handleClarification(s, "12")).toMatchObject({ status: "readback", second_listen: "unverified" });
  expect(s.pending?.action).toMatchObject({ machineId: "MX-A-12", issue: "असामान्य आवाज", parts: [] });
  expect((await c.handleReply(s, "12")).status).toBe("ignored_early");
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "नहीं")).status).toBe("cancelled");
  expect(f.posts).toHaveLength(0);
});

test("numeric-only faults need details, contextual error codes remain valid, and a new intent clears clarification", async () => {
  const f = fixture(); await f.ready();
  const sl = new MockSecondListener({ fn: () => result({ machineId: "MX-A-12" }) });
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), f.conn, AliasIndex.fromDb(f.conn), sl,
    undefined, undefined, f.executor);
  const s = new Session({ utterance: { pcm: silence(), task: null } });
  expect(await c.propose(s, "report_breakdown", { machine: "Compressor 12", issue: "दो" })).toMatchObject({ field: "issue" });
  expect(sl.calls).toBe(0);
  expect((await c.handleClarification(s, "Error code 2 is displayed")).status).toBe("readback");
  expect(s.pending?.action.issue).toBe("Error code 2 is displayed");
  c.invalidate(s, "interrupted");
  expect((await c.handleReply(s, "हाँ")).status).toBe("nothing_pending");
  await c.propose(s, "report_breakdown", { machine: "not registered", issue: "Stopped" });
  expect((await c.propose(s, "check_stock", { part: "Bearing 6205" })).status).toBe("answer");
  expect(s.clarification).toBeNull();
  expect((await c.handleClarification(s, "12")).status).toBe("nothing_pending");
  expect(f.posts).toHaveLength(0);
});

test("asking what was heard repeats the exact pending readback, not a correction, and resets playback confirmation", async () => {
  const f = fixture(); await f.ready();
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx", secondListenEnabled: false }), f.conn,
    AliasIndex.fromDb(f.conn), null, undefined, undefined, f.executor);
  const s = new Session();
  await c.propose(s, "report_breakdown", { machine: "Compressor 12", issue: "असामान्य आवाज" });
  c.onPlaybackDone(s);
  const action = s.pending?.action;
  expect((await c.handleReply(s, "आप बताएंगे आपने क्या सुना?")).status).toBe("readback_again");
  expect(s.pending?.action).toBe(action);
  expect((await c.handleReply(s, "12")).status).toBe("ignored_early");
  expect(f.posts).toHaveLength(0);
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "12")).status).toBe("executed");
  expect((await c.handleReply(s, "12")).status).toBe("nothing_pending");
  expect(f.posts).toHaveLength(1);
});

test("natural and broken Hindi confirmations stay bound to asset 12, unchanged fingerprints and completed playback", async () => {
  const f = fixture(); await f.ready();
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx", secondListenEnabled: false }), f.conn,
    AliasIndex.fromDb(f.conn), null, undefined, undefined, f.executor);
  const s = new Session();
  const propose = () => c.propose(s, "report_breakdown", { machine: "Compressor 12", issue: "असामान्य आवाज" });
  const first = await propose(), fingerprint = s.pending!.fingerprint;
  expect(renderOperationalReply(first.operation, "hi")).toContain("कंप्रेसर twelve");
  expect(s.pending!.fingerprint).toBe(fingerprint);
  expect(c.card(s)?.lines[0].value).toBe("Compressor 12");
  expect((await c.handleReply(s, "बारह")).status).toBe("ignored_early");
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "दो")).status).toBe("correction");
  expect(f.posts).toHaveLength(0);
  await propose(); c.onPlaybackDone(s);
  expect((await c.handleReply(s, "एक दो")).status).toBe("executed");
  expect(f.posts).toHaveLength(1);
  expect(c.checkChallenge({ kind: "machine", expect: "MX-A-12", prompt: "machine number", step: 0 }, "बारह")).toBe("match");
});

test("onboarding version change requires a new readback before a confirmed remote write", async () => {
  const f = fixture(); await f.ready();
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx", secondListenEnabled: false }), f.conn,
    AliasIndex.fromDb(f.conn), null, undefined, undefined, f.executor);
  const s = new Session();
  await c.propose(s, "report_breakdown", { machine: "Compressor 12", issue: "Stopped" });
  c.onPlaybackDone(s); bumpDataVersion(f.conn);
  expect((await c.handleReply(s, "12")).status).toBe("readback_again");
  expect(f.posts).toHaveLength(0);
});

test("bounded pagination follows cursors without following supplied external URLs", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ assets: [asset], nextCursor: "next", nextPageUrl: "https://evil.invalid" }))
    .mockResolvedValueOnce(response(page("assets", [])));
  const client = new MaintainXClient({ apiKey: "test-secret", fetch: fetcher });
  expect(await client.list("/assets", "assets")).toEqual([asset]);
  expect(String(fetcher.mock.calls[1][0])).toContain("api.getmaintainx.com/v1/assets?");
  expect(String(fetcher.mock.calls[1][0])).toContain("cursor=next");
});

test("transport errors and invalid vendor replies cannot leak keys or imply zero stock", async () => {
  const client = new MaintainXClient({ apiKey: "test-secret", fetch: async () => { throw new Error("test-secret"); } });
  await expect(client.request("/assets")).rejects.toEqual(new CmmsError("transport_error"));
  const f = fixture(); await f.ready();
  f.fetcher.mockResolvedValueOnce(response({ part: { ...part, locations: [] } }));
  await expect(f.executor.stock("MX-P-25")).rejects.toMatchObject({ code: "part_location_missing" });
});

test("a receipt with altered issue is not treated as a completed verified action", async () => {
  const f = fixture(); await f.ready();
  const initial = await f.executor.execute(f.action, f.opts);
  f.fetcher.mockResolvedValueOnce(response({ workOrder: {
    id: 123, assetId: 12, locationId: LOCATION, organizationId: ORG, status: "OPEN",
    externalId: initial.externalId, description: "A different issue",
  } }));
  expect(await f.executor.reconcile(initial.externalId!)).toMatchObject({ ok: false, kind: "unknown" });
});

test("asset-only resync preserves separately imported parts and rejects a wrong-location batch atomically", async () => {
  const f = fixture(); await f.ready();
  await syncMaintainX(f.conn, f.client, ORG, LOCATION);
  expect(count(f.conn, "parts")).toBe(1);
  f.fetcher.mockResolvedValueOnce(response(page("organizations", [{ id: ORG, name: "Demo org" }])));
  f.fetcher.mockResolvedValueOnce(response(page("locations", [{ id: LOCATION, organizationId: ORG }])));
  f.fetcher.mockResolvedValueOnce(response(page("assets", [{ ...asset, locationId: 999 }])));
  await expect(syncMaintainX(f.conn, f.client, ORG, LOCATION)).rejects.toMatchObject({ code: "asset_scope_mismatch" });
  expect(count(f.conn, "machines")).toBe(1);
});

test("configured gateway does not seed synthetic entities or expose credentials in its browser config", async () => {
  const conn = connect();
  vi.stubEnv("MAINTAINX_API_KEY", "test-secret");
  const app = createApp({ conn, secondListener: null, cfg: defaultConfig({
    cmmsProvider: "maintainx", maintainxOrganizationId: ORG, maintainxLocationId: LOCATION,
    dbPath: "dedicated-test.db",
  }) });
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    const result = await fetch(`http://127.0.0.1:${address.port}/config`);
    const config = await result.json();
    expect(config).toMatchObject({ cmms: "maintainx", cmmsWritesEnabled: false });
    expect(JSON.stringify(config)).not.toContain("test-secret");
    expect(count(conn, "machines")).toBe(0);
    expect(count(conn, "parts")).toBe(0);
  } finally { await app.close(); conn.close(); vi.unstubAllEnvs(); }
});

test("an interrupted durable dispatch survives a real SQLite reopen and never repeats POST", async () => {
  mkdirSync(".cache", { recursive: true });
  const file = `.cache/cmms-restart-${randomUUID()}.db`;
  const f = fixture();
  let conn = connect(file);
  try {
    let executor = new MaintainXExecutor(conn, f.client, ORG, LOCATION, true);
    await syncMaintainX(conn, f.client, ORG, LOCATION);
    conn.prepare(`INSERT INTO cmms_submissions(request_id,payload,asset_id,state,worker,created_at,updated_at)
      VALUES('interrupted-request',?,12,'sending','test-worker',0,0)`)
      .run(JSON.stringify({ name: "report_breakdown", machine_id: "MX-A-12", issue: "stopped", parts: [] }));
    conn.close();
    conn = connect(file);
    executor = new MaintainXExecutor(conn, f.client, ORG, LOCATION, true);
    expect(await executor.reconcile("interrupted-request")).toMatchObject({ kind: "unknown", ok: false });
    expect(await executor.execute(f.action, { ...f.opts, idemKey: "new-session-after-restart" }))
      .toMatchObject({ kind: "unknown", externalId: "interrupted-request", ok: false });
    expect(f.posts).toHaveLength(0);
    expect(conn.prepare("SELECT state FROM cmms_submissions").get()).toMatchObject({ state: "unknown" });
  } finally {
    conn.close(); f.conn.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  }
});
