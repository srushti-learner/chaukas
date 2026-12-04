import { randomUUID } from "node:crypto";
import { canonical, newAction, type Action, type CanonicalAction } from "./actions.js";
import { Audit } from "./audit.js";
import type { Config } from "./config.js";
import type { CloudCmmsWriter } from "./cloudMaintainx.js";
import { parseCmmsWritePolicy, permitsSyntheticSelfReview, writeDenied, type PlantCmmsWrite, type CmmsWritePolicy } from "./cmmsWritePolicy.js";
import { exactCmmsId } from "./cmmsOperations.js";
import type { ExecResult } from "./executor.js";
import { KnowledgeError, type PlantIdentity } from "./knowledge.js";
import { PlantMemberships, lockPlant, statement, type ManagedIdentity } from "./plantMembership.js";
import { sha256Hex } from "./readback.js";
import { Tier } from "./risk.js";
import type { Storage } from "./storage.js";

interface Request {
  id: number; tenant: string; site: string; asset: string; requester: string; kind: string; payload: string;
  status: string; decided_by: string | null; version: number;
  review_mode: "independent" | "single-account-synthetic-demo" | "prototype-self-approval" | null;
}
interface Dispatch { action: string; state: string; result: string | null }
const invalid = (message = "Use the exact server preview and explicit human confirmation.") =>
  new KnowledgeError("invalid_request", message);
const object = (value: unknown, keys: string[]) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
};
const text = (value: unknown, limit = 1000): string => {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u001f]/u.test(value)) throw invalid();
  return value;
};
const id = (value: unknown): number => {
  const parsed = exactCmmsId(typeof value === "number" ? String(value) : value);
  if (parsed === null || parsed > 2147483647) throw invalid("Use an exact positive CMMS ID.");
  return parsed;
};
const key = (requestId: number) => `plant-cmms-${requestId}`;
const digest = (action: Action) => sha256Hex(JSON.stringify(canonical(action)));

/** Confirmation is fresh and action-bound, never persisted as authority to replay a write. */
export class PlantCmmsWrites {
  readonly policy: CmmsWritePolicy;
  constructor(readonly cfg: Config, readonly db: Storage, readonly members: PlantMemberships,
    readonly writer: (identity: () => Promise<PlantIdentity>) => CloudCmmsWriter) {
    this.policy = parseCmmsWritePolicy(cfg.plantCmmsWritePolicy);
  }
  async authorize(current: () => Promise<PlantIdentity>, operation?: string) {
    if (!this.cfg.maintainxWritesEnabled || !this.cfg.plantDemoEnabled || this.cfg.cmmsProvider !== "maintainx") throw writeDenied();
    const actor = await this.members.require(await current(), "cmms:write");
    const root = await this.db.get<{ version: string }>(statement("SELECT version FROM cloud_policy WHERE singleton=1",
      "SELECT version FROM cloud_policy WHERE singleton=1"));
    if (root?.version !== this.policy.rootPolicySha256 || actor.plantVersion !== this.policy.plantVersion
      || actor.tenant !== this.policy.tenant || actor.site !== this.policy.site
      || this.cfg.maintainxOrganizationId !== this.policy.organizationId || this.cfg.maintainxLocationId !== this.policy.locationId
      || operation && !this.policy.operations.includes(operation as PlantCmmsWrite)) throw writeDenied();
    return actor;
  }
  async status(current: () => Promise<PlantIdentity>) {
    const actor = await this.authorize(current);
    const normalSelfApprovalEnabled = this.normalSelfApprovalEnabled();
    return { enabled: true, mode: this.policy.syntheticOnly ? "synthetic" : "normal", syntheticOnly: this.policy.syntheticOnly,
      internalRequestsRequireIndependentApproval: !normalSelfApprovalEnabled, normalSelfApprovalEnabled,
      singleAccountSyntheticDemo: this.policy.demoSelfReviewSubject === actor.subject, operations: this.policy.operations };
  }
  private normalSelfApprovalEnabled() {
    return this.policy.version === 2 && this.policy.allowSelfApproval === true
      && this.cfg.plantPrototypeSelfApprovalEnabled;
  }
  private async permitsSelfReview(actor: ManagedIdentity, row: Request, db: Storage) {
    return this.normalSelfApprovalEnabled() && row.review_mode === "prototype-self-approval"
      || await permitsSyntheticSelfReview(this.cfg, db, actor, row);
  }
  async prepare(current: () => Promise<PlantIdentity>, input: unknown) {
    const body = object(input, ["operation", "ticketId", "scheduleId", "value", "allParts", "parts"]);
    const operation = text(body.operation);
    await this.authorize(current, operation);
    const writer = this.writer(current);
    let action: Action;
    if (operation === "add_ticket_note") action = await writer.prepareNote(id(body.ticketId), text(body.value));
    else if (operation === "set_ticket_status" || operation === "set_ticket_priority" || operation === "assign_technician") {
      action = await writer.prepareEdit(operation, id(body.ticketId), text(body.value));
    } else if (operation === "update_pm_schedule") {
      action = await writer.prepareEffect({ operation, id: id(body.scheduleId), locationId: this.policy.locationId, value: text(body.value) });
    } else if (operation === "reserve_parts" || operation === "consume_parts") {
      if (body.allParts !== true || !Array.isArray(body.parts) || !body.parts.length || body.parts.length > 3) throw invalid("Confirm ALL attached parts and their exact quantities.");
      const parts = body.parts.map(value => {
        const part = object(value, ["id", "quantity"]);
        return { id: id(part.id), quantity: id(part.quantity) };
      });
      action = await writer.prepareEffect({ operation, id: id(body.ticketId), locationId: this.policy.locationId, allParts: true, parts });
    } else throw invalid("Select an enabled CMMS change. Work orders are submitted only from approved internal requests.");
    await this.authorize(current, operation);
    return { input: body, digest: digest(action), preview: action, message: "Preview only; nothing changed. An authorized engineer must explicitly confirm this exact vendor change." };
  }
  async edit(current: () => Promise<PlantIdentity>, input: unknown) {
    const body = object(input, ["input", "digest", "confirmed"]);
    if (body.confirmed !== true) throw invalid();
    const preview = await this.prepare(current, body.input);
    if (body.digest !== preview.digest) throw new KnowledgeError("conflict", "CMMS changed. Read the fresh preview before confirming.", 409);
    const actor = await this.authorize(current, preview.preview.name);
    const result = await this.writer(current).execute(preview.preview,
      { idemKey: sha256Hex(`${actor.subject}:${actor.membershipVersion}:${preview.digest}`), user: actor.subject, tier: Tier.WRITE });
    await new Audit(this.db).log(randomUUID(), "plant_cmms_edit", { actor: actor.subject, operation: preview.preview.name,
      marker: result.externalId, ok: result.ok, kind: result.kind, receipt: result.id });
    await this.authorize(current, preview.preview.name);
    return result;
  }
  async reconcileEdit(current: () => Promise<PlantIdentity>, input: unknown) {
    const body = object(input, ["operationId"]);
    await this.authorize(current);
    if (typeof body.operationId !== "string" || !/^chaukas-(?:note|edit|effect)-[a-f0-9]{64}$/.test(body.operationId)) throw invalid("Use an exact recorded CMMS operation ID.");
    const entry = await this.db.get<{ payload: string; request_id: string }>(statement(
      "SELECT payload,request_id FROM cmms_operations WHERE marker=?", "SELECT payload,request_id FROM cmms_operations WHERE marker=$1"), [body.operationId]);
    if (!entry) throw invalid("CMMS operation not found. Nothing was replayed.");
    const action = JSON.parse(entry.payload) as Action;
    await this.authorize(current, action.name);
    const result = await this.writer(current).reconcile(action, entry.request_id);
    await this.authorize(current, action.name);
    return result;
  }
  async operations(current: () => Promise<PlantIdentity>) {
    const actor = await this.authorize(current);
    const rows = await this.db.all<{ marker: string; payload: string; state: string; receipt_id: number | null; updated_at: number }>(statement(
      "SELECT marker,payload,state,receipt_id,updated_at FROM cmms_operations ORDER BY updated_at DESC LIMIT 200",
      "SELECT marker,payload,state,receipt_id,updated_at FROM cmms_operations ORDER BY updated_at DESC LIMIT 200"));
    const operations = rows.flatMap(row => {
      const action = JSON.parse(row.payload) as Action, asset = Number(action.machineId?.replace(/^MX-A-/, ""));
      if (!action.machineId || !actor.assets.includes(action.machineId) || !this.policy.assets.includes(asset)
        || !this.policy.operations.includes(action.name as PlantCmmsWrite)) return [];
      return [{ id: row.marker, operation: action.name, asset: action.machineId, state: row.state, receiptId: row.receipt_id,
        updatedAt: row.updated_at, ticketId: action.note?.ticketId ?? action.edit?.ticketId
          ?? (action.effect?.operation !== "update_pm_schedule" ? action.effect?.id : null) }];
    }).slice(0, 50);
    await this.authorize(current);
    return { operations, message: "Recorded CMMS outcomes, not physical-work verification. Reconcile never replays a mutation." };
  }
  private async approved(current: () => Promise<PlantIdentity>, requestId: number, db = this.db) {
    const actor = await this.authorize(current);
    const row = await db.get<Request>(statement("SELECT * FROM plant_requests WHERE id=?", "SELECT * FROM plant_requests WHERE id=$1"), [id(requestId)]);
    if (!row || row.tenant !== actor.tenant || row.site !== actor.site || !actor.assets.includes(row.asset)
      || !this.policy.assets.includes(Number(row.asset.replace(/^MX-A-/, "")))) throw writeDenied();
    if (row.status !== "approved" || !row.decided_by || row.decided_by === row.requester
      && !await this.permitsSelfReview(actor, row, db)) {
      throw new KnowledgeError("independent_approval_required", "A different engineer must first approve this internal request.", 409);
    }
    const reviewer = await db.get(statement(
      "SELECT m.id FROM plant_members m JOIN plant_admissions a ON a.email=m.email WHERE m.tenant=? AND m.site=? AND m.subject=? AND m.enabled=1 AND (m.role='engineer' OR (m.role='admin' AND m.engineer=1)) AND a.state='granted' AND a.desired_version=a.applied_version AND a.mutation_token IS NULL",
      "SELECT m.id FROM plant_members m JOIN plant_admissions a ON a.email=m.email WHERE m.tenant=$1 AND m.site=$2 AND m.subject=$3 AND m.enabled=1 AND (m.role='engineer' OR (m.role='admin' AND m.engineer=1)) AND a.state='granted' AND a.desired_version=a.applied_version AND a.mutation_token IS NULL"),
    [actor.tenant, actor.site, row.decided_by]);
    if (!reviewer) throw writeDenied("The approving engineer no longer has current admitted engineer authority.");
    const value = JSON.parse(row.payload) as CanonicalAction;
    if (!["report_breakdown", "request_part", "request_lockout"].includes(row.kind)
      || Object.keys(value).length !== 4 || Object.keys(value).some(key => !["name", "machine_id", "issue", "parts"].includes(key))
      || value.name !== row.kind || value.machine_id !== row.asset || typeof value.issue !== "string"
      || value.issue.length > 2000 || !Array.isArray(value.parts) || value.parts.length > 50
      || value.parts.some(part => !Array.isArray(part) || part.length !== 2 || !actor.parts?.includes(part[0])
        || !Number.isSafeInteger(part[1]) || part[1] < 1 || part[1] > 1_000_000)) throw writeDenied();
    const asset = await db.get<{ name: string }>(statement("SELECT name FROM machines WHERE id=?", "SELECT name FROM machines WHERE id=$1"), [row.asset]);
    if (!asset) throw writeDenied();
    if (this.policy.syntheticOnly && !/\b(?:synthetic|demo|fictional|software-only)\b/i.test(value.issue)) {
      throw writeDenied("Initial work-order creation requires an explicitly synthetic request, not a real maintenance report.");
    }
    const action = newAction("create_work_order", { machineId: row.asset, machineLabel: asset.name,
      issue: `${this.policy.syntheticOnly ? "[SYNTHETIC DEMO] " : ""}Internal request ${row.id} (${row.kind}). Reported issue: ${value.issue}\n`
        + `Requested parts (not reserved or issued): ${JSON.stringify(value.parts)}.\n`
        + "Internal approval authorizes this record only, not physical clearance, work completion or lockout execution." });
    await this.authorize(current, action.name);
    return { row, action, actor };
  }
  private async dispatch(requestId: number, db = this.db) {
    return db.get<Dispatch>(statement("SELECT action,state,result FROM plant_cmms_dispatch WHERE request_id=?",
      "SELECT action,state,result FROM plant_cmms_dispatch WHERE request_id=$1"), [requestId]);
  }
  async preview(current: () => Promise<PlantIdentity>, requestId: number) {
    const { row, action } = await this.approved(current, requestId);
    if (await this.dispatch(requestId)) throw new KnowledgeError("conflict", "Dispatch already recorded. Reconcile only; do not submit again.", 409);
    const fresh = await this.writer(async () => (await this.approved(current, requestId)).actor).prepareWorkOrder(action);
    await this.authorize(current, action.name);
    return { requestId, version: row.version, digest: sha256Hex(`${requestId}:${row.version}:${digest(fresh)}`),
      preview: fresh, message: `${row.review_mode === "prototype-self-approval" ? "Prototype self-approval; not independent review. "
        : row.decided_by === row.requester ? "Single-account synthetic demo; not independent review. " : ""}Internal approval is not vendor submission. Confirm this exact change to dispatch once; no physical work is certified.` };
  }
  private async save(requestId: number, result: ExecResult) {
    await this.db.transaction(async tx => {
      const state = result.ok ? "verified" : result.kind === "error" || result.kind === "unsupported" ? "failed" : "unknown";
      await tx.run(statement("UPDATE plant_cmms_dispatch SET state=?,result=?,updated_at=? WHERE request_id=?",
        "UPDATE plant_cmms_dispatch SET state=$1,result=$2,updated_at=$3 WHERE request_id=$4"),
      [state, JSON.stringify(result), Date.now() / 1000, requestId]);
      if (result.ok && result.kind === "work_order" && typeof result.id === "number") {
        await tx.run(statement("UPDATE plant_requests SET vendor_ticket_id=? WHERE id=? AND status='approved'",
          "UPDATE plant_requests SET vendor_ticket_id=$1 WHERE id=$2 AND status='approved'"), [result.id, requestId]);
      }
      await new Audit(tx).log(randomUUID(), "plant_cmms_result", { request: requestId, state, receipt: result.id, marker: result.externalId });
    });
  }
  async submit(current: () => Promise<PlantIdentity>, requestId: number, input: unknown) {
    const body = object(input, ["digest", "confirmed"]);
    if (body.confirmed !== true) throw invalid();
    if (await this.dispatch(requestId)) return this.reconcile(current, requestId);
    const preview = await this.preview(current, requestId);
    if (body.digest !== preview.digest) throw new KnowledgeError("conflict", "Submission preview changed; refresh and confirm again.", 409);
    const { row, actor } = await this.approved(current, requestId);
    const claimed = await this.db.transaction(async tx => {
      await lockPlant(tx, actor.tenant, actor.site);
      await this.members.require(actor, "cmms:write", tx);
      const latest = await tx.get<Request>(statement("SELECT * FROM plant_requests WHERE id=?", "SELECT * FROM plant_requests WHERE id=$1"), [requestId]);
      if (!latest || latest.version !== row.version || latest.payload !== row.payload || latest.status !== "approved") throw writeDenied();
      if (latest.requester === latest.decided_by && !await this.permitsSelfReview(actor, latest, tx)) throw writeDenied();
      const inserted = await tx.run(statement(
        "INSERT INTO plant_cmms_dispatch(request_id,action,actor,policy_hash,state,created_at,updated_at) VALUES(?,?,?,?,'dispatching',?,?) ON CONFLICT(request_id) DO NOTHING",
        "INSERT INTO plant_cmms_dispatch(request_id,action,actor,policy_hash,state,created_at,updated_at) VALUES($1,$2,$3,$4,'dispatching',$5,$6) ON CONFLICT(request_id) DO NOTHING"),
      [requestId, JSON.stringify(preview.preview), actor.subject, sha256Hex(this.cfg.plantCmmsWritePolicy), Date.now() / 1000, Date.now() / 1000]);
      return inserted.changes === 1;
    });
    if (!claimed) return this.reconcile(current, requestId);
    let result: ExecResult;
    try {
      await this.approved(current, requestId);
      result = await this.writer(async () => (await this.approved(current, requestId)).actor)
        .execute(preview.preview, { idemKey: key(requestId), user: actor.subject, tier: Tier.WRITE });
    } catch (error) {
      result = { ok: false, created: false, kind: "unknown", id: null,
        say: "No verified CMMS outcome. Dispatch may have started; reconcile only. No automatic retry." };
      await this.save(requestId, result);
      if (error instanceof KnowledgeError) throw error;
      throw new KnowledgeError("cmms_outcome_unknown", result.say, 503);
    }
    await this.save(requestId, result);
    await this.authorize(current);
    return result;
  }
  async reconcile(current: () => Promise<PlantIdentity>, requestId: number) {
    const { action } = await this.approved(current, requestId);
    const entry = await this.dispatch(requestId);
    if (!entry) throw new KnowledgeError("not_dispatched", "No dispatch is recorded. Nothing was replayed.", 409);
    const stored = JSON.parse(entry.action) as Action;
    if (digest(stored) !== digest(action)) throw writeDenied();
    let result: ExecResult;
    try { result = await this.writer(async () => (await this.approved(current, requestId)).actor).reconcile(stored, key(requestId)); }
    catch {
      result = { ok: false, created: false, kind: "unknown", id: null,
        say: "Reconciliation could not verify the outcome. Do not resubmit. An operator must inspect the durable ledger." };
    }
    await this.save(requestId, result);
    await this.authorize(current);
    return result;
  }
}
