import type { Language } from "./language.js";
import type { Out } from "./pipeline.js";

export type WorkStage = "processing" | "resolving" | "verifying_speech" | "fetching_live_data"
  | "retrieving_documents" | "generating_answer" | "awaiting_playback" | "awaiting_confirmation"
  | "needs_input" | "submitting" | "reconciling" | "recorded_for_review" | "success" | "error" | "unknown" | "cancelled";
export interface WorkUpdate {
  type: "work_status"; request_id: string; turn_id: string; sequence: number;
  stage: WorkStage; elapsed_ms: number; timestamp: string;
}
export interface WorkItem {
  requestId: string; turnId: string; action: string; started: number; stage: WorkStage; pinned: boolean;
}
export const SLOW_PROGRESS_MS = 6000;
export const PROGRESS_COOLDOWN_MS = 30000;
export const PROGRESS_TEXT: Record<Language, string> = {
  en: "One moment, this is taking a little longer.",
  hi: "बस एक पल, जवाब आने में थोड़ा समय लग रहा है।",
  mr: "एक क्षण, उत्तर यायला थोडा वेळ लागत आहे.",
  bn: "একটু অপেক্ষা করুন, উত্তর আসতে কিছুটা সময় লাগছে।",
  ta: "ஒரு நிமிடம், பதில் வரச் சிறிது நேரமாகிறது.",
  te: "ఒక్క క్షణం, సమాధానం రావడానికి కొంచెం సమయం పడుతోంది.",
};
// Fixed wording can be prewarmed without retaining live data or announcing an outdated stage.
export const progressText = (_stage: WorkStage, language: Language) => PROGRESS_TEXT[language];
export class WorkStatus {
  active?: WorkItem;
  private sequence = 0;
  constructor(private sessionId: string, private emit: (event: WorkUpdate) => void) {}
  begin(turnId: string, action: string): WorkItem | undefined {
    if (this.active?.pinned) return undefined;
    const previous = action === "user_reply" && this.active
      && ["awaiting_confirmation", "awaiting_playback"].includes(this.active.stage) ? this.active : undefined;
    if (this.active && !previous) this.update(this.active, "cancelled");
    const item: WorkItem = { requestId: previous?.requestId ?? `CH-${this.sessionId}-${turnId}`, turnId,
      action: previous?.action ?? action,
      started: previous?.started ?? Date.now(), stage: "processing", pinned: false };
    this.active = item;
    this.update(item, "processing");
    return item;
  }
  update(item: WorkItem | undefined, stage: WorkStage): boolean {
    if (!item || this.active !== item) return false;
    item.stage = stage;
    if (stage === "submitting" || stage === "reconciling") item.pinned = true;
    this.emit({ type: "work_status", request_id: item.requestId, turn_id: item.turnId,
      sequence: ++this.sequence, stage, elapsed_ms: Date.now() - item.started, timestamp: new Date().toISOString() });
    return true;
  }
  end(item: WorkItem | undefined, stage: WorkStage): boolean {
    if (!this.update(item, stage)) return false;
    this.active = undefined;
    return true;
  }
  cancel(): void {
    const item = this.active;
    if (!item) return;
    if (item.pinned) this.update(item, "unknown"); // Disconnect/call cancellation is not vendor cancellation.
    else this.end(item, "cancelled");
  }
}

export function internalRequestId(out: Out): number | undefined {
  const result = out.operation?.kind === "outcome" ? out.operation.result : undefined;
  return out.internalRequest === true && out.status === "approval_requested" && result?.ok === true
    && result.kind === "approval" && typeof result.id === "number" && Number.isSafeInteger(result.id) && result.id > 0
    ? result.id : undefined;
}

export function receipt(item: WorkItem, out: Out) {
  const r = out.operation?.kind === "outcome" ? out.operation.result : undefined;
  const internalId = internalRequestId(out);
  const verified = out.internalRequest !== true && out.status === "executed" && r?.ok === true
    && ["work_order", "note", "ticket_update", "schedule_update", "inventory_update"].includes(r.kind) && typeof r.id === "number" && Number.isSafeInteger(r.id) && r.id > 0;
  const query = ["check_stock", "list_work_orders", "read_cmms", "read_record", "browse_machines", "query_assets",
    "ask_plant_knowledge", "ask_general_question", "answer_with_sources", "get_weather", "get_current_datetime"].includes(item.action)
    || out.operation?.kind === "stock" || out.operation?.kind === "orders" || out.operation?.kind === "cmms" || out.operation?.kind === "record_read";
  const noEvidence = out.knowledge && typeof out.knowledge === "object" && "status" in out.knowledge && out.knowledge.status === "no_evidence";
  const state = internalId !== undefined ? "recorded_for_review" : verified ? "confirmed" : r?.kind === "unknown" ? "unknown"
    : out.status === "cancelled" ? "cancelled" : out.status === "error" ? "error"
    : out.status === "blocked" ? "blocked" : noEvidence ? "no_evidence"
    : out.status === "answer" ? "answered" : "needs_input";
  return { type: "receipt", request_id: item.requestId, turn_id: item.turnId,
    kind: internalId !== undefined ? "internal_request" : verified && r.externalId ? r.kind : query ? "query" : "request",
    provider: verified && r.externalId ? "MaintainX" : "Chaukas", state, operation: item.action,
    timestamp: new Date().toISOString(),
    ...(internalId !== undefined ? { internal_request_id: internalId } : {}),
    ...(verified ? { record_id: r.id, vendor_status: r.externalStatus } : {}),
    ...(r?.kind === "note" || r?.kind === "ticket_update" || r?.kind === "inventory_update" ? { ticket_id: r.ticketId } : {}),
    ...(r?.externalId ? { correlation_id: r.externalId } : {}),
    ...(out.operation?.kind === "outcome" || out.operation?.kind === "orders" ? { machine: out.operation.machine } : {}) };
}
