import type { Action } from "./actions.js";
import type { Db } from "./db.js";
import { asStorage, claimResources, releaseResources, type Storage } from "./storage.js";
import type { ExecResult } from "./executor.js";
import { CmmsError, maintainXLocationStock, type MaintainXClient } from "./maintainx.js";
import { sha256Hex, spokenDigits, spokenEquipment, spokenQuantity } from "./readback.js";
import { calendarNumberDate, DEFAULT_NUMBER_SPEECH, type NumberSpeech } from "./numberSpeech.js";
import { DIGIT_WORDS } from "./normalize.js";
import { asciiDigits } from "./language.js";

export const CMMS_READS = ["asset_details", "asset_history", "ticket_details", "find_tickets", "part_storage",
  "technicians", "pm_schedules", "checklist"] as const;
export type CmmsReadName = typeof CMMS_READS[number];
export const CMMS_WRITES = ["add_ticket_note", "set_ticket_status", "set_ticket_priority", "assign_technician",
  "update_pm_schedule", "update_checklist", "request_parts", "reserve_parts", "consume_parts"] as const;
export type CmmsWriteName = typeof CMMS_WRITES[number];
export interface CmmsQuery {
  operation: CmmsReadName;
  machineId?: string;
  partId?: string;
  ticketId?: number;
  status?: string;
  priority?: string;
  includeRecordId?: boolean;
  openOnly?: boolean;
}
export interface CmmsView {
  kind: "cmms";
  title: string;
  subject: string;
  headline: string;
  fields: { label: string; value: string }[];
  rows: { id: string; label: string; value: string; recordedAt?: string }[];
  speech?: CmmsReadSpeech;
  includeRecordId?: boolean;
  recordSource?: { machineId: string; records: { id: string; revision: string }[] };
}
export function ticketRevision(ticket: Record<string, unknown>): string {
  return sha256Hex(JSON.stringify([ticket.id, ticket.assetId ?? row(ticket.asset).id,
    ticket.title, ticket.status, ticket.priority, ticket.updatedAt ?? null]));
}
export type CmmsReadSpeech =
  | { kind: "tickets"; count: number; filtered: boolean; first?: { id: string; status: string } }
  | { kind: "storage"; id: string; available: number; minimum: number | null; storage: string | null }
  | { kind: "ticket"; id: string; status: string; priority: string; notes: number }
  | { kind: "asset"; id: string }
  | { kind: "roster"; count: number }
  | { kind: "schedules"; count: number }
  | { kind: "checklist"; ticketId: string; count: number; attached: boolean };
export interface TicketNote {
  ticketId: number;
  note: string;
  observed: { assetId: number; status: string; priority: string; updatedAt: string };
}
export interface TicketEdit {
  operation: "set_ticket_status" | "set_ticket_priority" | "assign_technician";
  ticketId: number;
  field: "status" | "priority" | "assignees";
  before: string;
  after: string;
  observed: TicketNote["observed"];
  roster?: { id: number; name: string }[];
  technicianId?: number;
}
export interface EffectPart {
  id: number; localId: string; name: string; quantity: number;
  available: number; inStock: number; reserved: number;
  stock?: { semantics: "location-on-hand-v1"; onHand: number; kitted: number; staged: number };
}
export type CmmsEffect =
  | { operation: "update_pm_schedule"; id: number; locationId: number; before: string; after: string;
      assets: { id: number; name: string }[]; snapshot: string }
  | { operation: "reserve_parts" | "consume_parts"; id: number; locationId: number;
      before: "ASSIGNED" | "RESERVED"; after: "RESERVED" | "ISSUED"; parts: EffectPart[]; snapshot: string };
export interface EffectRequest {
  operation: CmmsEffect["operation"];
  id: number;
  locationId: number;
  value?: string;
  allParts?: boolean;
  parts?: { id: number; quantity: number }[];
}
export function effectText(effect: CmmsEffect, spoken = false, numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const id = (value: number) => spoken ? spokenDigits(String(value), numbers.identifierLanguage) : String(value);
  const quantity = (value: number) => spoken ? spokenQuantity(String(value), numbers.numberLanguage) : String(value);
  if (effect.operation === "update_pm_schedule") {
    const plan = row(JSON.parse(effect.snapshot));
    const horizon = typeof plan.planningHorizon === "number" ? quantity(nonnegative(plan.planningHorizon))
      : `${quantity(nonnegative(row(plan.planningHorizon).value))} ${text(row(plan.planningHorizon).unit).toLowerCase()}`;
    return `Schedule ${id(effect.id)}, ${text(plan.name)}, at location ${id(effect.locationId)}. All affected assets: ${effect.assets.map(a =>
      `${spoken ? spokenEquipment(a.name, "en", false, numbers) : a.name}, ID ${id(a.id)}`).join("; ")}. `
      + `First due date from ${scheduleDate(effect.before, spoken, numbers)} to ${scheduleDate(effect.after, spoken, numbers)}. `
      + `Every ${quantity(positive(row(plan.recurrence).interval))} year; planning horizon ${horizon}. `
      + "This changes future demo scheduling, not inspection completion or engineer approval.";
  }
  return `Ticket ${id(effect.id)}. ALL attached parts at location ${id(effect.locationId)}: `
    + effect.parts.map(p => `${spoken ? spokenDigits(p.name, numbers.identifierLanguage) : p.name}, part ID ${id(p.id)}, quantity ${quantity(p.quantity)}, before available ${quantity(p.available)}, before in stock ${quantity(p.inStock)}, before reserved ${quantity(p.reserved)}`
      + (p.stock ? `, before kitted ${quantity(p.stock.kitted)}, before staged ${quantity(p.stock.staged)}` : "")).join("; ")
    + `. Entire order part status from ${effect.before} to ${effect.after}. `
    + (effect.after === "RESERVED" ? "This commits all listed quantities and reduces available stock."
      : "This issues all listed quantities and reduces physical in-stock records; it does not prove installation or physical work.")
    + " Not engineer approval or physical-work verification.";
}
export function effectReceiptText(effect: CmmsEffect, numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const id = (value: number) => spokenDigits(String(value), numbers.identifierLanguage);
  const quantity = (value: number) => spokenQuantity(String(value), numbers.numberLanguage);
  const summary = effect.operation === "update_pm_schedule"
    ? `First due date is now ${scheduleDate(effect.after, true, numbers)}. Recurrence and all ${quantity(effect.assets.length)} asset bindings remain unchanged.`
    : `Entire order part status is ${effect.after}. ` + effect.parts.map(p =>
      `${spokenDigits(p.name, numbers.identifierLanguage)}, part ID ${id(p.id)}, quantity ${quantity(p.quantity)}; now available ${quantity(p.available - (effect.before === "RESERVED" ? 0 : p.quantity))}, `
      + `in stock ${quantity(p.inStock - (effect.after === "ISSUED" ? p.quantity : 0))}, `
      + `reserved ${quantity(p.reserved + (effect.after === "RESERVED" ? p.quantity : effect.before === "RESERVED" ? -p.quantity : 0))}`
      + (p.stock ? `, kitted ${quantity(p.stock.kitted)}, staged ${quantity(p.stock.staged)}` : "") + ".").join(" ");
  return `${effect.operation === "update_pm_schedule" ? "Schedule" : "Full-order inventory change on ticket"} ${id(effect.id)} verified. ${summary} Not physical-work verification or engineer approval.`;
}
export function effectHeard(effect: CmmsEffect, transcript: string, parts: [string, number | null][]): boolean {
  const heard = recordSpeech(transcript), ids: string[] = heard.match(/\d+/g) ?? [];
  if (/(?:\bno\b|\bnot\b|\bcancel\b|\bexcept\b|\bexcluding\b|don't|नहीं|मत|नको|नाही|सिवाय|वगळून|না|வேண்டாம்|వద్దు)/iu.test(transcript)) return false;
  if (!ids.includes(String(effect.id))) return false;
  if (effect.operation === "update_pm_schedule") {
    const date = effect.after.slice(0, 10).split("-").join(" ");
    const iso = new Date(effect.after).toISOString();
    const clockMatches = iso.slice(11) === "00:00:00.000Z"
      ? /(?:\bmidnight\b|आधी रात|मध्यरात्री)/iu.test(transcript)
      : [...asciiDigits(transcript.normalize("NFKC")).matchAll(/\bat\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?\s+UTC\b/giu)]
        .some(([, h, m, s, ms]) => `${h.padStart(2, "0")}:${m}:${s ?? "00"}.${ms ?? "000"}Z` === iso.slice(11));
    return heard.includes(recordSpeech(date)) && /(?:\butc\b|यूटीसी)/iu.test(heard) && ids.includes(String(effect.locationId))
      && /(?:first (?:due|start) date|पहली नियत तारीख|पहिली नियत तारीख)/iu.test(transcript)
      && clockMatches;
  }
  return ids.includes(String(effect.locationId))
    && /(?:\ball (?:attached )?parts\b|सभी पार्ट|सारे पार्ट|सर्व पार्ट)/iu.test(transcript)
    && parts.length === effect.parts.length
    && effect.parts.every(p => ids.includes(String(p.id)) && parts.some(([id, qty]) => id === p.localId && qty === p.quantity));
}
export function exactCmmsId(value: unknown): number | null {
  if (typeof value !== "string" || !/^[1-9]\d{0,14}$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}
// Ticket IDs must never pass through fuzzy number-word normalization.
export function recordSpeech(text: string): string {
  return asciiDigits(text.normalize("NFKC")).toLowerCase().replace(/[^\p{L}\p{M}\d\s]/gu, " ")
    .trim().split(/\s+/).map(word => Object.hasOwn(DIGIT_WORDS, word) ? String(DIGIT_WORDS[word]) : word).join(" ")
    .replace(/(?<=\d)\s+(?=\d)/g, "");
}
export const literalNote = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const VALUE_TERMS: Record<string, string[]> = {
  OPEN: ["open", "खुला", "उघडे", "উন্মুক্ত", "திறந்த", "తెరిచి"],
  IN_PROGRESS: ["in progress", "काम जारी", "प्रगतीत", "চলমান", "நடைபெறுகிறது", "పురోగతిలో"],
  ON_HOLD: ["on hold", "रुका हुआ", "स्थगित", "স্থগিত", "நிறுத்தி", "నిలిపి"],
  NONE: ["none", "कोई प्राथमिकता नहीं", "प्राथमिकता नाही", "অগ্রাধিকার নেই", "முன்னுரிமை இல்லை", "ప్రాధాన్యత లేదు"],
  LOW: ["low", "कम", "कमी", "নিম্ন", "குறைந்த", "తక్కువ"],
  MEDIUM: ["medium", "मध्यम", "মধ্যম", "நடுத்தர", "మధ్యస్థ"],
  HIGH: ["high", "उच्च", "জরুরি", "உயர்", "అధిక"],
};
export function cmmsValueHeard(value: string, transcript: string): boolean {
  const heard = ` ${literalNote(transcript).replace(/[\p{P}\p{S}_]+/gu, " ")} `;
  return (VALUE_TERMS[value] ?? []).some(term => heard.includes(` ${term} `));
}
const row = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CmmsError("invalid_response");
  return value as Record<string, unknown>;
};
const text = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) throw new CmmsError("invalid_text");
  return value;
};
const positive = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new CmmsError("invalid_id");
  return value;
};
const list = (value: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(value)) throw new CmmsError("invalid_response");
  return value.map(row);
};
const fields = (values: Record<string, unknown>): CmmsView["fields"] =>
  Object.entries(values).filter(([, value]) => value !== undefined && value !== null)
    .map(([label, value]) => ({ label, value: typeof value === "object" ? JSON.stringify(value) : String(value) }));
const STATUSES = ["OPEN", "IN_PROGRESS", "ON_HOLD", "DONE", "CANCELED", "SKIPPED"];
const PRIORITIES = ["NONE", "LOW", "MEDIUM", "HIGH"];

export function cmmsMutationBlock(operation: CmmsWriteName): string | null {
  if (["add_ticket_note", "set_ticket_status", "set_ticket_priority", "assign_technician", "update_pm_schedule", "reserve_parts", "consume_parts"].includes(operation)) return null;
  if (operation === "update_checklist") return "The published API edits checklist definitions, but exposes no documented checklist response/completion endpoint. No performed check was recorded.";
  if (operation === "request_parts") return "The published part-transfer request API moves stock between organisations; it is not an internal parts request. Cross-organisation transfers are outside this plant scope.";
  return "This CMMS operation is unavailable; nothing was changed.";
}

export class CmmsOperations {
  private writeQueue: Promise<void> = Promise.resolve();
  private db: Storage;
  constructor(db: Db | Storage, private client: MaintainXClient, private organizationId: number, private locationId: number,
    private syntheticOnly = true) {
    this.db = asStorage(db);
    if (!("dialect" in db)) {
      db.exec(`CREATE TABLE IF NOT EXISTS cmms_resource_claims(resource TEXT PRIMARY KEY,owner TEXT NOT NULL)`);
      db.exec(`CREATE TABLE IF NOT EXISTS cmms_operations(
      marker TEXT PRIMARY KEY, request_id TEXT NOT NULL, payload TEXT NOT NULL, ticket_id INTEGER NOT NULL,
      state TEXT NOT NULL, receipt_id INTEGER, error TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL)`);
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS cmms_note_inflight ON cmms_operations(ticket_id)
      WHERE state IN ('sending','verifying','unknown')`);
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS cmms_request_unique ON cmms_operations(request_id)");
    }
  }
  private operation(marker: string) {
    return this.db.get<{ payload: string; state: string; error: string | null }>({
      sqlite: "SELECT payload,state,error FROM cmms_operations WHERE marker=?",
      postgres: "SELECT payload,state,error FROM cmms_operations WHERE marker=$1",
    }, [marker]);
  }
  private conflictingRequest(requestId: string, marker: string) {
    return this.db.get({
      sqlite: "SELECT marker FROM cmms_operations WHERE request_id=? AND marker<>?",
      postgres: "SELECT marker FROM cmms_operations WHERE request_id=$1 AND marker<>$2",
    }, [requestId, marker]);
  }
  private async setState(marker: string, state: string, error: string | null = null): Promise<void> {
    await this.db.transaction(async tx => {
      await tx.run({
        sqlite: "UPDATE cmms_operations SET state=?,error=?,updated_at=? WHERE marker=?",
        postgres: "UPDATE cmms_operations SET state=$1,error=$2,updated_at=$3 WHERE marker=$4",
      }, [state, error, Date.now(), marker]);
      if (state === "failed" || state === "verified") await releaseResources(tx, marker);
    });
  }
  private async verified(marker: string, receiptId: number): Promise<void> {
    await this.db.transaction(async tx => {
      await tx.run({
        sqlite: "UPDATE cmms_operations SET state='verified',receipt_id=?,error=NULL,updated_at=? WHERE marker=?",
        postgres: "UPDATE cmms_operations SET state='verified',receipt_id=$1,error=NULL,updated_at=$2 WHERE marker=$3",
      }, [receiptId, Date.now(), marker]);
      await releaseResources(tx, marker);
    });
  }
  private async claim(action: Action, marker: string, requestId: string, ticketId: number): Promise<boolean> {
    const prefix = `${this.organizationId}:${this.locationId}`;
    const resources: string[] = [];
    if (action.machineId) {
      const asset = await this.mapping("machine", action.machineId);
      resources.push(`${prefix}:asset:${asset.id}`);
    }
    if (action.effect?.operation === "update_pm_schedule") {
      resources.push(`${prefix}:schedule:${action.effect.id}`,
        ...action.effect.assets.map(asset => `${prefix}:asset:${asset.id}`));
    } else {
      resources.push(`${prefix}:ticket:${ticketId}`);
      if (action.effect) resources.push(...action.effect.parts.map(part => `${prefix}:part:${part.id}`));
    }
    try {
      return await this.db.transaction(async tx => {
        const inserted = await tx.run({
          sqlite: "INSERT INTO cmms_operations(marker,request_id,payload,ticket_id,state,created_at,updated_at) VALUES(?,?,?,?,'sending',?,?) ON CONFLICT DO NOTHING",
          postgres: "INSERT INTO cmms_operations(marker,request_id,payload,ticket_id,state,created_at,updated_at) VALUES($1,$2,$3,$4,'sending',$5,$6) ON CONFLICT DO NOTHING",
        }, [marker, requestId, JSON.stringify(action), ticketId, Date.now(), Date.now()]);
        if (!inserted.changes) {
          const existing = await tx.get<{ payload: string }>({
            sqlite: "SELECT payload FROM cmms_operations WHERE marker=?",
            postgres: "SELECT payload FROM cmms_operations WHERE marker=$1",
          }, [marker]);
          if (!existing) throw new CmmsError("earlier_resource_operation_unresolved");
          if (existing.payload !== JSON.stringify(action)) throw new CmmsError("idempotency_conflict");
          return false;
        }
        if (!await claimResources(tx, marker, resources)) throw new CmmsError("earlier_resource_operation_unresolved");
        return true;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "40001") throw new CmmsError("earlier_resource_operation_unresolved");
      throw error;
    }
  }
  private async mapping(kind: string, localId: string) {
    const mapped = await this.db.get({
      sqlite: "SELECT external_id,name FROM cmms_entities WHERE kind=? AND local_id=?",
      postgres: "SELECT external_id,name FROM cmms_entities WHERE kind=$1 AND local_id=$2",
    }, [kind, localId]);
    if (!mapped) throw new CmmsError("mapping_missing");
    return { id: positive(mapped.external_id), name: text(mapped.name) };
  }
  private async asset(localId: string) {
    const mapped = await this.mapping("machine", localId);
    const asset = row((await this.client.request(`/assets/${mapped.id}`)).asset);
    if (asset.id !== mapped.id || asset.name !== mapped.name || asset.locationId !== this.locationId) throw new CmmsError("asset_changed_sync_and_reconfirm");
    return asset;
  }
  private async ticket(ticketId: number, expandParts = false) {
    positive(ticketId);
    const ticket = row((await this.client.request(`/workorders/${ticketId}${expandParts ? "?expand=parts" : ""}`)).workOrder);
    if (ticket.id !== ticketId || ticket.organizationId !== this.organizationId || ticket.locationId !== this.locationId) throw new CmmsError("ticket_scope_mismatch");
    const localId = `MX-A-${positive(ticket.assetId)}`;
    await this.asset(localId);
    if (!STATUSES.includes(text(ticket.status)) || !PRIORITIES.includes(text(ticket.priority))) throw new CmmsError("unknown_ticket_state");
    return { ticket, localId };
  }
  async read(query: CmmsQuery): Promise<CmmsView> {
    if (!CMMS_READS.includes(query.operation)) throw new CmmsError("invalid_read_operation");
    const view: CmmsView = { kind: "cmms", title: query.operation, subject: "", headline: "", fields: [], rows: [],
      includeRecordId: query.includeRecordId === true };
    if (query.operation === "part_storage") {
      const mapped = await this.mapping("part", text(query.partId));
      const part = row((await this.client.request(`/parts/${mapped.id}`)).part);
      if (part.id !== mapped.id || part.name !== mapped.name) throw new CmmsError("part_changed_sync");
      const locations = list(part.locations).filter(l => l.locationId === this.locationId);
      if (locations.length !== 1) throw new CmmsError("part_location_missing");
      const location = locations[0], { available } = maintainXLocationStock(location);
      const area = typeof location.area === "string" && location.area.trim() ? location.area : null;
      view.subject = text(part.name);
      view.headline = `CMMS ID ${part.id}; available ${available}; storage ${area ?? "not recorded"}`;
      view.fields = fields({ id: part.id, availableQuantity: available, minimumQuantity: location.minimumQuantity,
        maximumQuantity: location.maximumQuantity, locationId: this.locationId, storage: area ?? "Not recorded" });
      view.speech = { kind: "storage", id: String(part.id), available,
        minimum: typeof location.minimumQuantity === "number" && Number.isSafeInteger(location.minimumQuantity)
          && location.minimumQuantity >= 0 ? location.minimumQuantity : null, storage: area };
    } else if (query.operation === "ticket_details" || query.operation === "checklist") {
      const { ticket, localId } = await this.ticket(positive(query.ticketId), query.operation === "ticket_details");
      if (query.machineId && query.machineId !== localId) throw new CmmsError("ticket_asset_changed");
      view.subject = `Ticket ${query.ticketId}`;
      if (query.operation === "ticket_details") {
        view.headline = `${text(ticket.status)}; ${text(ticket.priority)}; ${text(ticket.title)}`;
        view.fields = fields({ id: ticket.id, title: ticket.title, description: ticket.description, assetId: ticket.assetId,
          status: ticket.status, priority: ticket.priority, type: ticket.type, partStatus: ticket.partStatus, parts: ticket.parts,
          createdAt: ticket.createdAt, updatedAt: ticket.updatedAt, dueDate: ticket.dueDate, completedAt: ticket.completedAt });
        const comments = await this.client.list(`/workorders/${query.ticketId}/comments`, "comments");
        view.rows = comments.map(c => ({ id: String(positive(c.id)), label: "Recorded note", value: text(c.content),
          ...(typeof c.createdAt === "string" && c.createdAt ? { recordedAt: c.createdAt } : {}) }));
        view.recordSource = { machineId: localId, records: [{ id: String(ticket.id), revision: ticketRevision(ticket) }] };
        view.speech = { kind: "ticket", id: String(ticket.id), status: text(ticket.status), priority: text(ticket.priority), notes: comments.length };
      } else {
        if (ticket.procedure === null || ticket.procedure === undefined) {
          view.speech = { kind: "checklist", ticketId: String(ticket.id), count: 0, attached: false };
          view.headline = "No checklist attached"; return view;
        }
        const procedure = row(ticket.procedure);
        view.headline = text(procedure.title);
        view.rows = list(procedure.fields).map(f => ({ id: String(positive(f.id)), label: text(f.label),
          value: JSON.stringify({ type: f.type, value: f.value, required: f.required }) }));
        view.headline += `; ${view.rows.length} recorded fields; ${view.rows[0]?.label ?? "no fields"}`;
        view.speech = { kind: "checklist", ticketId: String(ticket.id), count: view.rows.length, attached: true };
      }
    } else if (query.operation === "technicians") {
      const users = await this.client.list("/users", "users", { onlyAssignable: "true", expand: "role" });
      view.subject = "Organisation assignable roster";
      view.fields = fields({ authority: "Local pilot; not authenticated workforce identity or assignment approval." });
      view.rows = users.filter(u => u.createdAt && u.lastVisitedAt && ["ADMIN", "MEMBER", "OPERATOR"].includes(String(u.role)))
        .map(u => ({ id: String(positive(u.id)), label: `${text(u.firstName)}${typeof u.lastName === "string" ? ` ${u.lastName}` : ""}`.trim(),
          value: "Assignable organisation member; site membership is not asserted." }));
      view.headline = `${view.rows.length} active assignable members`;
      view.speech = { kind: "roster", count: view.rows.length };
    } else if (query.operation === "pm_schedules") {
      const asset = await this.asset(text(query.machineId));
      const plans = await this.client.list("/maintenanceplans", "maintenancePlans");
      view.subject = text(asset.name);
      for (const plan of plans) {
        if (plan.organizationId !== this.organizationId) throw new CmmsError("pm_scope_mismatch");
        const assets = list(plan.assets);
        if (!assets.some(a => a.assetId === asset.id)) continue;
        // A mixed-site plan is not editable/readable as a single-site record.
        for (const a of assets) await this.asset(`MX-A-${positive(a.assetId)}`);
        view.rows.push({ id: String(positive(plan.id)), label: text(plan.name),
          value: JSON.stringify({ recurrence: plan.recurrence, startDate: plan.startDate, planningHorizon: plan.planningHorizon,
            nextWorkOrderGenerationAt: plan.nextWorkOrderGenerationAt, archivedAt: plan.archivedAt }) });
      }
      view.headline = `${view.rows.length} matching schedules` + (view.rows[0] ? `; first ${view.rows[0].label}` : "");
      view.speech = { kind: "schedules", count: view.rows.length };
    } else {
      const asset = await this.asset(text(query.machineId));
      view.subject = text(asset.name);
      if (query.operation === "asset_details") {
        view.headline = `CMMS asset ID ${asset.id}`;
        view.fields = fields({ id: asset.id, name: asset.name, description: asset.description,
          serialNumber: asset.serialNumber, locationId: asset.locationId });
        view.speech = { kind: "asset", id: String(asset.id) };
      } else {
        if (query.status && !STATUSES.includes(query.status)) throw new CmmsError("invalid_status_filter");
        if (query.priority && !PRIORITIES.includes(query.priority)) throw new CmmsError("invalid_priority_filter");
        const found = await this.client.list("/workorders", "workOrders", {
          assets: String(asset.id), locations: String(this.locationId), expand: "asset", show_upcoming: "true",
          ...(query.status ? { statuses: query.status } : {}), ...(query.priority ? { priorities: query.priority } : {}),
        });
        for (const order of found) {
          if (order.organizationId !== this.organizationId || order.locationId !== this.locationId
            || row(order.asset).id !== asset.id) throw new CmmsError("ticket_scope_mismatch");
          if (!STATUSES.includes(text(order.status)) || !PRIORITIES.includes(text(order.priority))) throw new CmmsError("unknown_ticket_state");
        }
        const orders = query.openOnly ? found.filter(order => ["OPEN", "IN_PROGRESS", "ON_HOLD"].includes(text(order.status))) : found;
        view.recordSource = { machineId: text(query.machineId),
          records: orders.map(order => ({ id: String(positive(order.id)), revision: ticketRevision(order) })) };
        view.rows = orders.map(order => {
          return { id: String(positive(order.id)), label: text(order.title),
            value: JSON.stringify({ status: text(order.status), priority: text(order.priority), description: order.description,
              createdAt: order.createdAt, completedAt: order.completedAt, updatedAt: order.updatedAt }) };
        });
        view.headline = `${view.rows.length} matching tickets`
          + (view.rows[0] ? `; first ticket ${view.rows[0].id}, ${view.rows[0].label}` : "")
          + "; recorded history is not proof of physical work";
        const first = orders[0];
        view.speech = { kind: "tickets", count: orders.length, filtered: query.operation === "find_tickets",
          ...(first ? { first: { id: String(positive(first.id)), status: text(first.status) } } : {}) };
      }
    }
    return view;
  }
  async prepareNote(ticketId: number, note: string): Promise<Action> {
    if (!note.trim() || note.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(note)) throw new CmmsError("invalid_note");
    const { ticket, localId } = await this.ticket(ticketId);
    const mapped = await this.mapping("machine", localId);
    return { name: "add_ticket_note", machineId: localId, machineLabel: mapped.name, issue: note, parts: [],
      note: { ticketId, note, observed: { assetId: positive(ticket.assetId), status: text(ticket.status),
        priority: text(ticket.priority), updatedAt: text(ticket.updatedAt) } } };
  }
  async prepareEffect(request: EffectRequest): Promise<Action> {
    if (request.locationId !== this.locationId) throw new CmmsError("effect_location_mismatch");
    positive(request.id);
    let effect: CmmsEffect, localId: string;
    if (request.operation === "update_pm_schedule") {
      if (!request.value || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/.test(request.value)) throw new CmmsError("exact_utc_date_required");
      const after = request.value.length === 10 ? `${request.value}T00:00:00.000Z`
        : request.value.length === 20 ? request.value.replace(/Z$/, ".000Z") : request.value;
      if (!Number.isFinite(Date.parse(after)) || new Date(after).toISOString() !== after || Date.parse(after) <= Date.now()) {
        throw new CmmsError("future_valid_utc_date_required");
      }
      const plan = row((await this.client.request(`/maintenanceplans/${request.id}`)).maintenancePlan);
      if (plan.id !== request.id || plan.organizationId !== this.organizationId || plan.archivedAt !== null
        || (this.syntheticOnly && !synthetic(text(plan.name))) || row(plan.recurrence).type !== "YEARLY" || plan.triggerType !== "CALENDAR") {
        throw new CmmsError("only_active_scoped_annual_time_plan_supported");
      }
      const assets: { id: number; name: string }[] = [];
      for (const a of list(plan.assets)) {
        const id = positive(a.assetId), asset = await this.asset(`MX-A-${id}`);
        assets.push({ id, name: text(asset.name) });
      }
      if (!assets.length || assets.length > 3) throw new CmmsError("bounded_complete_schedule_assets_required");
      assets.sort((a, b) => a.id - b.id);
      localId = `MX-A-${assets[0].id}`;
      const before = text(plan.startDate);
      if (Date.parse(before) === Date.parse(after)) throw new CmmsError("requested_field_already_set");
      effect = { operation: request.operation, id: request.id, locationId: this.locationId, before, after, assets, snapshot: JSON.stringify(plan) };
    } else {
      if (!["reserve_parts", "consume_parts"].includes(request.operation) || request.allParts !== true) throw new CmmsError("explicit_all_parts_required");
      const { ticket, localId: machineId } = await this.ticket(request.id, true);
      localId = machineId;
      if ((this.syntheticOnly && !synthetic(text(ticket.title))) || !["OPEN", "IN_PROGRESS", "ON_HOLD"].includes(String(ticket.status))) {
        throw new CmmsError("only_active_scoped_inventory_ticket_supported");
      }
      const before = ticket.partStatus;
      if (before !== "ASSIGNED" && !(request.operation === "consume_parts" && before === "RESERVED")) throw new CmmsError("unsupported_part_stage_transition");
      const attached = list(ticket.parts).sort((a, b) => positive(a.id) - positive(b.id));
      const requested = request.parts;
      if (!attached.length || attached.length > 3 || !requested || requested.length !== attached.length
        || new Set(requested.map(p => p.id)).size !== requested.length) throw new CmmsError("complete_existing_part_set_required");
      const parts: EffectPart[] = [];
      for (const line of attached) {
        const id = positive(line.id), quantity = positive(line.quantityUsed), localPart = `MX-P-${id}`;
        if (quantity > 20 || line.locationId !== this.locationId || !requested.some(p => p.id === id && p.quantity === quantity)) {
          throw new CmmsError("exact_full_part_quantities_and_location_required");
        }
        const mapped = await this.mapping("part", localPart), part = row((await this.client.request(`/parts/${id}`)).part);
        const local = await this.db.get({ sqlite: "SELECT spec FROM parts WHERE id=?", postgres: "SELECT spec FROM parts WHERE id=$1" }, [localPart]);
        const classification = JSON.stringify([part.name, withoutDemoDisclaimer(part.description),
          part.partTypes, part.extraFields, withoutDemoDisclaimer(local?.spec)]);
        if (part.id !== id || part.name !== mapped.name || line.name !== mapped.name || (this.syntheticOnly && !synthetic(mapped.name))
          || /critical|safety|lockout|hazard|सुरक्षा|गंभीर/iu.test(classification)) throw new CmmsError("critical_or_non_demo_part_blocked");
        const locations = list(part.locations);
        if (locations.length !== 1 || locations[0].locationId !== this.locationId) throw new CmmsError("single_scoped_stock_location_required");
        const { onHand, available, reserved, kitted, staged } = maintainXLocationStock(locations[0]);
        if (part.inStockQuantity !== onHand) throw new CmmsError("stock_scope_mismatch");
        const inStock = onHand;
        if (inStock < quantity || before === "ASSIGNED" && available < quantity || before === "RESERVED" && reserved < quantity) {
          throw new CmmsError("insufficient_verified_stock");
        }
        parts.push({ id, localId: localPart, name: mapped.name, quantity, available, inStock, reserved,
          stock: { semantics: "location-on-hand-v1", onHand, kitted, staged } });
      }
      effect = { operation: request.operation, id: request.id, locationId: this.locationId, before,
        after: request.operation === "reserve_parts" ? "RESERVED" : "ISSUED", parts, snapshot: JSON.stringify(ticket) };
    }
    return { name: effect.operation, machineId: localId, machineLabel: (await this.mapping("machine", localId)).name,
      issue: effectText(effect), parts: [], effect };
  }
  async executeEffect(action: Action, requestId: string, onStage?: (name: string) => void): Promise<ExecResult> {
    let release!: () => void;
    const previous = this.writeQueue;
    this.writeQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      const effect = action.effect;
      if (!effect || action.name !== effect.operation || action.issue !== effectText(effect) || action.parts.length
        || effect.locationId !== this.locationId) throw new CmmsError("invalid_effect_action");
      const marker = `chaukas-effect-${sha256Hex(`${this.organizationId}:${this.locationId}:${requestId}`)}`;
      const payload = JSON.stringify(action);
      const existing = await this.operation(marker);
      if (existing) {
        if (existing.payload !== payload) throw new CmmsError("idempotency_conflict");
        return this.reconcileOperation(marker);
      }
      if (await this.conflictingRequest(requestId, marker)) throw new CmmsError("idempotency_conflict");
      const fresh = await this.prepareEffect(effectRequest(effect));
      if (JSON.stringify(fresh) !== payload) throw new CmmsError("effect_changed_repropose");
      const resource = effect.operation === "update_pm_schedule" ? -effect.id : effect.id;
      const inserted = await this.claim(action, marker, requestId, resource);
      if (!inserted) return this.reconcileOperation(marker);
      let received = false;
      let dispatched = false;
      try {
        const locked = await this.prepareEffect(effectRequest(effect));
        if (JSON.stringify(locked) !== payload) {
          await this.setState(marker, "failed", "effect_changed_repropose");
          throw new CmmsError("effect_changed_repropose");
        }
        onStage?.("submitting");
        dispatched = true;
        await this.client.request(effect.operation === "update_pm_schedule" ? `/maintenanceplans/${effect.id}` : `/workorders/${effect.id}/partStatus?skipWebhook=true`,
          "PATCH", effect.operation === "update_pm_schedule" ? { startDate: effect.after } : { partStatus: effect.after });
        received = true;
        onStage?.("reconciling");
        return await this.reconcileOperation(marker);
      } catch (error) {
        if (!(error instanceof CmmsError)) throw error;
        if (!dispatched) {
          await this.setState(marker, "failed", error.code);
          throw error;
        }
        if (!received && error.code === "request_rejected" && error.httpStatus && error.httpStatus < 500) {
          await this.setState(marker, "failed", error.code);
          return { ok: false, created: false, kind: "error", id: null, externalId: marker, say: `MaintainX rejected the change (HTTP ${error.httpStatus}); no retry was sent.` };
        }
        return this.reconcileOperation(marker);
      }
    } finally { release(); }
  }
  async reconcileOperation(marker: string): Promise<ExecResult> {
    const entry = await this.operation(marker);
    if (!entry) throw new CmmsError("operation_not_found");
    if (entry.state === "failed") return { ok: false, created: false, kind: "error", id: null, externalId: marker, say: "This operation was rejected. No mutation will be replayed." };
    const action: Action = JSON.parse(text(entry.payload));
    try {
      if (action.effect) {
        const effect = action.effect;
        if (effect.locationId !== this.locationId) throw new CmmsError("effect_scope_mismatch");
        if (effect.operation === "update_pm_schedule") {
          const current = row((await this.client.request(`/maintenanceplans/${effect.id}`)).maintenancePlan);
          const original = row(JSON.parse(effect.snapshot));
          // Generation timing/updatedAt can legitimately change after startDate is edited.
          for (const key of ["updatedAt", "nextWorkOrderGenerationAt", "nextScheduledWorkOrderDueDate"]) { delete current[key]; delete original[key]; }
          original.startDate = effect.after;
          if (JSON.stringify(current) !== JSON.stringify(original)) return this.unknownNote(marker);
          for (const a of effect.assets) {
            const asset = await this.asset(`MX-A-${a.id}`);
            if (asset.name !== a.name) return this.unknownNote(marker);
          }
        } else {
          const { ticket } = await this.ticket(effect.id, true);
          const original = row(JSON.parse(effect.snapshot));
          // Issuing can omit this optional computed field; retain every other ticket comparison.
          if (effect.operation === "consume_parts" && effect.after === "ISSUED"
            && original.partsAvailability === "PARTS_AVAILABLE" && !Object.hasOwn(ticket, "partsAvailability")) delete original.partsAvailability;
          for (const key of ["updatedAt", "partStatus", "parts"]) { delete original[key]; }
          const remaining = { ...ticket };
          for (const key of ["updatedAt", "partStatus", "parts"]) delete remaining[key];
          const attached = list(ticket.parts);
          if (ticket.partStatus !== effect.after || JSON.stringify(remaining) !== JSON.stringify(original)
            || attached.length !== effect.parts.length || attached.some(p => !effect.parts.some(line =>
              p.id === line.id && p.name === line.name && p.quantityUsed === line.quantity && p.locationId === effect.locationId))) return this.unknownNote(marker);
          for (const p of effect.parts) {
            const part = row((await this.client.request(`/parts/${p.id}`)).part), locations = list(part.locations);
            if (part.id !== p.id || part.name !== p.name || locations.length !== 1 || locations[0].locationId !== effect.locationId) return this.unknownNote(marker);
            const stock = maintainXLocationStock(locations[0]), reserve = effect.after === "RESERVED", alreadyReserved = effect.before === "RESERVED";
            if (Object.hasOwn(p, "stock")) {
              const saved = row(p.stock);
              if (saved.semantics !== "location-on-hand-v1") return this.unknownNote(marker);
              const baseline = maintainXLocationStock({ availableQuantity: saved.onHand,
                committedQuantities: { reserved: p.reserved, kitted: saved.kitted, staged: saved.staged } });
              if (baseline.available !== p.available || baseline.onHand !== p.inStock
                || stock.kitted !== baseline.kitted || stock.staged !== baseline.staged) return this.unknownNote(marker);
            } else {
              // Legacy ASSIGNED reserves require equal saved on-hand and no fresh kitted/staged commitments.
              if (effect.operation !== "reserve_parts" || effect.before !== "ASSIGNED" || !reserve || p.reserved !== 0
                || !Number.isSafeInteger(p.available) || p.available !== p.inStock
                || stock.kitted !== 0 || stock.staged !== 0) return this.unknownNote(marker);
            }
            if (stock.available !== p.available - (alreadyReserved ? 0 : p.quantity)
              || stock.onHand !== p.inStock - (reserve ? 0 : p.quantity) || part.inStockQuantity !== stock.onHand
              || stock.reserved !== p.reserved + (reserve ? p.quantity : alreadyReserved ? -p.quantity : 0)) return this.unknownNote(marker);
          }
        }
        await this.verified(marker, effect.id);
        return { ok: true, created: false, kind: effect.operation === "update_pm_schedule" ? "schedule_update" : "inventory_update",
          id: effect.id, ...(effect.operation !== "update_pm_schedule" ? { ticketId: effect.id } : {}),
          externalId: marker, externalStatus: "VERIFIED",
          say: effectReceiptText(effect) };
      }
      if (action.edit) {
        const edit = action.edit, { ticket } = await this.ticket(edit.ticketId);
        const value = edit.field === "assignees" ? JSON.stringify(listIds(ticket.assigneeIds)) : ticket[edit.field];
        if (ticket.assetId !== edit.observed.assetId || value !== edit.after
          || edit.field === "assignees" && (!Array.isArray(ticket.teamIds) || ticket.teamIds.length)) return this.unknownNote(marker);
        await this.verified(marker, edit.ticketId);
        return { ok: true, created: false, kind: "ticket_update", id: edit.ticketId, ticketId: edit.ticketId, externalId: marker, externalStatus: "VERIFIED", say: "The requested ticket metadata is currently verified. No write was sent." };
      }
      if (action.note) {
        const { ticket } = await this.ticket(action.note.ticketId);
        if (ticket.assetId !== action.note.observed.assetId) return this.unknownNote(marker);
        const content = `Operator-reported via Chaukas local pilot; speaker and physical work are not independently authenticated.\n${action.note.note}\n[${marker}]`;
        const matches = (await this.client.list(`/workorders/${action.note.ticketId}/comments`, "comments")).filter(c => c.content === content);
        if (matches.length !== 1) return this.unknownNote(marker);
        const id = positive(matches[0].id);
        await this.verified(marker, id);
        return { ok: true, created: false, kind: "note", id, ticketId: action.note.ticketId, externalId: marker, externalStatus: "RECORDED", say: "The exact reported note is verified. No write was sent." };
      }
      throw new CmmsError("invalid_operation_payload");
    } catch (error) {
      if (!(error instanceof CmmsError)) throw error;
      await this.db.run({
        sqlite: "UPDATE cmms_operations SET error=? WHERE marker=?", postgres: "UPDATE cmms_operations SET error=$1 WHERE marker=$2",
      }, [error.code, marker]);
      return this.unknownNote(marker);
    }
  }
  private async roster(): Promise<{ id: number; name: string }[]> {
    const users = await this.client.list("/users", "users", { onlyAssignable: "true", expand: "role" });
    return users.filter(u => u.createdAt && u.lastVisitedAt && ["ADMIN", "MEMBER", "OPERATOR"].includes(String(u.role)))
      .map(u => ({ id: positive(u.id), name: `${text(u.firstName)}${typeof u.lastName === "string" ? ` ${u.lastName}` : ""}`.trim() }));
  }
  async prepareEdit(operation: TicketEdit["operation"], ticketId: number, value: string): Promise<Action> {
    const { ticket, localId } = await this.ticket(ticketId);
    if (!["OPEN", "IN_PROGRESS", "ON_HOLD"].includes(String(ticket.status))) throw new CmmsError("terminal_ticket_requires_authorised_workflow");
    const observed = { assetId: positive(ticket.assetId), status: text(ticket.status), priority: text(ticket.priority), updatedAt: text(ticket.updatedAt) };
    const edit: TicketEdit = { operation, ticketId, field: operation === "set_ticket_status" ? "status" : "priority",
      before: operation === "set_ticket_status" ? observed.status : observed.priority, after: value, observed };
    if (operation === "set_ticket_status" && !["OPEN", "IN_PROGRESS", "ON_HOLD"].includes(value)) {
      throw new CmmsError("terminal_status_requires_approval_and_parts_review");
    }
    if (operation === "set_ticket_priority" && !PRIORITIES.includes(value)) throw new CmmsError("invalid_priority");
    if (operation === "assign_technician") {
      const selectedId = exactCmmsId(value);
      if (selectedId === null) throw new CmmsError("exact_technician_id_required");
      if (!Array.isArray(ticket.teamIds) || ticket.teamIds.length) throw new CmmsError("team_assignment_requires_authorised_workflow");
      const ids = listIds(ticket.assigneeIds);
      const roster = await this.roster(), selected = roster.find(u => u.id === selectedId);
      if (!selected || ids.some(id => !roster.some(u => u.id === id))) throw new CmmsError("assignee_not_active_assignable");
      const user = row((await this.client.request(`/users/${selectedId}`)).user);
      if (user.id !== selectedId || user.removedFromOrganization !== false) throw new CmmsError("assignee_not_active_assignable");
      edit.field = "assignees";
      edit.before = JSON.stringify(ids);
      edit.after = JSON.stringify([...new Set([...ids, selectedId])].sort((a, b) => a - b));
      edit.roster = roster.filter(u => ids.includes(u.id) || u.id === selectedId);
      edit.technicianId = selectedId;
    }
    if (edit.before === edit.after) throw new CmmsError("requested_field_already_set");
    return { name: operation, machineId: localId, machineLabel: (await this.mapping("machine", localId)).name, issue: editText(edit), parts: [], edit };
  }
  async executeEdit(action: Action, requestId: string, onStage?: (name: string) => void): Promise<ExecResult> {
    let release!: () => void;
    const previous = this.writeQueue;
    this.writeQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await this.executeEditInner(action, requestId, onStage); }
    finally { release(); }
  }
  private async executeEditInner(action: Action, requestId: string, onStage?: (name: string) => void): Promise<ExecResult> {
    const edit = action.edit;
    if (!edit || action.name !== edit.operation || action.parts.length || action.machineId !== `MX-A-${edit.observed.assetId}`
      || action.issue !== editText(edit)) throw new CmmsError("invalid_edit_action");
    const marker = `chaukas-edit-${sha256Hex(`${this.organizationId}:${this.locationId}:${requestId}`)}`;
    const payload = JSON.stringify(action);
    const existing = await this.operation(marker);
    if (existing && existing.payload !== payload) throw new CmmsError("idempotency_conflict");
    const currentValue = (ticket: Record<string, unknown>) => edit.field === "assignees"
      ? JSON.stringify(listIds(ticket.assigneeIds)) : text(ticket[edit.field]);
    const verified = (): ExecResult => ({ ok: true, created: false, kind: "ticket_update", id: edit.ticketId, ticketId: edit.ticketId,
      externalId: marker, externalStatus: "VERIFIED", say: `Ticket ${spokenDigits(String(edit.ticketId))}: ${editText(edit)}. Verified as CMMS metadata only, not physical work or engineer approval.` });
    const reconcile = async (): Promise<ExecResult> => {
      const { ticket } = await this.ticket(edit.ticketId);
      if (ticket.assetId !== edit.observed.assetId || currentValue(ticket) !== edit.after
        || edit.field === "assignees" && (!Array.isArray(ticket.teamIds) || ticket.teamIds.length)) return this.unknownNote(marker);
      await this.verified(marker, edit.ticketId);
      return verified();
    };
    if (existing) {
      if (existing.state === "failed") return { ok: false, created: false, kind: "error", id: null, externalId: marker,
        say: "This ticket change was rejected before a verified outcome. Resolve it in the authorised CMMS; no retry will be sent." };
      onStage?.("reconciling");
      try { return await reconcile(); }
      catch (error) { if (!(error instanceof CmmsError)) throw error; return this.unknownNote(marker); }
    }
    const fresh = await this.prepareEdit(edit.operation, edit.ticketId, edit.field === "assignees" ? String(edit.technicianId) : edit.after);
    if (JSON.stringify(fresh) !== payload || action.machineLabel !== (await this.mapping("machine", action.machineId)).name) throw new CmmsError("ticket_changed_repropose");
    const inserted = await this.claim(action, marker, requestId, edit.ticketId);
    if (!inserted) return this.reconcileOperation(marker);
    const body = edit.field === "assignees"
      ? { assignees: listIds(JSON.parse(edit.after)).map(id => ({ type: "USER", id })) }
      : { [edit.field]: edit.after };
    let responseReceived = false;
    let dispatched = false;
    try {
      const locked = await this.prepareEdit(edit.operation, edit.ticketId, edit.field === "assignees" ? String(edit.technicianId) : edit.after);
      if (JSON.stringify(locked) !== payload) {
        await this.setState(marker, "failed", "ticket_changed_repropose");
        throw new CmmsError("ticket_changed_repropose");
      }
      onStage?.("submitting");
      dispatched = true;
      await this.client.request(`/workorders/${edit.ticketId}${edit.field === "status" ? "/status" : ""}?skipWebhook=true`, "PATCH", body);
      responseReceived = true;
      onStage?.("reconciling");
      return await reconcile();
    } catch (error) {
      if (!(error instanceof CmmsError)) throw error;
      if (!dispatched) {
        await this.setState(marker, "failed", error.code);
        throw error;
      }
      await this.setState(marker, !responseReceived && error.code === "request_rejected" && error.httpStatus && error.httpStatus < 500 ? "failed" : "unknown", error.code);
      if (!responseReceived && error.code === "request_rejected" && error.httpStatus && error.httpStatus < 500) return {
        ok: false, created: false, kind: "error", id: null, externalId: marker, say: `MaintainX rejected the ticket change (HTTP ${error.httpStatus}); no retry was sent.` };
      try { return await reconcile(); }
      catch (readError) { if (!(readError instanceof CmmsError)) throw readError; return this.unknownNote(marker); }
    }
  }
  async executeNote(action: Action, requestId: string, onStage?: (name: string) => void): Promise<ExecResult> {
    let release!: () => void;
    const previous = this.writeQueue;
    this.writeQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await this.executeNoteInner(action, requestId, onStage); }
    finally { release(); }
  }
  private async executeNoteInner(action: Action, requestId: string, onStage?: (name: string) => void): Promise<ExecResult> {
    const note = action.note;
    if (action.name !== "add_ticket_note" || !note || typeof note.note !== "string" || !note.note.trim()
      || note.note.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(note.note)
      || action.parts.length || action.issue !== note.note || action.machineId !== `MX-A-${positive(note.observed.assetId)}`
      || action.machineLabel !== (await this.mapping("machine", action.machineId)).name) throw new CmmsError("invalid_note_action");
    const marker = `chaukas-note-${sha256Hex(`${this.organizationId}:${this.locationId}:${note.ticketId}:${note.note}`)}`;
    const content = `Operator-reported via Chaukas local pilot; speaker and physical work are not independently authenticated.\n${note.note}\n[${marker}]`;
    const reconcile = async (): Promise<ExecResult | null> => {
      const { ticket } = await this.ticket(note.ticketId);
      if (ticket.assetId !== note.observed.assetId) throw new CmmsError("ticket_asset_changed");
      const comments = (await this.client.list(`/workorders/${note.ticketId}/comments`, "comments")).filter(c => c.content === content);
      if (comments.length > 1) throw new CmmsError("duplicate_note_receipts");
      if (!comments.length) return null;
      const receiptId = positive(comments[0].id);
      await this.verified(marker, receiptId);
      return { ok: true, created: false, kind: "note", id: receiptId, ticketId: note.ticketId,
        externalId: marker, externalStatus: "RECORDED", say: `Note verified on ticket ${spokenDigits(String(note.ticketId))}. This does not certify physical work or engineer approval.` };
    };
    const existing = await this.operation(marker);
    if (existing) {
      if (existing.state === "failed") return { ok: false, created: false, kind: "error", id: null, externalId: marker,
        say: `This note was previously rejected or failed before dispatch (${existing.error}). Resolve the recorded error in the authorised CMMS; it will not be posted again.` };
      onStage?.("reconciling");
      try { return await reconcile() ?? this.unknownNote(marker); }
      catch (error) {
        if (!(error instanceof CmmsError)) throw error;
        return this.unknownNote(marker);
      }
    }
    if (await this.conflictingRequest(requestId, marker)) {
      throw new CmmsError("idempotency_conflict");
    }
    if (await this.db.get({
      sqlite: "SELECT marker FROM cmms_operations WHERE ticket_id=? AND state IN ('sending','verifying','unknown')",
      postgres: "SELECT marker FROM cmms_operations WHERE ticket_id=$1 AND state IN ('sending','verifying','unknown')",
    }, [note.ticketId])) {
      throw new CmmsError("earlier_note_unresolved");
    }
    const { ticket } = await this.ticket(note.ticketId);
    for (const [k, value] of Object.entries(note.observed)) if (ticket[k] !== value) throw new CmmsError("ticket_changed_repropose");
    // The intent is durable before dispatch. Existing markers are reconciled, never replayed.
    const inserted = await this.claim(action, marker, requestId, note.ticketId);
    if (!inserted) {
      if (!await this.operation(marker)) throw new CmmsError("earlier_note_unresolved");
      return await reconcile() ?? this.unknownNote(marker);
    }
    let dispatched = false;
    let responseReceived = false;
    try {
      const previous = await reconcile();
      if (previous) return previous;
      const locked = await this.ticket(note.ticketId);
      for (const [k, value] of Object.entries(note.observed)) if (locked.ticket[k] !== value) throw new CmmsError("ticket_changed_repropose");
      onStage?.("submitting");
      dispatched = true;
      const response = await this.client.request(`/workorders/${note.ticketId}/comments?skipWebhook=true`, "POST", { content });
      responseReceived = true;
      const receiptId = positive(response.id);
      await this.db.run({
        sqlite: "UPDATE cmms_operations SET receipt_id=?,state='verifying',updated_at=? WHERE marker=?",
        postgres: "UPDATE cmms_operations SET receipt_id=$1,state='verifying',updated_at=$2 WHERE marker=$3",
      }, [receiptId, Date.now(), marker]);
      onStage?.("reconciling");
      const verified = await reconcile();
      if (!verified || verified.id !== receiptId) return this.unknownNote(marker);
      return { ...verified, created: true };
    } catch (error) {
      if (!(error instanceof CmmsError)) throw error;
      if (!dispatched || !responseReceived && error.code === "request_rejected" && error.httpStatus && error.httpStatus >= 400 && error.httpStatus < 500) {
        await this.setState(marker, "failed", error.code);
        return { ok: false, created: false, kind: "error", id: null, externalId: marker,
          say: `The note was not submitted${error.httpStatus ? ` (HTTP ${error.httpStatus})` : ""}. Resolve ${error.code}; no automatic retry will be made.` };
      }
      await this.setState(marker, "unknown", error.code);
      // Transport failures and read failures cannot justify another POST.
      try { return await reconcile() ?? this.unknownNote(marker); }
      catch (readError) {
        if (!(readError instanceof CmmsError)) throw readError;
        return this.unknownNote(marker);
      }
    }
  }
  private async unknownNote(marker: string): Promise<ExecResult> {
    await this.setState(marker, "unknown");
    return { ok: false, created: false, kind: "unknown", id: null, externalId: marker,
      say: "The CMMS change outcome is unknown. Do not resubmit. Reconcile this request in the CMMS." };
  }
}

function listIds(value: unknown): number[] {
  if (!Array.isArray(value)) throw new CmmsError("invalid_assignee_list");
  return [...new Set(value.map(positive))].sort((a, b) => a - b);
}
const synthetic = (value: string): boolean => /\b(?:synthetic|demo|fictional|software-only)\b/i.test(value);
const DEMO_DISCLAIMER = "SYNTHETIC DEMO ONLY. Fictional data for Chaukas testing; not operational or safety instructions. Compatibility with linked demo asset is fictional.";
// Only this exact free-text disclaimer is exempt; structured classifications remain untouched.
const withoutDemoDisclaimer = (value: unknown): unknown => typeof value === "string" ? value.replaceAll(DEMO_DISCLAIMER, "") : value;
function nonnegative(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new CmmsError("unknown_or_negative_stock");
  return value;
}
export function scheduleDate(value: string, spoken = false, numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new CmmsError("invalid_schedule_date");
  const iso = date.toISOString();
  if (!spoken) return `${iso.slice(0, 10)} at ${iso.slice(11) === "00:00:00.000Z" ? "midnight" : iso.slice(11).replace(/:00\.000Z$/, "").replace(/Z$/, "")} UTC`;
  return calendarNumberDate(iso, numbers.numberLanguage);
}
function effectRequest(effect: CmmsEffect): EffectRequest {
  return effect.operation === "update_pm_schedule"
    ? { operation: effect.operation, id: effect.id, locationId: effect.locationId, value: effect.after }
    : { operation: effect.operation, id: effect.id, locationId: effect.locationId, allParts: true,
        parts: effect.parts.map(p => ({ id: p.id, quantity: p.quantity })) };
}
export function editText(edit: TicketEdit, numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  if (edit.field !== "assignees") return `Change ${edit.field} from ${edit.before} to ${edit.after}`;
  const roster = edit.roster ?? [];
  const names = (value: string) => listIds(JSON.parse(value)).map(id => {
    const user = roster.find(u => u.id === id);
    if (!user) throw new CmmsError("invalid_assignee_readback");
    return `${user.name}, user ID ${spokenDigits(String(user.id), numbers.identifierLanguage)}`;
  }).join("; ") || "none";
  return `Change complete user assignee list from ${names(edit.before)} to ${names(edit.after)}; no teams are removed. Assignment does not authenticate the requesting speaker or grant engineer authority`;
}
