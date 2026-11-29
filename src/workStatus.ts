import type { Language } from "./language.js";
import type { Out } from "./pipeline.js";

export type WorkStage = "processing" | "resolving" | "verifying_speech" | "fetching_live_data"
  | "retrieving_documents" | "generating_answer" | "awaiting_playback" | "awaiting_confirmation"
  | "needs_input" | "submitting" | "reconciling" | "success" | "error" | "unknown" | "cancelled";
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
  en: "I'm still working on your request. Please wait for the result.",
  hi: "काम जारी है। थोड़ा समय लग रहा है। नतीजे का इंतज़ार करें।",
  mr: "काम सुरू आहे. थोडा वेळ लागत आहे. निकालाची वाट पाहा.",
  bn: "কাজ চলছে। একটু সময় লাগছে। ফলাফলের জন্য অপেক্ষা করুন।",
  ta: "வேலை நடைபெறுகிறது. சிறிது நேரம் ஆகிறது. முடிவுக்காகக் காத்திருக்கவும்.",
  te: "పని కొనసాగుతోంది. కొంచెం సమయం పడుతోంది. ఫలితం కోసం వేచి ఉండండి.",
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

export function receipt(item: WorkItem, out: Out) {
  const r = out.operation?.kind === "outcome" ? out.operation.result : undefined;
  const verified = r?.ok === true && r.kind === "work_order" && typeof r.id === "number" && Number.isSafeInteger(r.id) && r.id > 0;
  const query = ["check_stock", "list_work_orders", "ask_plant_knowledge", "ask_general_question", "get_weather", "get_current_datetime"].includes(item.action)
    || out.operation?.kind === "stock" || out.operation?.kind === "orders";
  const noEvidence = out.knowledge && typeof out.knowledge === "object" && "status" in out.knowledge && out.knowledge.status === "no_evidence";
  const state = verified ? "confirmed" : r?.kind === "unknown" ? "unknown"
    : out.status === "cancelled" ? "cancelled" : out.status === "error" ? "error"
    : out.status === "blocked" ? "blocked" : noEvidence ? "no_evidence"
    : out.status === "answer" ? "answered" : "needs_input";
  return { type: "receipt", request_id: item.requestId, turn_id: item.turnId,
    kind: verified && r.externalId ? "work_order" : query ? "query" : "request",
    provider: verified && r.externalId ? "MaintainX" : "Chaukas", state, operation: item.action,
    timestamp: new Date().toISOString(),
    ...(verified ? { record_id: r.id, vendor_status: r.externalStatus } : {}),
    ...(r?.externalId ? { correlation_id: r.externalId } : {}),
    ...(out.operation?.kind === "outcome" || out.operation?.kind === "orders" ? { machine: out.operation.machine } : {}) };
}
