import { Compute } from "google-auth-library";
import { validateDeploymentConfig, type Config } from "./config.js";
import { CmmsError, MaintainXClient, MaintainXExecutor, requireMaintainXScope, verifyMaintainXScope } from "./maintainx.js";
import type { OperationalExecutor } from "./executor.js";
import type { PlantIdentity } from "./knowledge.js";
import type { Storage } from "./storage.js";
import type { CmmsQuery } from "./cmmsOperations.js";
import { Tier } from "./risk.js";
import type { Action } from "./actions.js";
import type { ExecResult } from "./executor.js";
import { parseCmmsWritePolicy, writeDenied, type CmmsWritePolicy, type PlantCmmsWrite } from "./cmmsWritePolicy.js";
import { PlantMemberships } from "./plantMembership.js";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CmmsError("invalid_response");
  return value as RecordValue;
};
const records = (value: unknown): RecordValue[] => {
  if (!Array.isArray(value)) throw new CmmsError("invalid_response");
  return value.map(record);
};
export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export async function cloudMaintainXKey(cfg: Config): Promise<string> {
  validateDeploymentConfig(cfg);
  if (cfg.deploymentMode !== "cloud-run" || cfg.cmmsProvider !== "maintainx") throw new CmmsError("cloud_configuration_required");
  let payload: unknown;
  try {
    // Compute uses the attached identity's metadata ADC, never a local ADC/key file.
    const auth = new Compute({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
    const response = await auth.request({
      url: `https://secretmanager.googleapis.com/v1/${cfg.maintainxSecretVersion}:access`,
      method: "GET", retry: false, maxRedirects: 0, timeout: 5000, signal: AbortSignal.timeout(5000),
      maxContentLength: 16000, responseType: "json",
    });
    payload = response.data;
  } catch { throw new CmmsError("secret_access_failed"); }
  try {
    const envelope = record(payload), data = record(envelope.payload);
    const canonicalName = cfg.maintainxSecretVersion.replace(`projects/${cfg.vertexProject}/`, `projects/${cfg.maintainxSecretProjectNumber}/`);
    if (envelope.name !== canonicalName || typeof data.data !== "string" || data.data.length > 5464
      || typeof data.dataCrc32c !== "string" || !/^\d{1,10}$/.test(data.dataCrc32c)) throw new Error();
    const bytes = Buffer.from(data.data, "base64");
    if (bytes.length < 16 || bytes.length > 4096 || bytes.toString("base64") !== data.data
      || bytes.some(byte => byte < 33 || byte > 126) || crc32c(bytes) !== Number(data.dataCrc32c)) throw new Error();
    return bytes.toString("ascii");
  } catch { throw new CmmsError("invalid_secret"); }
}

export interface CloudMaintainX {
  executor(identity: () => Promise<PlantIdentity>): OperationalExecutor;
  writer?(identity: () => Promise<PlantIdentity>): CloudCmmsWriter;
}
export type CloudCmmsWriter = Pick<MaintainXExecutor, "prepareNote" | "prepareEdit" | "prepareEffect" | "execute"> & {
  prepareWorkOrder(action: Action): Promise<Action>;
  reconcile(action: Action, requestId: string): Promise<ExecResult>;
};

export async function createCloudMaintainX(cfg: Config, db: Storage): Promise<CloudMaintainX> {
  const key = await cloudMaintainXKey(cfg);
  await requireMaintainXScope(db, cfg.maintainxOrganizationId, cfg.maintainxLocationId);
  await verifyMaintainXScope(new MaintainXClient({ apiKey: key, organizationId: cfg.maintainxOrganizationId,
    readOnly: true, timeoutMs: 5000, signal: AbortSignal.timeout(20000) }),
  cfg.maintainxOrganizationId, cfg.maintainxLocationId);
  return { executor: identity => scopedMaintainXExecutor(cfg, db, key, identity),
    ...(cfg.maintainxWritesEnabled ? { writer: (identity: () => Promise<PlantIdentity>) => scopedMaintainXWriter(cfg, db, key, identity) } : {}) };
}

/** Each operation gets fresh authority, bounded GET-only transport and no write interface. */
export function scopedMaintainXExecutor(cfg: Config, db: Storage, key: string,
  identity: () => Promise<PlantIdentity>): OperationalExecutor {
  const read = scopedExecutor(cfg, db, key, identity);
  return { stock: read.stock, partRecordId: read.partRecordId, machineRecordId: read.machineRecordId,
    openWorkOrders: read.openWorkOrders, openDuplicatePartRequest: read.openDuplicatePartRequest,
    cmmsRead: read.cmmsRead, unsupported: read.unsupported, execute: read.execute };
}
export function scopedMaintainXWriter(cfg: Config, db: Storage, key: string,
  identity: () => Promise<PlantIdentity>): CloudCmmsWriter {
  if (!cfg.maintainxWritesEnabled || !cfg.plantDemoEnabled || cfg.deploymentMode !== "cloud-run"
    || cfg.cmmsProvider !== "maintainx" || !cfg.maintainxReadOnly) throw writeDenied();
  return scopedExecutor(cfg, db, key, identity, parseCmmsWritePolicy(cfg.plantCmmsWritePolicy));
}
function scopedExecutor(cfg: Config, db: Storage, key: string,
  identity: () => Promise<PlantIdentity>, policy?: CmmsWritePolicy) {
  const current = async () => {
    const caller = await identity();
    if (caller.tenant !== cfg.plantTenant || caller.site !== cfg.plantSite) throw new CmmsError("plant_scope_mismatch");
    if (policy) {
      const actor = await new PlantMemberships(db, cfg.plantTenant, cfg.plantSite, cfg.cloudAuthMode === "prototype").require(caller, "cmms:write");
      const root = await db.get<{ version: string }>({ sqlite: "SELECT version FROM cloud_policy WHERE singleton=1",
        postgres: "SELECT version FROM cloud_policy WHERE singleton=1" });
      if (root?.version !== policy.rootPolicySha256 || actor.plantVersion !== policy.plantVersion
        || policy.tenant !== actor.tenant || policy.site !== actor.site || policy.organizationId !== cfg.maintainxOrganizationId
        || policy.locationId !== cfg.maintainxLocationId) throw writeDenied();
    }
    await requireMaintainXScope(db, cfg.maintainxOrganizationId, cfg.maintainxLocationId);
    return caller;
  };
  const allowed = (caller: PlantIdentity, kind: "machine" | "part", external: unknown) => {
    if (typeof external !== "number" || !Number.isSafeInteger(external) || external <= 0
      || !(kind === "machine" ? caller.assets : caller.parts ?? []).includes(`MX-${kind === "machine" ? "A" : "P"}-${external}`)) {
      throw new CmmsError("record_scope_mismatch");
    }
    if (policy && !(kind === "machine" ? policy.assets : policy.parts).includes(external)) throw writeDenied();
  };
  const local = async (kind: "machine" | "part", id: string) => {
    const caller = await current();
    if (!(kind === "machine" ? caller.assets : caller.parts ?? []).includes(id)) throw new CmmsError("record_scope_mismatch");
    const prefix = kind === "machine" ? "MX-A-" : "MX-P-";
    if (!id.startsWith(prefix) || !/^[1-9]\d*$/.test(id.slice(prefix.length))) throw new CmmsError("mapping_missing");
    allowed(caller, kind, Number(id.slice(prefix.length)));
    const mapping = await db.get<{ external_id: number; name: string; master_name: string }>(kind === "machine"
      ? { sqlite: "SELECT e.external_id,e.name,m.name AS master_name FROM cmms_entities e JOIN machines m ON m.id=e.local_id WHERE e.kind='machine' AND e.local_id=?",
        postgres: "SELECT e.external_id,e.name,m.name AS master_name FROM cmms_entities e JOIN machines m ON m.id=e.local_id WHERE e.kind='machine' AND e.local_id=$1" }
      : { sqlite: "SELECT e.external_id,e.name,p.name AS master_name FROM cmms_entities e JOIN parts p ON p.id=e.local_id WHERE e.kind='part' AND e.local_id=?",
        postgres: "SELECT e.external_id,e.name,p.name AS master_name FROM cmms_entities e JOIN parts p ON p.id=e.local_id WHERE e.kind='part' AND e.local_id=$1" }, [id]);
    if (!mapping || mapping.external_id !== Number(id.slice(prefix.length)) || mapping.name !== mapping.master_name) throw new CmmsError("mapping_changed");
  };
  const ticketAllowed = async (id: number) => {
    if (!policy) return;
    if (policy.tickets.includes(id)) return;
    if (policy.createdTickets && await db.get({
      sqlite: "SELECT r.id FROM plant_requests r JOIN plant_cmms_dispatch d ON d.request_id=r.id AND d.state='verified' WHERE r.tenant=? AND r.site=? AND r.status='approved' AND r.vendor_ticket_id=?",
      postgres: "SELECT r.id FROM plant_requests r JOIN plant_cmms_dispatch d ON d.request_id=r.id AND d.state='verified' WHERE r.tenant=$1 AND r.site=$2 AND r.status='approved' AND r.vendor_ticket_id=$3",
    }, [policy.tenant, policy.site, id])) return;
    throw writeDenied("Ticket is not in the operator-approved write scope.");
  };
  const run = async <T>(query: CmmsQuery | undefined, work: (executor: MaintainXExecutor) => Promise<T>,
    action?: Action, operation?: string): Promise<T> => {
    await current();
    if (policy && !policy.operations.includes((action?.name ?? operation) as PlantCmmsWrite)) throw writeDenied();
    if (query?.operation === "technicians") throw new CmmsError("organization_roster_not_authorized");
    const tickets = new Map<number, number>();
    const client = new MaintainXClient({
      apiKey: key, organizationId: cfg.maintainxOrganizationId, readOnly: !policy, bounded: true,
      timeoutMs: 5000, signal: AbortSignal.timeout(20000),
      beforeWrite: async (path, method) => {
        await current();
        if (!policy || !action || !action.machineId) throw writeDenied();
        await local("machine", action.machineId);
        const ticket = action.note?.ticketId ?? action.edit?.ticketId
          ?? (action.effect?.operation !== "update_pm_schedule" ? action.effect?.id : undefined);
        if (ticket) await ticketAllowed(ticket);
        const expected = action.name === "create_work_order" ? ["/workorders", "POST"]
          : action.note ? [`/workorders/${action.note.ticketId}/comments?skipWebhook=true`, "POST"]
          : action.edit ? [`/workorders/${action.edit.ticketId}${action.edit.field === "status" ? "/status" : ""}?skipWebhook=true`, "PATCH"]
          : action.effect?.operation === "update_pm_schedule" ? [`/maintenanceplans/${action.effect.id}`, "PATCH"]
          : action.effect ? [`/workorders/${action.effect.id}/partStatus?skipWebhook=true`, "PATCH"] : [];
        if (path !== expected[0] || method !== expected[1]) throw writeDenied();
      },
      beforeRead: async path => {
        const caller = await current(), url = new URL(path, "https://api.getmaintainx.com");
        const asset = /^\/assets\/(\d+)$/.exec(url.pathname), part = /^\/parts\/(\d+)$/.exec(url.pathname);
        const comments = /^\/workorders\/(\d+)\/comments$/.exec(url.pathname);
        if (asset) await local("machine", `MX-A-${asset[1]}`);
        else if (part) await local("part", `MX-P-${part[1]}`);
        else if (comments) { await ticketAllowed(Number(comments[1])); allowed(caller, "machine", tickets.get(Number(comments[1]))); }
        else if (policy && /^\/users(?:\/[1-9]\d*)?$/.test(url.pathname)) {
          if ((action?.name ?? operation) !== "assign_technician") throw writeDenied();
          const id = Number(url.pathname.split("/")[2]);
          if (id && !policy.technicians.includes(id)) throw writeDenied();
        } else if (policy && /^\/maintenanceplans\/[1-9]\d*$/.test(url.pathname)) {
          if (!policy.schedules.includes(Number(url.pathname.split("/")[2]))) throw writeDenied();
        } else if (policy && /^\/workorders\/external\/chaukas-[a-f0-9]{64}$/.test(url.pathname)) {
          if (action?.name !== "create_work_order") throw writeDenied();
        }
        else if (url.pathname === "/workorders") {
          allowed(caller, "machine", Number(url.searchParams.get("assets")));
          if (url.searchParams.get("locations") !== String(cfg.maintainxLocationId)) throw new CmmsError("location_scope_mismatch");
        } else if (url.pathname === "/maintenanceplans") {
          if (!query?.machineId) throw new CmmsError("record_scope_mismatch");
          await local("machine", query.machineId);
        } else if (/^\/workorders\/[1-9]\d*$/.test(url.pathname)) await ticketAllowed(Number(url.pathname.split("/")[2]));
        else throw new CmmsError("read_path_not_allowed");
      },
      afterRead: async (path, value) => {
        const caller = await current(), url = new URL(path, "https://api.getmaintainx.com");
        const assertOrg = (row: RecordValue) => {
          if (row.organizationId !== undefined && row.organizationId !== cfg.maintainxOrganizationId) throw new CmmsError("organization_scope_mismatch");
        };
        if (url.pathname.startsWith("/assets/")) {
          const asset = record(value.asset); assertOrg(asset); allowed(caller, "machine", asset.id);
          if (asset.locationId !== cfg.maintainxLocationId) throw new CmmsError("asset_scope_mismatch");
        } else if (url.pathname.startsWith("/parts/")) {
          const part = record(value.part); assertOrg(part); allowed(caller, "part", part.id);
        } else if (url.pathname === "/workorders" || /^\/workorders\/(?:\d+|external\/chaukas-[a-f0-9]{64})$/.test(url.pathname)) {
          for (const ticket of url.pathname === "/workorders" ? records(value.workOrders) : [record(value.workOrder)]) {
            if (policy?.syntheticOnly && !/\b(?:synthetic|demo|fictional|software-only)\b/i.test(String(ticket.title))) throw writeDenied("This ticket is outside the operator-approved write scope.");
            if (ticket.organizationId !== cfg.maintainxOrganizationId || ticket.locationId !== cfg.maintainxLocationId) throw new CmmsError("ticket_scope_mismatch");
            const asset = ticket.assetId ?? record(ticket.asset).id;
            allowed(caller, "machine", asset);
            await local("machine", `MX-A-${asset}`);
            if (ticket.parts !== undefined) for (const part of records(ticket.parts)) {
              allowed(caller, "part", part.id);
              await local("part", `MX-P-${part.id}`);
              if (part.locationId !== cfg.maintainxLocationId) throw new CmmsError("part_location_missing");
            }
            if (typeof ticket.id !== "number" || typeof asset !== "number") throw new CmmsError("invalid_id");
            tickets.set(ticket.id, asset);
          }
        } else if (url.pathname === "/maintenanceplans") {
          for (const plan of records(value.maintenancePlans)) {
            if (plan.organizationId !== cfg.maintainxOrganizationId) throw new CmmsError("pm_scope_mismatch");
          }
        } else if (policy && url.pathname.startsWith("/maintenanceplans/")) {
          const plan = record(value.maintenancePlan);
          if (!policy.schedules.includes(Number(plan.id)) || plan.organizationId !== cfg.maintainxOrganizationId) throw writeDenied();
          for (const asset of records(plan.assets)) await local("machine", `MX-A-${asset.assetId}`);
        } else if (policy && url.pathname === "/users") {
          value.users = records(value.users).filter(user => policy.technicians.includes(Number(user.id)));
        } else if (policy && url.pathname.startsWith("/users/")) {
          const user = record(value.user);
          if (!policy.technicians.includes(Number(user.id)) || user.removedFromOrganization !== false
            || user.organizationId !== undefined && user.organizationId !== cfg.maintainxOrganizationId) throw writeDenied();
        }
      },
    });
    const executor = new MaintainXExecutor(db, client, cfg.maintainxOrganizationId, cfg.maintainxLocationId, !!policy,
      { prebound: true, syntheticOnly: policy?.syntheticOnly ?? true });
    await executor.ready();
    const result = await work(executor);
    await current();
    return result;
  };
  const read = async (query: CmmsQuery) => {
    if (query.machineId) await local("machine", query.machineId);
    if (query.partId) await local("part", query.partId);
    return run(query, executor => executor.cmmsRead(query));
  };
  return {
    stock: async (id: string) => { await local("part", id); return run(undefined, executor => executor.stock(id)); },
    partRecordId: async (id: string) => { await local("part", id); return run(undefined, executor => executor.partRecordId(id)); },
    machineRecordId: async (id: string) => { await local("machine", id); return run(undefined, executor => executor.machineRecordId(id)); },
    openWorkOrders: async (id: string) => {
      const view = await read({ operation: "find_tickets", machineId: id, openOnly: true });
      return view.rows.map(row => ({ id: Number(row.id), issue: row.label, status: String(record(JSON.parse(row.value)).status) }));
    },
    openDuplicatePartRequest: () => { throw new CmmsError("read_only"); },
    cmmsRead: read,
    unsupported: (action: Action, tier: Tier) => tier === Tier.READ && ["check_stock", "list_work_orders"].includes(action.name)
      ? null : "MaintainX is read-only. Nothing was changed.",
    prepareNote: (ticketId: number, note: string) => run(undefined, executor => executor.prepareNote(ticketId, note), undefined, "add_ticket_note"),
    prepareEdit: (operation: Parameters<MaintainXExecutor["prepareEdit"]>[0], ticketId: number, value: string) =>
      run(undefined, executor => executor.prepareEdit(operation, ticketId, value), undefined, operation),
    prepareEffect: (request: Parameters<MaintainXExecutor["prepareEffect"]>[0]) =>
      run(undefined, executor => executor.prepareEffect(request), undefined, request.operation),
    prepareWorkOrder: async (action: Action) => {
      if (!policy || action.name !== "create_work_order" || !action.machineId
        || action.parts.length || action.note || action.edit || action.effect) throw writeDenied();
      await run({ operation: "asset_details", machineId: action.machineId }, executor =>
        executor.cmmsRead({ operation: "asset_details", machineId: action.machineId! }), action);
      return action;
    },
    execute: async (action: Action, opts: Parameters<MaintainXExecutor["execute"]>[1]) => {
      if (!policy) throw new CmmsError("read_only");
      if (opts.tier !== Tier.WRITE) throw new CmmsError("invalid_write_tier");
      const actor = await current();
      return run(undefined, executor => executor.execute(action, { ...opts, user: actor.subject }), action);
    },
    reconcile: async (action: Action, requestId: string) => {
      if (!policy) throw new CmmsError("read_only");
      return run(undefined, async executor => {
        if (action.name === "create_work_order") {
          const { sha256Hex } = await import("./readback.js");
          return executor.reconcile(`chaukas-${sha256Hex(`${cfg.maintainxOrganizationId}:${cfg.maintainxLocationId}:${requestId}`)}`);
        }
        const entry = await db.get<{ marker: string }>({ sqlite: "SELECT marker FROM cmms_operations WHERE request_id=?",
          postgres: "SELECT marker FROM cmms_operations WHERE request_id=$1" }, [requestId]);
        if (!entry) throw new CmmsError("operation_not_found_do_not_retry");
        return executor.reconcileOperation(entry.marker);
      }, action);
    },
  };
}
