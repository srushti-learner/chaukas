import { type Action, canonical } from "./actions.js";
import { type Db } from "./db.js";
import { asStorage, bumpStorageVersion, claimResources, releaseResources, type Storage } from "./storage.js";
import type { ExecResult, OperationalExecutor } from "./executor.js";
import { Tier } from "./risk.js";
import { sha256Hex } from "./readback.js";
import { CmmsOperations, type CmmsQuery, type TicketEdit } from "./cmmsOperations.js";

type RecordValue = Record<string, unknown>;
export class CmmsError extends Error {
  constructor(readonly code: string, readonly httpStatus?: number) {
    super(`MaintainX ${code}${httpStatus ? ` (HTTP ${httpStatus})` : ""}.`);
  }
}
function object(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CmmsError("invalid_response");
  return value as RecordValue;
}
function id(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new CmmsError("invalid_id");
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new CmmsError("invalid_text");
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new CmmsError("invalid_response");
  return value;
}

export interface MaintainXOptions {
  apiKey: string;
  organizationId?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  readOnly?: boolean;
  bounded?: boolean;
  signal?: AbortSignal;
  beforeRead?: (path: string) => Promise<void>;
  beforeWrite?: (path: string, method: string) => Promise<void>;
  afterRead?: (path: string, value: RecordValue) => Promise<void>;
}

export class MaintainXClient {
  private readonly fetcher: typeof fetch;
  readonly readOnly: boolean;
  constructor(private readonly options: MaintainXOptions) {
    if (!options.apiKey.trim()) throw new CmmsError("key_missing");
    if (options.organizationId !== undefined) id(options.organizationId);
    this.fetcher = options.fetch ?? fetch;
    this.readOnly = options.readOnly === true;
  }
  get organizationId(): number | undefined { return this.options.organizationId; }

  async request(path: string, method = "GET", body?: unknown): Promise<RecordValue> {
    if (this.readOnly && (method !== "GET" || body !== undefined)) throw new CmmsError("read_only");
    if (this.readOnly && !/^\/(?:organizations|locations|assets\/[1-9]\d*|parts\/[1-9]\d*|workorders(?:\/[1-9]\d*(?:\/comments)?)?|maintenanceplans)(?:\?[^#]*)?$/.test(path)) {
      throw new CmmsError("read_path_not_allowed");
    }
    if (this.options.signal?.aborted) throw new CmmsError("request_deadline");
    if (method === "GET") await this.options.beforeRead?.(path);
    else await this.options.beforeWrite?.(path, method);
    const headers: Record<string, string> = { Authorization: `Bearer ${this.options.apiKey}` };
    if (this.options.organizationId !== undefined) headers["x-organization-id"] = String(this.options.organizationId);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetcher(`https://api.getmaintainx.com/v1${path}`, {
        method, headers, redirect: "error", signal: this.options.signal
          ? AbortSignal.any([this.options.signal, AbortSignal.timeout(this.options.timeoutMs ?? 10000)])
          : AbortSignal.timeout(this.options.timeoutMs ?? 10000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      // Do not propagate transport exceptions that could contain request headers or credentials.
      throw new CmmsError("transport_error");
    }
    if (!response.ok) throw new CmmsError("request_rejected", response.status);
    let value: RecordValue;
    try {
      if (this.readOnly || this.options.bounded) {
        const reader = response.body?.getReader();
        if (!reader) throw new CmmsError("invalid_response");
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            length += chunk.value.byteLength;
            if (length > 1_000_000) throw new CmmsError("response_too_large");
            chunks.push(chunk.value);
          }
        } finally { await reader.cancel(); reader.releaseLock(); }
        value = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } else value = object(await response.json());
    } catch (error) { throw error instanceof CmmsError ? error : new CmmsError("invalid_response"); }
    if (method === "GET") await this.options.afterRead?.(path, value);
    return value;
  }

  async list(path: string, key: string, params: Record<string, string> = {}): Promise<RecordValue[]> {
    const rows: RecordValue[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < (this.readOnly || this.options.bounded ? 5 : 100); page++) {
      const query = new URLSearchParams({ ...params, limit: "200", ...(cursor ? { cursor } : {}) });
      const result = await this.request(`${path}?${query}`);
      const batch = array(result[key]);
      if ((this.readOnly || this.options.bounded) && batch.length > 200) throw new CmmsError("pagination_limit");
      rows.push(...batch.map(object));
      if (result.nextCursor === null) return rows;
      cursor = text(result.nextCursor);
      if (seen.has(cursor)) throw new CmmsError("pagination_cycle");
      seen.add(cursor);
    }
    throw new CmmsError("pagination_limit");
  }

  async workOrder(externalId: string): Promise<RecordValue | null> {
    try {
      return object((await this.request(`/workorders/external/${encodeURIComponent(externalId)}`)).workOrder);
    } catch (error) {
      if (error instanceof CmmsError && error.httpStatus === 404) return null;
      throw error;
    }
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cmms_scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 organization_id INTEGER NOT NULL, location_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cmms_entities(kind TEXT NOT NULL, local_id TEXT NOT NULL,
 external_id INTEGER NOT NULL, name TEXT NOT NULL, PRIMARY KEY(kind,local_id), UNIQUE(kind,external_id));
CREATE TABLE IF NOT EXISTS cmms_submissions(request_id TEXT PRIMARY KEY, payload TEXT NOT NULL,
 asset_id INTEGER NOT NULL, state TEXT NOT NULL, work_order_id INTEGER, status TEXT, error TEXT,
 worker TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS cmms_resource_claims(resource TEXT PRIMARY KEY, owner TEXT NOT NULL);
`;

export function bindMaintainX(conn: Db, organizationId: number, locationId: number): void;
export function bindMaintainX(conn: Storage, organizationId: number, locationId: number): Promise<void>;
export function bindMaintainX(conn: Db | Storage, organizationId: number, locationId: number): void | Promise<void>;
export function bindMaintainX(conn: Db | Storage, organizationId: number, locationId: number): void | Promise<void> {
  id(organizationId); id(locationId);
  if ("dialect" in conn) return bindStorage(conn, organizationId, locationId);
  conn.exec("PRAGMA synchronous=FULL");
  conn.exec(SCHEMA);
  const scope = conn.prepare("SELECT organization_id,location_id FROM cmms_scope WHERE singleton=1").get();
  if (scope) {
    if (scope.organization_id !== organizationId || scope.location_id !== locationId) throw new CmmsError("database_scope_mismatch");
    return;
  }
  if (["machines", "parts", "work_orders", "part_requests", "approvals"].some((table) =>
    Number((conn.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n))) {
    throw new CmmsError("requires_empty_dedicated_database");
  }
  conn.prepare("INSERT INTO cmms_scope VALUES(1,?,?)").run(organizationId, locationId);
}

async function bindStorage(conn: Storage, organizationId: number, locationId: number): Promise<void> {
  await conn.transaction(async tx => {
    // A row lock serializes first-use binding even before the scope singleton exists.
    await tx.get({
      sqlite: "SELECT value FROM meta WHERE key='data_version'",
      postgres: "SELECT value FROM meta WHERE key='data_version' FOR UPDATE",
    });
    const scope = await tx.get<{ organization_id: number; location_id: number }>({
      sqlite: "SELECT organization_id,location_id FROM cmms_scope WHERE singleton=1",
      postgres: "SELECT organization_id,location_id FROM cmms_scope WHERE singleton=1",
    });
    if (scope) {
      if (scope.organization_id !== organizationId || scope.location_id !== locationId) throw new CmmsError("database_scope_mismatch");
      return;
    }
    const occupied = await tx.get<{ n: number }>({
      sqlite: "SELECT (SELECT COUNT(*) FROM machines)+(SELECT COUNT(*) FROM parts)+(SELECT COUNT(*) FROM work_orders)+(SELECT COUNT(*) FROM part_requests)+(SELECT COUNT(*) FROM approvals) n",
      postgres: "SELECT ((SELECT COUNT(*) FROM machines)+(SELECT COUNT(*) FROM parts)+(SELECT COUNT(*) FROM work_orders)+(SELECT COUNT(*) FROM part_requests)+(SELECT COUNT(*) FROM approvals))::integer n",
    });
    if (occupied?.n) throw new CmmsError("requires_empty_dedicated_database");
    await tx.run({
      sqlite: "INSERT INTO cmms_scope VALUES(1,?,?)", postgres: "INSERT INTO cmms_scope VALUES(1,$1,$2)",
    }, [organizationId, locationId]);
  });
}

export function maintainXLocationStock(location: RecordValue) {
  const quantity = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 2147483647) throw new CmmsError("invalid_stock");
    return value;
  };
  // The location API calls on-hand stock "availableQuantity"; it is not free stock.
  const onHand = quantity(location.availableQuantity), committed = object(location.committedQuantities);
  const reserved = quantity(committed.reserved), kitted = quantity(committed.kitted), staged = quantity(committed.staged);
  if (reserved + kitted + staged > onHand) throw new CmmsError("overcommitted_stock");
  return { onHand, available: onHand - reserved - kitted - staged, reserved, kitted, staged };
}
function stockAt(part: RecordValue, locationId: number): number {
  const locations = array(part.locations).map(object).filter((x) => x.locationId === locationId);
  if (locations.length !== 1) throw new CmmsError("part_location_missing");
  return maintainXLocationStock(locations[0]).available;
}

export async function syncMaintainX(conn: Db | Storage, client: MaintainXClient, organizationId: number, locationId: number,
  includeParts = false): Promise<{ assets: number; parts: number }> {
  if (client.organizationId !== organizationId) throw new CmmsError("client_scope_mismatch");
  await bindMaintainX(conn, organizationId, locationId);
  await verifyMaintainXScope(client, organizationId, locationId);
  const assets = await client.list("/assets", "assets", { locationId: String(locationId) });
  for (const asset of assets) {
    id(asset.id); text(asset.name);
    if (asset.locationId !== locationId) throw new CmmsError("asset_scope_mismatch");
  }
  const parts = includeParts
    ? (await client.list("/parts", "parts")).filter((part) =>
      array(part.locations).some((location) => object(location).locationId === locationId))
    : [];
  for (const part of parts) { id(part.id); text(part.name); stockAt(part, locationId); }
  await asStorage(conn).transaction(async tx => {
    const entities = [...assets.map((x) => ({ kind: "machine", row: x })), ...parts.map((x) => ({ kind: "part", row: x }))];
    const active = new Set(entities.map(({ kind, row }) => `${kind}:${id(row.id)}`));
    for (const old of await tx.all<{ kind: string; local_id: string; external_id: number }>({
      sqlite: "SELECT kind,local_id,external_id FROM cmms_entities",
      postgres: "SELECT kind,local_id,external_id FROM cmms_entities",
    })) {
      if (old.kind === "part" && !includeParts) continue;
      if (active.has(`${old.kind}:${old.external_id}`)) continue;
      await tx.run({ sqlite: "DELETE FROM aliases WHERE kind=? AND record_id=?", postgres: "DELETE FROM aliases WHERE kind=$1 AND record_id=$2" }, [old.kind, old.local_id]);
      await tx.run(old.kind === "machine"
        ? { sqlite: "DELETE FROM machines WHERE id=?", postgres: "DELETE FROM machines WHERE id=$1" }
        : { sqlite: "DELETE FROM parts WHERE id=?", postgres: "DELETE FROM parts WHERE id=$1" }, [old.local_id]);
      await tx.run({ sqlite: "DELETE FROM cmms_entities WHERE kind=? AND local_id=?", postgres: "DELETE FROM cmms_entities WHERE kind=$1 AND local_id=$2" }, [old.kind, old.local_id]);
    }
    for (const { kind, row } of entities) {
      const localId = `MX-${kind === "machine" ? "A" : "P"}-${id(row.id)}`;
      const name = text(row.name);
      if (kind === "machine") {
        await tx.run({
          sqlite: "INSERT INTO machines(id,name,line) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,line=excluded.line",
          postgres: "INSERT INTO machines(id,name,line) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET name=excluded.name,line=excluded.line",
        }, [localId, name, String(locationId)]);
      } else {
        await tx.run({
          sqlite: "INSERT INTO parts(id,name,stock) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,stock=excluded.stock",
          postgres: "INSERT INTO parts(id,name,stock) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET name=excluded.name,stock=excluded.stock",
        }, [localId, name, stockAt(row, locationId)]);
      }
      await tx.run({
        sqlite: "INSERT INTO cmms_entities VALUES(?,?,?,?) ON CONFLICT(kind,local_id) DO UPDATE SET name=excluded.name",
        postgres: "INSERT INTO cmms_entities VALUES($1,$2,$3,$4) ON CONFLICT(kind,local_id) DO UPDATE SET name=excluded.name",
      }, [kind, localId, id(row.id), name]);
      await tx.run({
        sqlite: "DELETE FROM aliases WHERE kind=? AND record_id=? AND source='maintainx'",
        postgres: "DELETE FROM aliases WHERE kind=$1 AND record_id=$2 AND source='maintainx'",
      }, [kind, localId]);
      await tx.run({
        sqlite: "INSERT INTO aliases(kind,record_id,alias,source,status) VALUES(?,?,?,'maintainx','approved')",
        postgres: "INSERT INTO aliases(kind,record_id,alias,source,status) VALUES($1,$2,$3,'maintainx','approved')",
      }, [kind, localId, name]);
    }
    await bumpStorageVersion(tx);
  });
  return { assets: assets.length, parts: parts.length };
}

export async function verifyMaintainXScope(client: MaintainXClient, organizationId: number, locationId: number): Promise<void> {
  if (client.organizationId !== organizationId) throw new CmmsError("client_scope_mismatch");
  const organizations = await client.list("/organizations", "organizations");
  if (!organizations.some(x => x.id === organizationId)) throw new CmmsError("organization_scope_mismatch");
  const locations = await client.list("/locations", "locations");
  // Actual location-list replies can omit organizationId despite the published schema.
  if (!locations.some(x => x.id === locationId && (x.organizationId === undefined || x.organizationId === organizationId))) {
    throw new CmmsError("location_scope_mismatch");
  }
}

export async function requireMaintainXScope(conn: Storage, organizationId: number, locationId: number): Promise<void> {
  const scope = await conn.get<{ organization_id: number; location_id: number }>({
    sqlite: "SELECT organization_id,location_id FROM cmms_scope WHERE singleton=1",
    postgres: "SELECT organization_id,location_id FROM cmms_scope WHERE singleton=1",
  });
  if (scope?.organization_id !== organizationId || scope.location_id !== locationId) throw new CmmsError("database_scope_mismatch");
}

interface Submission {
  request_id: string; payload: string; asset_id: number; state: string;
  work_order_id: number | null; status: string | null; error: string | null;
}

export class MaintainXExecutor implements OperationalExecutor {
  private operations: CmmsOperations;
  private conn: Storage;
  private initialization: Promise<void>;
  constructor(conn: Db | Storage, readonly client: MaintainXClient, readonly organizationId: number,
    readonly locationId: number, private writesEnabled = false, private options: { prebound?: boolean; syntheticOnly?: boolean } = {}) {
    if (client.organizationId !== organizationId) throw new CmmsError("client_scope_mismatch");
    this.conn = asStorage(conn);
    this.initialization = client.readOnly || options.prebound ? requireMaintainXScope(this.conn, organizationId, locationId)
      : Promise.resolve(bindMaintainX(conn, organizationId, locationId));
    this.operations = new CmmsOperations(conn, client, organizationId, locationId, options.syntheticOnly ?? true);
  }
  ready(): Promise<void> { return this.initialization; }

  unsupported(action: Action, tier: Tier): string | null {
    if (this.client.readOnly) return tier === Tier.READ && ["check_stock", "list_work_orders"].includes(action.name)
      ? null : "MaintainX is read-only. Nothing was changed.";
    if (tier === Tier.READ) return null;
    if (tier === Tier.CRITICAL) return "MaintainX engineer approval is not integrated. This critical request is blocked.";
    if (!["report_breakdown", "create_work_order", "add_ticket_note", "set_ticket_status", "set_ticket_priority", "assign_technician", "update_pm_schedule", "reserve_parts", "consume_parts"].includes(action.name) || action.parts.length) {
      return "MaintainX part-request submission is not integrated. No request has been submitted; report the breakdown without parts or use the authorised CMMS workflow.";
    }

    return this.writesEnabled ? null : "MaintainX submissions are disabled. Enable writes only after validating read-only access and the operator-approved scope.";
  }

  async cmmsRead(query: CmmsQuery) { await this.ready(); return this.operations.read(query); }
  async prepareNote(ticketId: number, note: string) { await this.ready(); return this.operations.prepareNote(ticketId, note); }
  async prepareEdit(operation: TicketEdit["operation"], ticketId: number, value: string) { await this.ready(); return this.operations.prepareEdit(operation, ticketId, value); }
  async prepareEffect(request: import("./cmmsOperations.js").EffectRequest) { await this.ready(); return this.operations.prepareEffect(request); }
  async reconcileOperation(marker: string) { await this.ready(); return this.operations.reconcileOperation(marker); }

  private async mapping(kind: string, localId: string): Promise<{ external_id: number; name: string }> {
    await this.ready();
    const row = await this.conn.get({
      sqlite: "SELECT external_id,name FROM cmms_entities WHERE kind=? AND local_id=?",
      postgres: "SELECT external_id,name FROM cmms_entities WHERE kind=$1 AND local_id=$2",
    }, [kind, localId]);
    if (!row) throw new CmmsError("mapping_missing");
    return { external_id: id(row.external_id), name: text(row.name) };
  }

  private async asset(machineId: string): Promise<number> {
    const mapped = await this.mapping("machine", machineId);
    const asset = object((await this.client.request(`/assets/${mapped.external_id}`)).asset);
    if (id(asset.id) !== mapped.external_id || asset.locationId !== this.locationId) throw new CmmsError("asset_scope_mismatch");
    if (text(asset.name) !== mapped.name) throw new CmmsError("asset_changed_sync_and_reconfirm");
    return mapped.external_id;
  }

  async stock(partId: string): Promise<number> {
    const mapped = await this.mapping("part", partId);
    const part = object((await this.client.request(`/parts/${mapped.external_id}`)).part);
    if (id(part.id) !== mapped.external_id || text(part.name) !== mapped.name) throw new CmmsError("part_changed_sync");
    return stockAt(part, this.locationId);
  }

  async partRecordId(partId: string): Promise<string> {
    return String((await this.mapping("part", partId)).external_id);
  }

  async machineRecordId(machineId: string): Promise<string> {
    return String((await this.mapping("machine", machineId)).external_id);
  }

  async openWorkOrders(machineId: string): Promise<{ id: number; issue: string | null; status: string }[]> {
    const assetId = await this.asset(machineId);
    const orders = await this.client.list("/workorders", "workOrders", { assets: String(assetId), expand: "asset" });
    return orders.filter((x) => {
      this.validateOrder({ ...x, assetId: object(x.asset).id }, assetId);
      return ["OPEN", "IN_PROGRESS", "ON_HOLD"].includes(text(x.status));
    }).map((x) => ({ id: id(x.id), issue: `${text(x.title)} (${text(x.status)})`, status: text(x.status) }));
  }

  openDuplicatePartRequest(): never {
    throw new CmmsError("part_requests_unsupported");
  }

  private validateOrder(order: RecordValue, assetId: number, externalId?: string): void {
    id(order.id); text(order.status);
    if (order.organizationId !== this.organizationId || order.assetId !== assetId || order.locationId !== this.locationId
      || (externalId !== undefined && order.externalId !== externalId)) throw new CmmsError("receipt_scope_mismatch");
    if (!["OPEN", "IN_PROGRESS", "ON_HOLD", "DONE", "CANCELED", "SKIPPED"].includes(String(order.status))) {
      throw new CmmsError("unknown_work_order_status");
    }
  }

  private async save(requestId: string, state: string, error: string | null = null, order?: RecordValue): Promise<void> {
    await this.conn.transaction(async tx => {
      await tx.run({
        sqlite: "UPDATE cmms_submissions SET state=?,error=?,work_order_id=?,status=?,updated_at=? WHERE request_id=?",
        postgres: "UPDATE cmms_submissions SET state=$1,error=$2,work_order_id=$3,status=$4,updated_at=$5 WHERE request_id=$6",
      }, [state, error, order ? id(order.id) : null, order ? text(order.status) : null, Date.now() / 1000, requestId]);
      if (state === "created" || state === "failed") await releaseResources(tx, requestId);
    });
  }

  async reconcile(requestId: string, expectedId?: number, onStage?: (name: string) => void): Promise<ExecResult> {
    onStage?.("reconcile");
    await this.ready();
    const row = await this.conn.get<Submission>({
      sqlite: "SELECT * FROM cmms_submissions WHERE request_id=?", postgres: "SELECT * FROM cmms_submissions WHERE request_id=$1",
    }, [requestId]);
    if (!row) throw new CmmsError("submission_missing");
    try {
      const order = await this.client.workOrder(requestId);
      if (order) {
        this.validateOrder(order, row.asset_id, requestId);
        if (expectedId !== undefined && order.id !== expectedId) throw new CmmsError("receipt_id_mismatch");
        const expectedIssue = text(object(JSON.parse(row.payload)).issue);
        if (text(order.description).trim().toLowerCase() !== expectedIssue) throw new CmmsError("receipt_issue_mismatch");
        await this.save(requestId, "created", null, order);
        return { ok: true, created: false, kind: "work_order", id: id(order.id), externalId: requestId,
          externalStatus: text(order.status),
          say: `MaintainX work order ${id(order.id)} exists. Status: ${text(order.status)}. This is not engineer approval.` };
      }
      await this.save(requestId, "unknown", "not_found_after_submission");
    } catch (error) {
      if (!(error instanceof CmmsError)) throw error;
      await this.save(requestId, "unknown", error.code);
    }
    return { ok: false, created: false, kind: "unknown", id: null, externalId: requestId,
      say: "MaintainX submission outcome is unknown. Do not submit it again. Check the CMMS and reconcile this request." };
  }

  async execute(action: Action, opts: { idemKey: string; user: string; tier: Tier; onStage?: (name: string) => void }): Promise<ExecResult> {
    await this.ready();
    if (this.client.readOnly) throw new CmmsError("read_only");
    const blocked = this.unsupported(action, opts.tier);
    if (blocked) return { ok: false, created: false, kind: "unsupported", id: null, say: blocked };
    if (["update_pm_schedule", "reserve_parts", "consume_parts"].includes(action.name)) {
      if (!action.effect || opts.tier !== Tier.WRITE) throw new CmmsError("invalid_effect_action");
      return this.operations.executeEffect(action, opts.idemKey, opts.onStage);
    }
    if (action.name === "add_ticket_note") {
      if (opts.tier !== Tier.WRITE) throw new CmmsError("invalid_note_action");
      return this.operations.executeNote(action, opts.idemKey, opts.onStage);
    }
    if (["set_ticket_status", "set_ticket_priority", "assign_technician"].includes(action.name)) {
      if (!action.edit || opts.tier !== Tier.WRITE) throw new CmmsError("invalid_edit_action");
      return this.operations.executeEdit(action, opts.idemKey, opts.onStage);
    }
    text(action.issue); text(opts.idemKey); text(opts.user);
    const requestId = `chaukas-${sha256Hex(`${this.organizationId}:${this.locationId}:${opts.idemKey}`)}`;
    const payload = JSON.stringify(canonical(action));
    const existing = await this.conn.get<Submission>({
      sqlite: "SELECT * FROM cmms_submissions WHERE request_id=?", postgres: "SELECT * FROM cmms_submissions WHERE request_id=$1",
    }, [requestId]);
    if (existing) {
      if (existing.payload !== payload) throw new CmmsError("idempotency_conflict");
      if (existing.state === "failed") return { ok: false, created: false, kind: "error", id: null,
        say: "MaintainX rejected this request. Resolve the recorded error before creating a new submission." };
      return this.reconcile(requestId, undefined, opts.onStage);
    }
    if ((await this.mapping("machine", action.machineId!)).name !== action.machineLabel) throw new CmmsError("asset_changed_sync_and_reconfirm");
    const assetId = await this.asset(action.machineId!);
    if ((await this.mapping("machine", action.machineId!)).name !== action.machineLabel) throw new CmmsError("asset_changed_sync_and_reconfirm");
    const unresolved = await this.conn.get({
      sqlite: "SELECT request_id FROM cmms_submissions WHERE asset_id=? AND state IN ('sending','unknown') LIMIT 1",
      postgres: "SELECT request_id FROM cmms_submissions WHERE asset_id=$1 AND state IN ('sending','unknown') LIMIT 1",
    }, [assetId]);
    if (unresolved) return { ok: false, created: false, kind: "unknown", id: null, externalId: String(unresolved.request_id),
      say: "An earlier MaintainX submission for this asset has an unresolved outcome. Reconcile it before submitting another report." };
    // Recheck after the asynchronous asset lookup: another session may have claimed this request.
    let claimed: boolean;
    try {
      claimed = await this.conn.transaction(async tx => {
        const inserted = await tx.run({
          sqlite: "INSERT INTO cmms_submissions(request_id,payload,asset_id,state,worker,created_at,updated_at) VALUES(?,?,?,'sending',?,?,?) ON CONFLICT(request_id) DO NOTHING",
          postgres: "INSERT INTO cmms_submissions(request_id,payload,asset_id,state,worker,created_at,updated_at) VALUES($1,$2,$3,'sending',$4,$5,$6) ON CONFLICT(request_id) DO NOTHING",
        }, [requestId, payload, assetId, opts.user, Date.now() / 1000, Date.now() / 1000]);
        if (!inserted.changes) return false;
        if (!await claimResources(tx, requestId, [`${this.organizationId}:${this.locationId}:asset:${assetId}`])) throw new CmmsError("earlier_asset_operation_unresolved");
        return true;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "40001") return { ok: false, created: false, kind: "unknown", id: null,
        say: "A concurrent CMMS operation changed this resource. No dispatch was made; reconcile before continuing." };
      throw error;
    }
    if (!claimed) return this.reconcile(requestId, undefined, opts.onStage);
    let response: RecordValue;
    let dispatched = false;
    try {
      if (await this.asset(action.machineId!) !== assetId
        || (await this.mapping("machine", action.machineId!)).name !== action.machineLabel) throw new CmmsError("asset_changed_sync_and_reconfirm");
      opts.onStage?.("submit");
      dispatched = true;
      const title = action.name === "create_work_order"
        ? `${this.options.syntheticOnly === false ? "" : "[SYNTHETIC DEMO] "}Maintenance request` : "Breakdown";
      response = await this.client.request("/workorders", "POST", {
        title: `${title}: ${action.machineLabel}`, description: action.issue,
        assetId, locationId: this.locationId, type: "REACTIVE", externalId: requestId,
        externalData: { chaukasRequestId: requestId, chaukasWorker: opts.user },
      });
      id(response.id);
    } catch (error) {
      if (!(error instanceof CmmsError)) throw error;
      if (!dispatched) {
        await this.save(requestId, "failed", error.code);
        throw error;
      }
      const rejected = error.httpStatus !== undefined && [400, 401, 403, 404, 422, 429].includes(error.httpStatus);
      await this.save(requestId, rejected ? "failed" : "unknown", error.code);
      if (!rejected) return this.reconcile(requestId, undefined, opts.onStage);
      return { ok: false, created: false, kind: "error", id: null, externalId: requestId,
        say: `${error.message} No successful submission was confirmed.` };
    }
    const result = await this.reconcile(requestId, id(response.id), opts.onStage);
    return { ...result, created: result.ok, say: result.ok
      ? `MaintainX work order ${result.id} created for ${action.machineLabel}. This records the breakdown; it is not engineer approval.`
      : result.say };
  }
}
