import { KnowledgeError } from "./knowledge.js";

export const PLANT_CMMS_WRITES = ["create_work_order", "add_ticket_note", "set_ticket_status", "set_ticket_priority",
  "assign_technician", "update_pm_schedule", "reserve_parts", "consume_parts"] as const;
export type PlantCmmsWrite = typeof PLANT_CMMS_WRITES[number];
export interface CmmsWritePolicy {
  version: 1;
  syntheticOnly: true;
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
}
export const writeDenied = (message = "CMMS writes are disabled or outside the operator-approved synthetic scope.") =>
  new KnowledgeError("cmms_write_forbidden", message, 403);
export function parseCmmsWritePolicy(raw: string): CmmsWritePolicy {
  try {
    if (!raw || raw.length > 20000) throw new Error();
    const value = JSON.parse(raw) as CmmsWritePolicy;
    const keys = ["version", "syntheticOnly", "tenant", "site", "rootPolicySha256", "plantVersion",
      "organizationId", "locationId", "operations", "assets", "parts", "tickets", "schedules", "technicians", "createdTickets"];
    if (!value || Array.isArray(value) || Object.keys(value).length !== keys.length
      || Object.keys(value).some(key => !keys.includes(key)) || value.version !== 1 || value.syntheticOnly !== true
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
  } catch { throw writeDenied("Supply an exact, bounded synthetic CMMS write-policy manifest."); }
}
