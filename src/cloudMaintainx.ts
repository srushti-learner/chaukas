import { Compute } from "google-auth-library";
import { validateDeploymentConfig, type Config } from "./config.js";
import { CmmsError, MaintainXClient, MaintainXExecutor, requireMaintainXScope, verifyMaintainXScope } from "./maintainx.js";
import type { OperationalExecutor } from "./executor.js";
import type { PlantIdentity } from "./knowledge.js";
import type { Storage } from "./storage.js";
import type { CmmsQuery } from "./cmmsOperations.js";
import { Tier } from "./risk.js";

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
}

export async function createCloudMaintainX(cfg: Config, db: Storage): Promise<CloudMaintainX> {
  const key = await cloudMaintainXKey(cfg);
  await requireMaintainXScope(db, cfg.maintainxOrganizationId, cfg.maintainxLocationId);
  await verifyMaintainXScope(new MaintainXClient({ apiKey: key, organizationId: cfg.maintainxOrganizationId,
    readOnly: true, timeoutMs: 5000, signal: AbortSignal.timeout(20000) }),
  cfg.maintainxOrganizationId, cfg.maintainxLocationId);
  return { executor: identity => scopedMaintainXExecutor(cfg, db, key, identity) };
}

/** Each operation gets fresh authority, bounded GET-only transport and no write interface. */
export function scopedMaintainXExecutor(cfg: Config, db: Storage, key: string,
  identity: () => Promise<PlantIdentity>): OperationalExecutor {
  const current = async () => {
    const caller = await identity();
    if (caller.tenant !== cfg.plantTenant || caller.site !== cfg.plantSite) throw new CmmsError("plant_scope_mismatch");
    await requireMaintainXScope(db, cfg.maintainxOrganizationId, cfg.maintainxLocationId);
    return caller;
  };
  const allowed = (caller: PlantIdentity, kind: "machine" | "part", external: unknown) => {
    if (typeof external !== "number" || !Number.isSafeInteger(external) || external <= 0
      || !(kind === "machine" ? caller.assets : caller.parts ?? []).includes(`MX-${kind === "machine" ? "A" : "P"}-${external}`)) {
      throw new CmmsError("record_scope_mismatch");
    }
  };
  const local = async (kind: "machine" | "part", id: string) => {
    const caller = await current();
    if (!(kind === "machine" ? caller.assets : caller.parts ?? []).includes(id)) throw new CmmsError("record_scope_mismatch");
    const prefix = kind === "machine" ? "MX-A-" : "MX-P-";
    if (!id.startsWith(prefix) || !/^[1-9]\d*$/.test(id.slice(prefix.length))) throw new CmmsError("mapping_missing");
    const mapping = await db.get<{ external_id: number; name: string; master_name: string }>(kind === "machine"
      ? { sqlite: "SELECT e.external_id,e.name,m.name AS master_name FROM cmms_entities e JOIN machines m ON m.id=e.local_id WHERE e.kind='machine' AND e.local_id=?",
        postgres: "SELECT e.external_id,e.name,m.name AS master_name FROM cmms_entities e JOIN machines m ON m.id=e.local_id WHERE e.kind='machine' AND e.local_id=$1" }
      : { sqlite: "SELECT e.external_id,e.name,p.name AS master_name FROM cmms_entities e JOIN parts p ON p.id=e.local_id WHERE e.kind='part' AND e.local_id=?",
        postgres: "SELECT e.external_id,e.name,p.name AS master_name FROM cmms_entities e JOIN parts p ON p.id=e.local_id WHERE e.kind='part' AND e.local_id=$1" }, [id]);
    if (!mapping || mapping.external_id !== Number(id.slice(prefix.length)) || mapping.name !== mapping.master_name) throw new CmmsError("mapping_changed");
  };
  const run = async <T>(query: CmmsQuery | undefined, work: (executor: MaintainXExecutor) => Promise<T>): Promise<T> => {
    await current();
    if (query?.operation === "technicians") throw new CmmsError("organization_roster_not_authorized");
    const tickets = new Map<number, number>();
    const client = new MaintainXClient({
      apiKey: key, organizationId: cfg.maintainxOrganizationId, readOnly: true,
      timeoutMs: 5000, signal: AbortSignal.timeout(20000),
      beforeRead: async path => {
        const caller = await current(), url = new URL(path, "https://api.getmaintainx.com");
        const asset = /^\/assets\/(\d+)$/.exec(url.pathname), part = /^\/parts\/(\d+)$/.exec(url.pathname);
        const comments = /^\/workorders\/(\d+)\/comments$/.exec(url.pathname);
        if (asset) await local("machine", `MX-A-${asset[1]}`);
        else if (part) await local("part", `MX-P-${part[1]}`);
        else if (comments) allowed(caller, "machine", tickets.get(Number(comments[1])));
        else if (url.pathname === "/workorders") {
          allowed(caller, "machine", Number(url.searchParams.get("assets")));
          if (url.searchParams.get("locations") !== String(cfg.maintainxLocationId)) throw new CmmsError("location_scope_mismatch");
        } else if (url.pathname === "/maintenanceplans") {
          if (!query?.machineId) throw new CmmsError("record_scope_mismatch");
          await local("machine", query.machineId);
        } else if (!/^\/workorders\/[1-9]\d*$/.test(url.pathname)) throw new CmmsError("read_path_not_allowed");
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
        } else if (url.pathname === "/workorders" || /^\/workorders\/\d+$/.test(url.pathname)) {
          for (const ticket of url.pathname === "/workorders" ? records(value.workOrders) : [record(value.workOrder)]) {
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
        }
      },
    });
    const executor = new MaintainXExecutor(db, client, cfg.maintainxOrganizationId, cfg.maintainxLocationId, false);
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
    stock: async id => { await local("part", id); return run(undefined, executor => executor.stock(id)); },
    partRecordId: async id => { await local("part", id); return run(undefined, executor => executor.partRecordId(id)); },
    machineRecordId: async id => { await local("machine", id); return run(undefined, executor => executor.machineRecordId(id)); },
    openWorkOrders: async id => {
      const view = await read({ operation: "find_tickets", machineId: id, openOnly: true });
      return view.rows.map(row => ({ id: Number(row.id), issue: row.label, status: String(record(JSON.parse(row.value)).status) }));
    },
    openDuplicatePartRequest: () => { throw new CmmsError("read_only"); },
    cmmsRead: read,
    unsupported: (action, tier) => tier === Tier.READ && ["check_stock", "list_work_orders"].includes(action.name)
      ? null : "MaintainX is read-only. Nothing was changed.",
    execute: async () => { throw new CmmsError("read_only"); },
  };
}
