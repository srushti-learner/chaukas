import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Compute } from "google-auth-library";
import { connect, type Db } from "../src/db.js";
import { asStorage, readDataVersion } from "../src/storage.js";
import { defaultConfig, validateDeploymentConfig } from "../src/config.js";
import { bindMaintainX, MaintainXClient, MaintainXExecutor } from "../src/maintainx.js";
import { cloudMaintainXKey, crc32c, createCloudMaintainX, scopedMaintainXExecutor } from "../src/cloudMaintainx.js";
import { importMaintainXSelection, parseMaintainXImport } from "../src/maintainxImport.js";
import { newAction } from "../src/actions.js";
import { Tier } from "../src/risk.js";
import type { PlantIdentity } from "../src/knowledge.js";

const cfg = () => defaultConfig({ deploymentMode: "cloud-run", environment: "production", useVertex: true,
  vertexProject: "project", cloudSqlInstance: "project:us-central1:pilot", postgresDatabase: "pilot", postgresUser: "runtime",
  canonicalOrigin: "https://pilot.example", iapService: "pilot", ragEnabled: true, ragLocalModelDirectory: "/models",
  ragArtifactManifestSha256: "a".repeat(64), originalBucket: "private", originalPrefix: "approved/",
  cmmsProvider: "maintainx", maintainxReadOnly: true, maintainxOrganizationId: 55, maintainxLocationId: 77,
  maintainxSecretVersion: "projects/project/secrets/synthetic/versions/1", maintainxSecretProjectNumber: "123456",
  plantTenant: "pilot", plantSite: "pilot" });
const selection = () => JSON.stringify({ version: 1, organizationId: 55, locationId: 77, tenant: "pilot", site: "pilot",
  assets: [{ id: 12, name: "Synthetic compressor" }], parts: [{ id: 25, name: "Synthetic bearing" }] });
const response = (value: unknown) => new Response(JSON.stringify(value));
const page = (key: string, value: unknown[]) => ({ [key]: value, nextCursor: null });
const databases: Db[] = [];
beforeEach(() => {
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "GOOGLE_API_KEY", "MAINTAINX_API_KEY", "PGHOST",
    "PGPASSWORD", "PGSSLMODE", "PGSERVICE", "PGPASSFILE"]) vi.stubEnv(name, "");
});
afterEach(() => { databases.splice(0).forEach(db => db.close()); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function fixture(imported = true) {
  const raw = connect(); databases.push(raw);
  bindMaintainX(raw, 55, 77);
  raw.exec("DELETE FROM cmms_scope");
  const db = asStorage(raw);
  const asset = { id: 12, name: "Synthetic compressor", organizationId: 55, locationId: 77 };
  const part = { id: 25, name: "Synthetic bearing", organizationId: 55, inStockQuantity: 3,
    locations: [{ locationId: 77, availableQuantity: 3, committedQuantities: { reserved: 0, kitted: 0, staged: 0 } }] };
  const ticket = { id: 123, organizationId: 55, locationId: 77, assetId: 12, asset: { id: 12 },
    status: "OPEN", priority: "HIGH", title: "Synthetic ticket", updatedAt: "2026-12-01T00:00:00Z", parts: [] as { id: number; locationId: number }[] };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("x-organization-id")).toBe("55");
    const path = new URL(String(url)).pathname.replace("/v1", "");
    if (path === "/organizations") return response(page("organizations", [{ id: 55 }]));
    if (path === "/locations") return response(page("locations", [{ id: 77 }]));
    if (path === "/assets/12") return response({ asset });
    if (path === "/parts/25") return response({ part });
    if (path === "/workorders") return response(page("workOrders", [ticket]));
    if (path === "/workorders/123") return response({ workOrder: ticket });
    if (path === "/workorders/123/comments") return response(page("comments", [{ id: 1, content: "Synthetic note" }]));
    if (path === "/maintenanceplans") return response(page("maintenancePlans", [
      { id: 99, organizationId: 55, name: "Synthetic plan", assets: [{ assetId: 12 }] },
    ]));
    throw new Error("Unapproved test route");
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new MaintainXClient({ apiKey: "synthetic-only-key", organizationId: 55, readOnly: true });
  if (imported) await importMaintainXSelection(db, client, cfg(), selection());
  const state: { identity: PlantIdentity } = { identity: {
    subject: "synthetic", user: "synthetic", tenant: "pilot", site: "pilot", role: "reader", groups: [],
    assets: ["MX-A-12"], parts: ["MX-P-25"],
  } };
  const executor = scopedMaintainXExecutor(cfg(), db, "synthetic-only-key", async () => state.identity);
  fetcher.mockClear();
  return { raw, db, asset, part, ticket, fetcher, client, executor, state };
}

test("cloud MaintainX requires explicit read-only configuration and a pinned same-project secret, never a raw key", () => {
  expect(() => validateDeploymentConfig(cfg())).not.toThrow();
  for (const changes of [{ maintainxReadOnly: false }, { maintainxWritesEnabled: true },
    { maintainxSecretVersion: "projects/project/secrets/key/versions/latest" },
    { maintainxSecretVersion: "projects/foreign/secrets/key/versions/1" },
    { maintainxOrganizationId: 0 }, { maintainxLocationId: 1.5 }, { plantTenant: "" }, { maintainxSecretProjectNumber: "" }]) {
    expect(() => validateDeploymentConfig({ ...cfg(), ...changes })).toThrow();
  }
  vi.stubEnv("MAINTAINX_API_KEY", "not-an-authorized-cloud-secret");
  expect(() => validateDeploymentConfig(cfg())).toThrow("Credential");
  expect(() => validateDeploymentConfig(defaultConfig({ cmmsProvider: "maintainx" }))).not.toThrow();
});

test("a cloud writer needs BOTH the synthetic policy and write flag while keeping the read interface read-only", () => {
  const policy = { version: 1, syntheticOnly: true, tenant: "pilot", site: "pilot", rootPolicySha256: "a".repeat(64),
    plantVersion: 1, organizationId: 55, locationId: 77, operations: ["create_work_order", "add_ticket_note"], assets: [12],
    parts: [], tickets: [], schedules: [], technicians: [], createdTickets: true };
  const configured = { ...cfg(), plantDemoEnabled: true, maintainxWritesEnabled: true, plantCmmsWritePolicy: JSON.stringify(policy) };
  expect(() => validateDeploymentConfig(configured)).not.toThrow();
  for (const changes of [{ maintainxReadOnly: false }, { maintainxWritesEnabled: false }, { plantDemoEnabled: false },
    { plantCmmsWritePolicy: "" }, { plantCmmsWritePolicy: JSON.stringify({ ...policy, syntheticOnly: false }) },
    { plantCmmsWritePolicy: JSON.stringify({ ...policy, organizationId: 999 }) }]) {
    expect(() => validateDeploymentConfig({ ...configured, ...changes })).toThrow();
  }
});

test("attached ADC secret reads pin the resource, disable request retries and verify CRC32C before exposing the key", async () => {
  expect(crc32c(Buffer.from("123456789"))).toBe(0xe3069283);
  const bytes = Buffer.from("synthetic-only-secret");
  const envelope = { name: "projects/123456/secrets/synthetic/versions/1", payload: { data: bytes.toString("base64"), dataCrc32c: String(crc32c(bytes)) } };
  const request = vi.spyOn(Compute.prototype, "request").mockResolvedValue({ data: envelope } as never);
  expect(await cloudMaintainXKey(cfg())).toBe("synthetic-only-secret");
  expect(request).toHaveBeenCalledWith(expect.objectContaining({
    url: `https://secretmanager.googleapis.com/v1/${cfg().maintainxSecretVersion}:access`,
    method: "GET", retry: false, maxRedirects: 0, timeout: 5000,
  }));
  for (const data of [{ ...envelope, name: "projects/999999/secrets/synthetic/versions/1" },
    { ...envelope, name: "projects/123456/secrets/synthetic/versions/2" },
    { ...envelope, payload: { ...envelope.payload, dataCrc32c: "0" } },
    { ...envelope, payload: { ...envelope.payload, data: "not base64" } }]) {
    request.mockResolvedValueOnce({ data } as never);
    await expect(cloudMaintainXKey(cfg())).rejects.toMatchObject({ code: "invalid_secret" });
  }
  request.mockRejectedValueOnce(new Error("synthetic-only-secret private upstream response"));
  await expect(cloudMaintainXKey(cfg())).rejects.toThrow("MaintainX secret_access_failed.");
});

test("scoped cloud reads use fresh vendor values and keep exact record identity without falling back to stored stock", async () => {
  const f = await fixture();
  f.raw.exec("UPDATE parts SET stock=999");
  expect(await f.executor.stock("MX-P-25")).toBe(3);
  f.part.locations[0].availableQuantity = 0;
  expect(await f.executor.stock("MX-P-25")).toBe(0);
  expect(await f.executor.machineRecordId!("MX-A-12")).toBe("12");
  expect(await f.executor.cmmsRead!({ operation: "asset_details", machineId: "MX-A-12" })).toMatchObject({ subject: f.asset.name });
  expect(await f.executor.cmmsRead!({ operation: "ticket_details", ticketId: 123 })).toMatchObject({
    subject: "Ticket 123", recordSource: { machineId: "MX-A-12", records: [{ id: "123" }] },
  });
  expect(await f.executor.cmmsRead!({ operation: "pm_schedules", machineId: "MX-A-12" })).toMatchObject({ speech: { count: 1 } });
  f.fetcher.mockResolvedValueOnce(new Response("private vendor error", { status: 503 }));
  await expect(f.executor.stock("MX-P-25")).rejects.toMatchObject({ code: "request_rejected", httpStatus: 503 });
});

test("selected import, scoped stock and storage reads subtract all commitments from location on-hand, not global stock", async () => {
  const f = await fixture(false);
  f.part.inStockQuantity = 100;
  f.part.locations[0].availableQuantity = 24;
  f.part.locations[0].committedQuantities = { reserved: 1, kitted: 2, staged: 3 };
  Object.assign(f.part.locations[0].committedQuantities, { assigned: 999 });
  f.part.locations.push({ locationId: 88, availableQuantity: 76, committedQuantities: { reserved: 0, kitted: 0, staged: 0 } });
  Object.assign(f.part, { availableQuantity: 999 });
  Object.assign(f.part.locations[0], { reservedQuantity: 999 });
  await importMaintainXSelection(f.db, f.client, cfg(), selection());
  expect(f.raw.prepare("SELECT stock FROM parts WHERE id='MX-P-25'").get()?.stock).toBe(18);
  expect(await f.executor.stock("MX-P-25")).toBe(18);
  expect(await f.executor.cmmsRead!({ operation: "part_storage", partId: "MX-P-25" }))
    .toMatchObject({ speech: { available: 18 }, fields: expect.arrayContaining([{ label: "availableQuantity", value: "18" }]) });
  expect(f.part.locations[1].availableQuantity).toBe(76);
  expect(f.fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

test("cloud bootstrap requires an already-imported SQL binding and a fresh vendor scope, never auto-binds or falls back", async () => {
  const f = await fixture(false), bytes = Buffer.from("synthetic-only-secret");
  vi.spyOn(Compute.prototype, "request").mockResolvedValue({ data: {
    name: "projects/123456/secrets/synthetic/versions/1", payload: { data: bytes.toString("base64"), dataCrc32c: String(crc32c(bytes)) },
  } } as never);
  await expect(createCloudMaintainX(cfg(), f.db)).rejects.toMatchObject({ code: "database_scope_mismatch" });
  expect(f.fetcher).not.toHaveBeenCalled();
  await importMaintainXSelection(f.db, f.client, cfg(), selection());
  f.fetcher.mockResolvedValueOnce(response(page("organizations", [{ id: 99 }])));
  await expect(createCloudMaintainX(cfg(), f.db)).rejects.toMatchObject({ code: "organization_scope_mismatch" });
  const connector = await createCloudMaintainX(cfg(), f.db);
  expect(await connector.executor(async () => f.state.identity).stock("MX-P-25")).toBe(3);
});

test("unmapped assets/parts, wrong plant, unknown ticket assets and unscoped roster cannot leak records", async () => {
  const f = await fixture();
  await expect(f.executor.stock("MX-P-999")).rejects.toMatchObject({ code: "record_scope_mismatch" });
  await expect(f.executor.machineRecordId!("MX-A-999")).rejects.toThrow();
  await expect(f.executor.cmmsRead!({ operation: "technicians" })).rejects.toMatchObject({ code: "organization_roster_not_authorized" });
  expect(f.fetcher).not.toHaveBeenCalled();
  f.state.identity.site = "foreign";
  await expect(f.executor.stock("MX-P-25")).rejects.toMatchObject({ code: "plant_scope_mismatch" });
  f.state.identity.site = "pilot";
  f.ticket.assetId = 999;
  await expect(f.executor.cmmsRead!({ operation: "ticket_details", ticketId: 123 })).rejects.toMatchObject({ code: "record_scope_mismatch" });
  expect(f.fetcher).toHaveBeenCalledTimes(1);
});

test.each(["organization", "location", "part", "revocation", "mapping"])("fresh %s mismatch refuses the read", async condition => {
  const f = await fixture();
  if (condition === "organization") f.ticket.organizationId = 99;
  if (condition === "location") f.ticket.locationId = 88;
  if (condition === "part") f.ticket.parts.push({ id: 999, locationId: 77 });
  if (condition === "mapping") f.raw.exec("UPDATE cmms_entities SET external_id=999 WHERE kind='machine'");
  if (condition === "revocation") {
    const original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (...args) => { const response = await original(...args); f.state.identity.assets = []; return response; });
  }
  await expect(f.executor.cmmsRead!({ operation: "ticket_details", ticketId: 123 })).rejects.toThrow();
  expect(f.fetcher.mock.calls.some(([url]) => String(url).includes("/comments"))).toBe(false);
});

test("executor and transport independently reject forged mutations, including a forged READ tier", async () => {
  const f = await fixture(), action = newAction("report_breakdown");
  action.machineId = "MX-A-12"; action.machineLabel = f.asset.name; action.issue = "Synthetic only";
  for (const tier of [Tier.READ, Tier.WRITE, Tier.CRITICAL]) {
    expect(f.executor.unsupported!(action, tier)).toContain("read-only");
    await expect(f.executor.execute(action, { tier, idemKey: "forged", user: "synthetic" })).rejects.toMatchObject({ code: "read_only" });
  }
  const direct = new MaintainXExecutor(f.db, f.client, 55, 77, true); await direct.ready();
  await expect(direct.execute(action, { tier: Tier.READ, idemKey: "forged", user: "synthetic" })).rejects.toMatchObject({ code: "read_only" });
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) await expect(f.client.request("/workorders", method, {})).rejects.toMatchObject({ code: "read_only" });
  await expect(f.client.request("/workorders", "GET", {})).rejects.toThrow();
  await expect(f.client.request("/workorders/123/status")).rejects.toMatchObject({ code: "read_path_not_allowed" });
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(f.raw.prepare("SELECT COUNT(*) n FROM cmms_submissions").get()?.n).toBe(0);
});

test("read-only transport bounds pagination and response bytes without following vendor URLs", async () => {
  const f = await fixture();
  let pageNumber = 0;
  f.fetcher.mockImplementation(async () => response({ workOrders: [], nextCursor: String(++pageNumber), nextPageUrl: "https://foreign.example" }));
  await expect(f.client.list("/workorders", "workOrders")).rejects.toMatchObject({ code: "pagination_limit" });
  expect(f.fetcher).toHaveBeenCalledTimes(5);
  f.fetcher.mockResolvedValueOnce(new Response(new Uint8Array(1_000_001)));
  await expect(f.client.request("/assets/12")).rejects.toMatchObject({ code: "response_too_large" });
  f.fetcher.mockResolvedValueOnce(response(page("workOrders", Array.from({ length: 201 }, () => ({})))));
  await expect(f.client.list("/workorders", "workOrders")).rejects.toMatchObject({ code: "pagination_limit" });
  const expired = new MaintainXClient({ apiKey: "synthetic-only-key", organizationId: 55, readOnly: true, signal: AbortSignal.abort() });
  await expect(expired.request("/assets/12")).rejects.toMatchObject({ code: "request_deadline" });
});

test("selected import is atomic and idempotent, creates only exact local identities and preserves policy/session tables", async () => {
  const f = await fixture(false), before = await readDataVersion(f.db);
  expect(await importMaintainXSelection(f.db, f.client, cfg(), selection())).toEqual({ assets: 1, parts: 1, changed: true });
  const imported = await readDataVersion(f.db);
  expect(imported).not.toBe(before);
  expect(await importMaintainXSelection(f.db, f.client, cfg(), selection())).toEqual({ assets: 1, parts: 1, changed: false });
  expect(await readDataVersion(f.db)).toBe(imported);
  expect(f.raw.prepare("SELECT local_id,external_id FROM cmms_entities ORDER BY kind").all()).toMatchObject([
    { local_id: "MX-A-12", external_id: 12 }, { local_id: "MX-P-25", external_id: 25 },
  ]);
  expect(f.raw.prepare("SELECT name FROM sqlite_master WHERE name IN ('cloud_policy','cloud_sessions')").all()).toEqual([]);
});

test.each(["vendor", "name", "conflict", "scope"])("selected import fails without partial registry writes on %s mismatch", async condition => {
  const f = await fixture(false), version = await readDataVersion(f.db);
  if (condition === "vendor") f.fetcher.mockRejectedValueOnce(new Error("private vendor payload"));
  if (condition === "name") f.part.name = "Renamed";
  if (condition === "scope") f.asset.locationId = 88;
  if (condition === "conflict") f.raw.exec("INSERT INTO machines VALUES('MX-A-12','Unreviewed',NULL,NULL)");
  await expect(importMaintainXSelection(f.db, f.client, cfg(), selection())).rejects.toThrow();
  expect(f.raw.prepare("SELECT COUNT(*) n FROM cmms_entities").get()?.n).toBe(0);
  expect(f.raw.prepare("SELECT COUNT(*) n FROM cmms_scope").get()?.n).toBe(0);
  expect(await readDataVersion(f.db)).toBe(version);
});

test("import rejects scope widening, duplicate IDs and extra properties before vendor access", () => {
  for (const value of [{ ...JSON.parse(selection()), tenant: "foreign" },
    { ...JSON.parse(selection()), parts: [{ id: 25, name: "a" }, { id: 25, name: "b" }] },
    { ...JSON.parse(selection()), write: true }]) expect(() => parseMaintainXImport(JSON.stringify(value), cfg())).toThrow();
});

test("a later selected SQL mapping conflict rolls back earlier inserts while preserving the original binding", async () => {
  const f = await fixture(false), before = await readDataVersion(f.db);
  f.raw.exec("INSERT INTO cmms_scope VALUES(1,55,77); INSERT INTO parts(id,name,stock) VALUES('MX-P-25','Unreviewed',9);"
    + "INSERT INTO cmms_entities VALUES('part','MX-P-25',25,'Unreviewed')");
  await expect(importMaintainXSelection(f.db, f.client, cfg(), selection())).rejects.toMatchObject({ code: "import_mapping_conflict" });
  expect(f.raw.prepare("SELECT id FROM machines").all()).toEqual([]);
  expect(f.raw.prepare("SELECT name,stock FROM parts").all()).toMatchObject([{ name: "Unreviewed", stock: 9 }]);
  expect(f.raw.prepare("SELECT kind,local_id FROM cmms_entities").all()).toMatchObject([{ kind: "part", local_id: "MX-P-25" }]);
  expect(await readDataVersion(f.db)).toBe(before);
});
