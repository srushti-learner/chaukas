import { KnowledgeError } from "./knowledge.js";
import type { Config } from "./config.js";
import { statement, type ManagedIdentity } from "./plantMembership.js";
import type { Storage } from "./storage.js";

export const PLANT_CMMS_WRITES = ["create_work_order", "add_ticket_note", "set_ticket_status", "set_ticket_priority",
  "assign_technician", "update_pm_schedule", "reserve_parts", "consume_parts"] as const;
export type PlantCmmsWrite = typeof PLANT_CMMS_WRITES[number];
export interface CmmsWritePolicy {
  version: 1 | 2;
  syntheticOnly: boolean;
  tenant: string;
  site: string;
  rootPolicySha256: string;
  plantVersion: number;
  organizationId: number;
  locationId: number;
  operations: PlantCmmsWrite[];
  assets: number[];
  parts: number[];
  tickets: number[];
  schedules: number[];
  technicians: number[];
  createdTickets: boolean;
  demoSelfReviewSubject?: string;
  allowSelfApproval?: boolean;
}
export const writeDenied = (message = "CMMS writes are disabled or outside the operator-approved scope.") =>
  new KnowledgeError("cmms_write_forbidden", message, 403);
export function parseCmmsWritePolicy(raw: string): CmmsWritePolicy {
  try {
    if (!raw || raw.length > 20000) throw new Error();
    const value = JSON.parse(raw) as CmmsWritePolicy;
    const keys = ["version", "syntheticOnly", "tenant", "site", "rootPolicySha256", "plantVersion",
      "organizationId", "locationId", "operations", "assets", "parts", "tickets", "schedules", "technicians", "createdTickets"];
    if (!value || Array.isArray(value) || keys.some(key => !Object.hasOwn(value, key))
      || Object.keys(value).some(key => !keys.includes(key) && key !== "demoSelfReviewSubject" && key !== "allowSelfApproval")
      || Object.hasOwn(value, "demoSelfReviewSubject") && (typeof value.demoSelfReviewSubject !== "string"
        || !/^accounts\.google\.com:[^\s:]{1,400}$/.test(value.demoSelfReviewSubject))
      || !(value.version === 1 && value.syntheticOnly === true || value.version === 2 && value.syntheticOnly === false)
      || value.version === 2 && Object.hasOwn(value, "demoSelfReviewSubject")
      || Object.hasOwn(value, "allowSelfApproval")
        && (value.version !== 2 || typeof value.allowSelfApproval !== "boolean")
      || ![value.tenant, value.site].every(text => typeof text === "string" && !!text && text === text.trim() && text.length <= 500)
      || !/^[a-f0-9]{64}$/.test(value.rootPolicySha256) || typeof value.createdTickets !== "boolean"
      || ![value.plantVersion, value.organizationId, value.locationId].every(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647)
      || !Array.isArray(value.operations) || !value.operations.length || new Set(value.operations).size !== value.operations.length
      || value.operations.some(op => !PLANT_CMMS_WRITES.includes(op))
      || [value.assets, value.parts, value.tickets, value.schedules, value.technicians].some(ids => !Array.isArray(ids)
        || ids.length > 200 || new Set(ids).size !== ids.length
        || ids.some(id => !Number.isSafeInteger(id) || id < 1 || id > 2147483647))
      || !value.assets.length) throw new Error();
    return value;
  } catch { throw writeDenied("Supply a bounded CMMS manifest: version 1 synthetic-only or version 2 normal plant scope (no self-review exception)."); }
}

export async function permitsSyntheticSelfReview(cfg: Config | undefined, db: Storage, actor: ManagedIdentity,
  request: { requester: string; tenant: string; site: string; asset: string; kind: string; payload: string }): Promise<boolean> {
  if (!cfg || cfg.deploymentMode !== "cloud-run" || !cfg.plantDemoEnabled || !cfg.maintainxWritesEnabled
    || !cfg.maintainxReadOnly || cfg.cmmsProvider !== "maintainx" || !cfg.plantCmmsWritePolicy || !actor.maintenanceEngineer) return false;
  const policy = parseCmmsWritePolicy(cfg.plantCmmsWritePolicy);
  if (!policy.syntheticOnly || !policy.demoSelfReviewSubject || policy.demoSelfReviewSubject !== actor.subject || request.requester !== actor.subject
    || !policy.operations.includes("create_work_order") || actor.tenant !== policy.tenant || actor.site !== policy.site
    || request.tenant !== actor.tenant || request.site !== actor.site || actor.plantVersion !== policy.plantVersion
    || cfg.maintainxOrganizationId !== policy.organizationId || cfg.maintainxLocationId !== policy.locationId
    || !actor.assets.includes(request.asset) || !/^MX-A-[1-9]\d*$/.test(request.asset)
    || !policy.assets.includes(Number(request.asset.slice(5)))) return false;
  const value = JSON.parse(request.payload) as Record<string, unknown>;
  if (!value || Object.keys(value).length !== 4 || Object.keys(value).some(key => !["name", "machine_id", "issue", "parts"].includes(key))
    || !["report_breakdown", "request_part", "request_lockout"].includes(request.kind)
    || value.name !== request.kind || value.machine_id !== request.asset || typeof value.issue !== "string" || value.issue.length > 2000
    || !/\b(?:synthetic|demo|fictional|software-only)\b/i.test(value.issue) || !Array.isArray(value.parts) || value.parts.length > 50
    || request.kind === "request_part" && !value.parts.length
    || value.parts.some(part => !Array.isArray(part) || part.length !== 2 || typeof part[0] !== "string"
      || !actor.parts?.includes(part[0]) || !/^MX-P-[1-9]\d*$/.test(part[0]) || !policy.parts.includes(Number(part[0].slice(5)))
      || !Number.isSafeInteger(part[1]) || part[1] < 1 || part[1] > 1_000_000)) return false;
  const binding = await db.get<{ external_id: number; name: string; master_name: string; root_version: string;
    organization_id: number; location_id: number }>(statement(
    "SELECT e.external_id,e.name,m.name AS master_name,p.version AS root_version,s.organization_id,s.location_id FROM cmms_entities e JOIN machines m ON m.id=e.local_id CROSS JOIN cloud_policy p CROSS JOIN cmms_scope s WHERE e.kind='machine' AND e.local_id=? AND p.singleton=1 AND s.singleton=1",
    "SELECT e.external_id,e.name,m.name AS master_name,p.version AS root_version,s.organization_id,s.location_id FROM cmms_entities e JOIN machines m ON m.id=e.local_id CROSS JOIN cloud_policy p CROSS JOIN cmms_scope s WHERE e.kind='machine' AND e.local_id=$1 AND p.singleton=1 AND s.singleton=1"), [request.asset]);
  return !!binding && binding.external_id === Number(request.asset.replace(/^MX-A-/, "")) && binding.name === binding.master_name
    && binding.root_version === policy.rootPolicySha256 && binding.organization_id === policy.organizationId && binding.location_id === policy.locationId;
}
