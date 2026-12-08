import { randomUUID } from "node:crypto";
import { canonical, type Action } from "./actions.js";
import { Audit } from "./audit.js";
import { KnowledgeError, type PlantIdentity } from "./knowledge.js";
import type { OperationalExecutor, ExecResult } from "./executor.js";
import type { Storage } from "./storage.js";
import { PlantMemberships, hasPlantPermission, lockPlant, statement } from "./plantMembership.js";
import { PLANT_CMMS_WRITES, permitsSyntheticSelfReview } from "./cmmsWritePolicy.js";
import type { CloudCmmsWriter } from "./cloudMaintainx.js";
import type { Config } from "./config.js";
import { parseInvestigationReport, type InvestigationReport } from "./investigation.js";

interface RequestRow {
  id: number; tenant: string; site: string; asset: string; requester: string; kind: string; payload: string; idem_key: string;
  status: "pending" | "approved" | "rejected"; reason: string | null; decided_by: string | null;
  created_at: number; decided_at: number | null; version: number; notice_sent_at: number | null; vendor_ticket_id: number | null;
  review_mode: "independent" | "single-account-synthetic-demo" | "prototype-self-approval" | null;
  work_order_id: number | null;
}
export interface PlantWorkflowOptions {
  /** Approving a breakdown request opens a work order in the local demo CMMS; never set for a vendor CMMS. */
  localWorkOrders?: boolean;
}
export interface PlantRequestNotice { id: number; asset: string; status: "approved" | "rejected"; reason: string; decidedBy: string;
  reviewMode?: NonNullable<RequestRow["review_mode"]> }
export interface InternalRequestFilter {
  reviewer: "any" | "self";
  asset?: string;
  since?: number;
  until?: number;
}
export interface InternalRequestRead {
  requests: Pick<RequestRow, "id" | "asset" | "status" | "decided_by" | "created_at" | "decided_at">[];
  truncated: boolean;
  attributionIncomplete: boolean;
}
const reviewMode = (row: RequestRow) => row.review_mode
  ?? (row.decided_by === row.requester ? "single-account-synthetic-demo" : "independent");
const invalid = () => new KnowledgeError("invalid_request", "Use a scoped confirmed internal request, not a CMMS mutation.");
const requestKinds = ["report_breakdown", "request_part", "request_lockout"];
function permittedAction(identity: PlantIdentity, action: Action): void {
  if (!requestKinds.includes(action.name) || action.note || action.edit || action.effect || !action.machineId
    || !identity.assets.includes(action.machineId) || typeof action.issue !== "string" || action.issue.length > 2000
    || action.parts.length > 50 || action.parts.some(part => !identity.parts?.includes(part.partId)
      || !Number.isSafeInteger(part.qty) || part.qty < 1 || part.qty > 1_000_000)) throw invalid();
  if (action.name === "request_part" && !action.parts.length) throw invalid();
}
function rowView(row: RequestRow) {
  return { id: Number(row.id), kind: row.kind, asset: row.asset, requester: row.requester,
    status: row.status, reason: row.reason, decided_by: row.decided_by, created_at: row.created_at,
    decided_at: row.decided_at, payload: JSON.parse(row.payload) as unknown, version: row.version,
    notice_status: row.status === "pending" ? null : row.notice_sent_at ? "sent_to_voice" : "unannounced",
    vendor_ticket_id: row.vendor_ticket_id, work_order_id: row.work_order_id === null || row.work_order_id === undefined ? null : Number(row.work_order_id) };
}
function visibleParts(row: RequestRow, identity: PlantIdentity): boolean {
  const payload = JSON.parse(row.payload) as { parts: [string, number][] };
  return payload.parts.every(([id]) => identity.parts?.includes(id));
}
export class PlantWorkflow {
  constructor(readonly db: Storage, readonly members: PlantMemberships, readonly cfg?: Config,
    readonly options: PlantWorkflowOptions = {}) {}
  private async investigation(id: number): Promise<InvestigationReport | null> {
    const stored = await this.db.get<{ report: string }>(statement(
      "SELECT report FROM plant_investigations WHERE request_id=?", "SELECT report FROM plant_investigations WHERE request_id=$1"), [id]);
    if (!stored) return null;
    try { return parseInvestigationReport(JSON.parse(stored.report)); } catch { return null; }
  }
  /** Links the requester's own fault discussion to their new breakdown request; a request keeps its first report. */
  async attachInvestigation(identity: PlantIdentity, id: number, report: InvestigationReport): Promise<void> {
    if (!Number.isSafeInteger(id) || id < 1 || parseInvestigationReport(report) !== report) throw invalid();
    await this.db.transaction(async tx => {
      await lockPlant(tx, identity.tenant, identity.site);
      const actor = await this.members.require(identity, "requests:create", tx);
      const row = await tx.get<RequestRow>(statement("SELECT * FROM plant_requests WHERE id=?", "SELECT * FROM plant_requests WHERE id=$1"), [id]);
      if (!row || row.tenant !== actor.tenant || row.site !== actor.site || row.requester !== actor.subject
        || !actor.assets.includes(row.asset) || row.kind !== "report_breakdown" || row.status !== "pending") throw invalid();
      const inserted = await tx.run(statement(
        "INSERT INTO plant_investigations(request_id,report,created_at) VALUES(?,?,?) ON CONFLICT(request_id) DO NOTHING",
        "INSERT INTO plant_investigations(request_id,report,created_at) VALUES($1,$2,$3) ON CONFLICT(request_id) DO NOTHING"),
      [id, JSON.stringify(report), Date.now() / 1000]);
      if (inserted.changes) await new Audit(tx).log(randomUUID(), "plant_investigation_recorded", {
        request: id, requester: actor.subject, guidance: report.guidance.length });
    });
  }
  private prototypeSelfApprovalEnabled(): boolean {
    return this.cfg?.deploymentMode === "cloud-run" && this.cfg.plantDemoEnabled
      && this.cfg.plantPrototypeSelfApprovalEnabled === true;
  }
  async list(identity: PlantIdentity, status = "all", filter?: InternalRequestFilter) {
    const actor = await this.members.require(identity);
    const prototypeSelfApprovalEnabled = this.prototypeSelfApprovalEnabled() && hasPlantPermission(actor, "requests:review");
    if (!["pending", "approved", "rejected", "decided", "all"].includes(status)) throw invalid();
    if (filter && (!["any", "self"].includes(filter.reviewer)
      || filter.asset !== undefined && !actor.assets.includes(filter.asset)
      || filter.reviewer === "self" && ["pending", "all"].includes(status)
      || [filter.since, filter.until].some(value => value !== undefined && (!Number.isFinite(value) || value < 0))
      || filter.since !== undefined && filter.until !== undefined && filter.since > filter.until)) throw invalid();
    if (!actor.assets.length) return { requests: [], prototypeSelfApprovalEnabled, truncated: false, attributionIncomplete: false };
    const params: (string | number)[] = [actor.tenant, actor.site, ...actor.assets];
    let sqliteWhere = `tenant=? AND site=? AND asset IN (${actor.assets.map(() => "?").join(",")})`;
    let postgresWhere = `tenant=$1 AND site=$2 AND asset IN (${actor.assets.map((_, i) => `$${i + 3}`).join(",")})`;
    if (filter?.asset !== undefined) {
      params.push(filter.asset); sqliteWhere += " AND asset=?"; postgresWhere += ` AND asset=$${params.length}`;
    }
    if (!hasPlantPermission(actor, "requests:review")) {
      params.push(actor.subject); sqliteWhere += " AND requester=?"; postgresWhere += ` AND requester=$${params.length}`;
    }
    if (status !== "all") {
      params.push(status === "decided" ? "pending" : status);
      sqliteWhere += status === "decided" ? " AND status<>?" : " AND status=?";
      postgresWhere += ` AND status${status === "decided" ? "<>" : "="}$${params.length}`;
    }
    if (filter?.reviewer === "self") {
      params.push(actor.subject); sqliteWhere += " AND (decided_by=? OR decided_by IS NULL)";
      postgresWhere += ` AND (decided_by=$${params.length} OR decided_by IS NULL)`;
    }
    const event = status === "pending" || status === "all" ? "created_at" : "decided_at";
    for (const [bound, operator] of [[filter?.since, ">="], [filter?.until, "<="]] as const) if (bound !== undefined) {
      params.push(bound);
      sqliteWhere += ` AND (${event}${operator}? OR ${event} IS NULL)`;
      postgresWhere += ` AND (${event}${operator}$${params.length} OR ${event} IS NULL)`;
    }
    const rows = await this.db.all<RequestRow>(statement(
      `SELECT * FROM plant_requests WHERE ${sqliteWhere} ORDER BY id DESC LIMIT 1000`,
      `SELECT * FROM plant_requests WHERE ${postgresWhere} ORDER BY id DESC LIMIT 1000`), params);
    const visible = rows.filter(row => visibleParts(row, actor));
    const attributionIncomplete = visible.some(row => filter?.reviewer === "self" && !row.decided_by
      || (filter?.since !== undefined || filter?.until !== undefined) && row[event] === null);
    const matching = visible.filter(row => (!filter || filter.reviewer !== "self" || row.decided_by === actor.subject)
      && (filter?.since === undefined || row[event] !== null && row[event]! >= filter.since)
      && (filter?.until === undefined || row[event] !== null && row[event]! <= filter.until));
    const requests = [];
    for (const row of matching.slice(0, 200)) {
      const dispatch = await this.db.get<{ state: string; result: string | null }>(statement(
        "SELECT state,result FROM plant_cmms_dispatch WHERE request_id=?", "SELECT state,result FROM plant_cmms_dispatch WHERE request_id=$1"), [row.id]);
      const demoSelfReview = row.status === "pending" && await permitsSyntheticSelfReview(this.cfg, this.db, actor, row);
      const reviewer = row.status === "pending" && hasPlantPermission(actor, "requests:review"), own = row.requester === actor.subject;
      const prototypeSelfApproval = reviewer && own && prototypeSelfApprovalEnabled;
      const workOrderOnApproval = !!this.options.localWorkOrders && row.kind === "report_breakdown";
      requests.push({ ...rowView(row),
        investigation: row.kind === "report_breakdown" ? await this.investigation(Number(row.id)) : null,
        workOrderOnApproval,
        demoSelfReviewEligible: demoSelfReview,
        prototypeSelfApprovalEligible: prototypeSelfApproval,
        decisionEligibility: { approve: reviewer && (!own || demoSelfReview || prototypeSelfApproval), reject: reviewer && !own,
          message: !reviewer ? "No pending decision is available for your current role."
            : own ? prototypeSelfApproval ? "Prototype self-approval only; not independent review. A different engineer must reject this request. CMMS and Enterprise permissions are unchanged."
              : demoSelfReview ? "Operator-pinned self-approval only; not independent review. A different engineer must reject this request."
              : "A different authorised engineer must decide your own request. This request is not eligible for the pinned self-review exception."
              : workOrderOnApproval ? "A decision reason is required. Approval opens a work order in the local demo CMMS."
              : "A decision reason is required. Internal approval does not submit a CMMS work order." },
        reviewMode: reviewMode(row),
        cmms: dispatch ? { state: dispatch.state, receipt: dispatch.result ? JSON.parse(dispatch.result) as unknown : null } : null });
    }
    return { requests, prototypeSelfApprovalEnabled, truncated: rows.length >= 1000 || matching.length > 200, attributionIncomplete };
  }
  async readRequests(identity: PlantIdentity, status: string, filter: InternalRequestFilter): Promise<InternalRequestRead> {
    const result = await this.list(identity, status, filter);
    return { requests: result.requests.map(row => ({ id: row.id, asset: row.asset, status: row.status,
      decided_by: row.decided_by, created_at: row.created_at, decided_at: row.decided_at })),
    truncated: result.truncated, attributionIncomplete: result.attributionIncomplete };
  }
  async reviewRequest(identity: PlantIdentity, id: number) {
    const actor = await this.members.require(identity, "requests:review");
    const row = await this.db.get<RequestRow>(statement("SELECT * FROM plant_requests WHERE id=?", "SELECT * FROM plant_requests WHERE id=$1"), [id]);
    if (!row || row.tenant !== actor.tenant || row.site !== actor.site || !actor.assets.includes(row.asset)
      || !visibleParts(row, actor)) throw new KnowledgeError("forbidden", "Request is outside your current plant scope.", 403);
    if (row.status !== "pending") throw new KnowledgeError("conflict", "Review only a current pending request.", 409);
    const value = JSON.parse(row.payload) as Record<string, unknown>;
    if (Object.keys(value).length !== 4 || Object.keys(value).some(key => !["name", "machine_id", "issue", "parts"].includes(key))
      || value.name !== row.kind || !requestKinds.includes(row.kind) || value.machine_id !== row.asset
      || typeof value.issue !== "string" || value.issue.length > 2000 || !Array.isArray(value.parts) || value.parts.length > 50
      || value.parts.some(part => !Array.isArray(part) || part.length !== 2 || typeof part[0] !== "string"
        || !actor.parts?.includes(part[0]) || !Number.isSafeInteger(part[1]) || part[1] < 1 || part[1] > 1_000_000)) throw invalid();
    return { id: Number(row.id), asset: row.asset, version: Number(row.version),
      payload: { name: row.kind, machine_id: row.asset, issue: value.issue, parts: value.parts as [string, number][] } };
  }
  async create(identity: PlantIdentity, action: Action, idemKey: string): Promise<ExecResult> {
    if (!/^[a-f0-9]{20,64}$/.test(idemKey)) throw invalid();
    return this.db.transaction(async tx => {
      await lockPlant(tx, identity.tenant, identity.site);
      const actor = await this.members.require(identity, "requests:create", tx);
      permittedAction(actor, action);
      const payload = JSON.stringify(canonical(action));
      const result = await tx.run(statement(
        "INSERT INTO plant_requests(tenant,site,asset,requester,kind,payload,idem_key,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(idem_key) DO NOTHING",
        "INSERT INTO plant_requests(tenant,site,asset,requester,kind,payload,idem_key,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(idem_key) DO NOTHING"),
      [actor.tenant, actor.site, action.machineId, actor.subject, action.name, payload, idemKey, Date.now() / 1000]);
      const row = await tx.get<RequestRow>(statement("SELECT * FROM plant_requests WHERE idem_key=?", "SELECT * FROM plant_requests WHERE idem_key=$1"), [idemKey]);
      if (!row || row.requester !== actor.subject || row.tenant !== actor.tenant || row.site !== actor.site || row.payload !== payload) {
        throw new KnowledgeError("conflict", "This internal request key has already been used for different details.", 409);
      }
      if (result.changes) await new Audit(tx).log(randomUUID(), "plant_request_created", {
        request: row.id, requester: actor.subject, tenant: actor.tenant, site: actor.site, asset: action.machineId, kind: action.name });
      return { kind: "approval", ok: true, created: !!result.changes, id: Number(row.id),
        say: `Internal request ${row.id} ${result.changes ? "is pending engineer review" : `already exists (${row.status})`}. MaintainX was not changed. This is not physical clearance or job completion.` };
    });
  }
  async decide(identity: PlantIdentity, id: number, input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input) || !Number.isSafeInteger(id) || id < 1) throw invalid();
    const body = input as Record<string, unknown>;
    if (Object.keys(body).some(k => !["decision", "reason", "version"].includes(k))
      || !["approved", "rejected"].includes(String(body.decision)) || !Number.isSafeInteger(body.version)
      || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000 || /[\u0000-\u001f]/.test(body.reason)) throw invalid();
    const reason = body.reason.trim();
    const prototypePolicy = this.prototypeSelfApprovalEnabled();
    const checkPolicy = () => {
      if (prototypePolicy !== this.prototypeSelfApprovalEnabled()) {
        throw new KnowledgeError("conflict", "Review policy changed. Refresh request eligibility before deciding.", 409);
      }
    };
    return this.db.transaction(async tx => {
      await lockPlant(tx, identity.tenant, identity.site);
      const actor = await this.members.require(identity, "requests:review", tx);
      const row = await tx.get<RequestRow>(statement("SELECT * FROM plant_requests WHERE id=?", "SELECT * FROM plant_requests WHERE id=$1"), [id]);
      if (!row || row.tenant !== actor.tenant || row.site !== actor.site || !actor.assets.includes(row.asset)) throw new KnowledgeError("forbidden", "Request is outside your authorized plant/equipment.", 403);
      const payload = JSON.parse(row.payload) as { parts: [string, number][] };
      if (payload.parts.some(([part]) => !actor.parts?.includes(part))) throw new KnowledgeError("forbidden", "Request parts are outside your authorized scope.", 403);
      const demoSelfReview = row.requester === actor.subject && body.decision === "approved"
        && await permitsSyntheticSelfReview(this.cfg, tx, actor, row);
      const prototypeSelfApproval = row.requester === actor.subject && body.decision === "approved" && prototypePolicy;
      checkPolicy();
      if (row.requester === actor.subject && !demoSelfReview && !prototypeSelfApproval) throw new KnowledgeError("self_approval", "A different authorized engineer must decide your request. Only an explicitly enabled self-approval policy can be exempt.", 403);
      if (row.status !== "pending" || row.version !== body.version) throw new KnowledgeError("conflict", "Request already decided or changed. Refresh its history.", 409);
      const mode = prototypeSelfApproval ? "prototype-self-approval" : demoSelfReview ? "single-account-synthetic-demo" : "independent";
      const decided = await tx.run(statement(
        "UPDATE plant_requests SET status=?,reason=?,decided_by=?,decided_at=?,review_mode=?,version=version+1 WHERE id=? AND status='pending' AND version=?",
        "UPDATE plant_requests SET status=$1,reason=$2,decided_by=$3,decided_at=$4,review_mode=$5,version=version+1 WHERE id=$6 AND status='pending' AND version=$7"),
      [String(body.decision), reason, actor.subject, Date.now() / 1000, mode, id, row.version]);
      if (decided.changes !== 1) throw new KnowledgeError("conflict", "Request changed before the decision. Refresh its history.", 409);
      await new Audit(tx).log(randomUUID(), "plant_request_decided", {
        request: id, actor: actor.subject, tenant: actor.tenant, site: actor.site, decision: body.decision, reason,
        reviewMode: mode });
      checkPolicy();
      const workOrderId = this.options.localWorkOrders && body.decision === "approved" && row.kind === "report_breakdown"
        ? await this.openLocalWorkOrder(tx, row, actor.subject) : undefined;
      if (workOrderId !== undefined) return { id, status: body.decision, internalOnly: false, reviewMode: mode, workOrderId,
        message: `Work order ${workOrderId} created in the local demo CMMS. ${mode === "independent" ? "Independent review."
          : "Self-approval; not independent review."} No physical clearance or completion.` };
      return { id, status: body.decision, internalOnly: true, reviewMode: mode,
        message: `${prototypeSelfApproval ? "Prototype self-approval; not independent review. CMMS and Enterprise permissions are unchanged."
          : demoSelfReview ? "Operator-pinned self-approval; not independent review." : "Internal review only."} No CMMS change, physical clearance or completion.` };
    });
  }
  /** Opens (or returns the already opened) local work order for an approved breakdown request, inside its decision. */
  private async openLocalWorkOrder(tx: Storage, row: RequestRow, approver: string): Promise<number> {
    const payload = JSON.parse(row.payload) as { issue?: unknown };
    const issue = typeof payload.issue === "string" ? payload.issue : "";
    const key = `plant-request-${Number(row.id)}`;
    await tx.run(statement(
      "INSERT INTO work_orders(machine_id,issue,idem_key,created_at,created_by) VALUES(?,?,?,?,?) ON CONFLICT(idem_key) DO NOTHING",
      "INSERT INTO work_orders(machine_id,issue,idem_key,created_at,created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(idem_key) DO NOTHING"),
    [row.asset, issue, key, Date.now() / 1000, approver]);
    const order = await tx.get<{ id: number; machine_id: string }>(statement(
      "SELECT id,machine_id FROM work_orders WHERE idem_key=?", "SELECT id,machine_id FROM work_orders WHERE idem_key=$1"), [key]);
    if (!order || order.machine_id !== row.asset) throw new KnowledgeError("conflict", "The work order for this request does not match it.", 409);
    const workOrderId = Number(order.id);
    await tx.run(statement("UPDATE plant_requests SET work_order_id=? WHERE id=?", "UPDATE plant_requests SET work_order_id=$1 WHERE id=$2"),
      [workOrderId, row.id]);
    await new Audit(tx).log(randomUUID(), "plant_work_order_created", { request: Number(row.id), workOrder: workOrderId, actor: approver });
    return workOrderId;
  }
  async pendingNotices(identity: PlantIdentity, includeSent = false): Promise<PlantRequestNotice[]> {
    const actor = await this.members.require(identity);
    const filter = includeSent ? "" : " AND notice_sent_at IS NULL", order = includeSent ? "DESC" : "ASC";
    const rows = await this.db.all<RequestRow>(statement(
      `SELECT * FROM plant_requests WHERE tenant=? AND site=? AND requester=? AND status<>'pending'${filter} ORDER BY id ${order} LIMIT 200`,
      `SELECT * FROM plant_requests WHERE tenant=$1 AND site=$2 AND requester=$3 AND status<>'pending'${filter} ORDER BY id ${order} LIMIT 200`),
    [actor.tenant, actor.site, actor.subject]);
    return rows.filter(row => actor.assets.includes(row.asset) && visibleParts(row, actor)).slice(0, 5).map(row => ({
      id: Number(row.id), asset: row.asset, status: row.status as "approved" | "rejected",
      reason: row.reason ?? "", decidedBy: row.decided_by ?? "", reviewMode: reviewMode(row),
    }));
  }
  async markNoticesSent(identity: PlantIdentity, ids: number[]): Promise<void> {
    if (ids.length > 5 || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw invalid();
    await this.db.transaction(async tx => {
      await lockPlant(tx, identity.tenant, identity.site);
      const actor = await this.members.require(identity, undefined, tx);
      for (const id of ids) {
        const row = await tx.get<RequestRow>(statement("SELECT * FROM plant_requests WHERE id=?", "SELECT * FROM plant_requests WHERE id=$1"), [id]);
        if (!row || row.tenant !== actor.tenant || row.site !== actor.site || row.requester !== actor.subject || !actor.assets.includes(row.asset) || !visibleParts(row, actor)) throw invalid();
        await tx.run(statement("UPDATE plant_requests SET notice_sent_at=? WHERE id=? AND notice_sent_at IS NULL AND status<>'pending'",
          "UPDATE plant_requests SET notice_sent_at=$1 WHERE id=$2 AND notice_sent_at IS NULL AND status<>'pending'"), [Date.now() / 1000, id]);
      }
    });
  }
  executor(base: OperationalExecutor, current: () => Promise<PlantIdentity>, writer?: CloudCmmsWriter): OperationalExecutor {
    const change = (action: Action) => action.name !== "create_work_order"
      && PLANT_CMMS_WRITES.includes(action.name as typeof PLANT_CMMS_WRITES[number]);
    return {
      internalRequests: true,
      cmmsWrites: !!writer,
      stock: async id => { await this.members.require(await current()); return base.stock(id); },
      partRecordId: base.partRecordId ? id => base.partRecordId!(id) : undefined,
      machineRecordId: base.machineRecordId ? id => base.machineRecordId!(id) : undefined,
      openWorkOrders: async id => { await this.members.require(await current()); return base.openWorkOrders(id); },
      openDuplicatePartRequest: async () => { await this.members.require(await current(), "requests:create"); return null; },
      cmmsRead: base.cmmsRead ? async query => {
        await this.members.require(await current());
        return base.cmmsRead!(query);
      } : undefined,
      ...(writer ? { prepareNote: writer.prepareNote, prepareEdit: writer.prepareEdit, prepareEffect: writer.prepareEffect } : {}),
      unsupported: action => (requestKinds.includes(action.name) && !action.note && !action.edit && !action.effect) || writer && change(action)
        ? null : writer ? "Only internal requests or scoped, confirmed engineer CMMS edits are available. Nothing was changed."
          : "Only internal review requests are available. MaintainX remains read-only.",
      recordInvestigation: async (id, report) => this.attachInvestigation(await current(), id, report),
      execute: async (action, opts) => {
        if (writer && change(action)) {
          await this.members.require(await current(), "cmms:write");
          return writer.execute(action, opts);
        }
        return this.create(await current(), action, opts.idemKey);
      },
    };
  }
}
