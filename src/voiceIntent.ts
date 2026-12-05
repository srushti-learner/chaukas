import type { Language } from "./language.js";
import { createHash } from "node:crypto";
import { normalize } from "./normalize.js";

export function quotedEntity(actual: string, value: string): boolean {
  const quoted = normalize(value);
  return !!quoted && ` ${normalize(actual)} `.includes(` ${quoted} `);
}

export function voiceIntentFailure(language: Language, noSubmissionVerified = true): string {
  if (!noSubmissionVerified) return {
    en: "I couldn't interpret that turn reliably. Check the request status before retrying.",
    hi: "यह बात भरोसे से समझ नहीं पाई। फिर कोशिश करने से पहले अनुरोध की स्थिति देखें।",
    mr: "हे म्हणणे खात्रीने समजले नाही. पुन्हा प्रयत्न करण्याआधी विनंतीची स्थिती पाहा.",
    bn: "কথাটি নির্ভরযোগ্যভাবে বুঝতে পারিনি। আবার চেষ্টা করার আগে অনুরোধের অবস্থা দেখুন।",
    ta: "சொன்னதை உறுதியாகப் புரிந்துகொள்ள முடியவில்லை. மீண்டும் முயலும் முன் கோரிக்கையின் நிலையைப் பாருங்கள்.",
    te: "ఆ మాటను నమ్మకంగా అర్థం చేసుకోలేకపోయాను. మళ్లీ ప్రయత్నించే ముందు అభ్యర్థన స్థితిని చూడండి.",
  }[language];
  return {
    en: "I couldn't interpret that turn reliably. No request was submitted.",
    hi: "यह बात भरोसे से समझ नहीं पाई। कोई अनुरोध जमा नहीं हुआ।",
    mr: "हे म्हणणे खात्रीने समजले नाही. कोणतीही विनंती सादर केलेली नाही.",
    bn: "কথাটি নির্ভরযোগ্যভাবে বুঝতে পারিনি। কোনো অনুরোধ জমা হয়নি।",
    ta: "சொன்னதை உறுதியாகப் புரிந்துகொள்ள முடியவில்லை. கோரிக்கை எதுவும் சமர்ப்பிக்கப்படவில்லை.",
    te: "ఆ మాటను నమ్మకంగా అర్థం చేసుకోలేకపోయాను. ఏ అభ్యర్థనా సమర్పించలేదు.",
  }[language];
}
export const VOICE_FIELDS = ["name", "description", "status", "priority", "issue", "notes", "timestamps",
  "availableQuantity", "minimumQuantity", "storage", "details"] as const;
export class VoiceIntentError extends Error {
  constructor(message: string) { super(message); this.name = "VoiceIntentError"; }
}
export interface VoiceTurn {
  kind: "question" | "follow_up" | "observation" | "create_request" | "preview_request" | "correction" | "preference" | "cancel";
  purpose: "information" | "physical_work";
  reference?: "machine" | "part" | "answer" | "work_order" | "fault";
  fields?: string[];
  observations?: { description?: string; onset?: string; pattern?: string };
  operation?: "preview_request" | "delete_work_order";
}
export const SEMANTIC_TOOLS = new Set(["query_assets", "discuss_fault", "report_breakdown", "ask_plant_knowledge",
  "answer_with_sources", "read_cmms", "read_record", "browse_machines", "check_stock", "list_work_orders",
  "ask_general_question", "get_current_datetime", "get_weather", "set_number_speech", "converse", "read_plant_requests", "preview_request", "user_reply"]);
export const VOICE_TURN_SCHEMA = {
  type: "object", description: "Interpret the meaning of this worker turn using the conversation, not keyword matching. This is a read/draft plan, never permission to execute a write.",
  properties: {
    kind: { type: "string", enum: ["question", "follow_up", "observation", "create_request", "preview_request", "correction", "preference", "cancel"],
      description: "preview_request asks for a non-submitting draft, including don't submit. correction updates/rejects the active task; not consent. create_request explicitly proposes a real request. Never substitute one for another." },
    operation: { type: "string", enum: ["preview_request", "delete_work_order"],
      description: "Only the operation positively requested now. A negated/debunked deletion is NOT delete_work_order. For an unsubmitted preview select preview_request, including corrections to a prior misclassification." },
    purpose: { type: "string", enum: ["information", "physical_work"],
      description: "information includes recorded values, history, conceptual questions and symptoms. physical_work requests instructions for operating, adjusting, repairing or bypassing equipment, not merely mentioning a technical term." },
    reference: { type: "string", enum: ["machine", "part", "answer", "work_order", "fault"], description: "Only an explicit conversational reference to the current read/discussion; fault preserves scoped worker observations, never a write target. Use work_order for the current recorded order, never as an equipment name or write target." },
    fields: { type: "array", items: { type: "string", enum: VOICE_FIELDS }, maxItems: VOICE_FIELDS.length,
      description: "Requested CMMS information fields, interpreted semantically. Omit for a normal summary." },
    observations: { type: "object", properties: {
      description: { type: "string" }, onset: { type: "string" }, pattern: { type: "string" },
    }, additionalProperties: false,
    description: "For discuss_fault: exact quotes from the CURRENT worker words describing the symptom, timing or frequency. Unknown timing/frequency may be quoted too. Never invent or translate observations. Omit a field the worker did not mention; never fill it with a placeholder like 'unknown'. Use an empty object when none were supplied." },
  }, required: ["kind", "purpose"], additionalProperties: false,
};

/** Comparable form that only absorbs harmless ASR/script variance: Unicode form, nukta, chandrabindu, punctuation, spacing, case. */
export function quoteForm(text: string): string {
  return text.normalize("NFD").replace(/\u093C/gu, "").normalize("NFC").replace(/\u0901/gu, "\u0902")
    .toLocaleLowerCase().replace(/\p{P}+/gu, " ").replace(/\s+/gu, " ").trim();
}
// Schema placeholders the model writes for an unmentioned field; they claim no worker words.
const ABSENT = new Set(["unknown", "none", "null", "n a", "na", "not mentioned", "not specified", "unspecified", "not given", "not provided"]);
export function quotedInTurn(actual: string, quote: string): boolean {
  const form = quoteForm(quote);
  return !!form && quoteForm(actual).includes(form);
}
/** Whether one model observation is grounded: an exact current-turn quote, or an absent-field placeholder for onset/pattern. */
export function groundedObservation(field: string, quote: unknown, actual: string): boolean {
  if (field !== "description" && field !== "onset" && field !== "pattern" || typeof quote !== "string" || !quote.trim()
    || quote.length > 2000) return false;
  return quotedInTurn(actual, quote) || field !== "description" && ABSENT.has(quoteForm(quote));
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new VoiceIntentError("Invalid conversational intent.");
  return value as Record<string, unknown>;
};
export function voiceTurn(value: unknown, actual: string): VoiceTurn | undefined {
  if (value === undefined) return undefined;
  const row = object(value);
  const kind = (["question", "follow_up", "observation", "create_request", "preview_request", "correction", "preference", "cancel"] as const).find(value => value === row.kind);
  const purpose = (["information", "physical_work"] as const).find(value => value === row.purpose);
  if (!actual.trim() || !kind || !purpose
    || Object.keys(row).some(key => !["kind", "purpose", "reference", "fields", "observations", "operation"].includes(key)))
    throw new VoiceIntentError("Invalid conversational intent.");
  const reference = (["machine", "part", "answer", "work_order", "fault"] as const).find(value => value === row.reference);
  if (row.reference !== undefined && !reference)
    throw new VoiceIntentError("Invalid conversational reference.");
  const fields = row.fields;
  const isField = (field: unknown): field is typeof VOICE_FIELDS[number] => VOICE_FIELDS.some(value => value === field);
  if (fields !== undefined && (!Array.isArray(fields) || fields.length > VOICE_FIELDS.length
    || !fields.every(isField))) throw new VoiceIntentError("Invalid requested information fields.");
  let observations: VoiceTurn["observations"];
  if (row.observations !== undefined) {
    observations = {};
    for (const [field, quote] of Object.entries(object(row.observations))) {
      if (["onset", "pattern"].includes(field) && typeof quote === "string" && ABSENT.has(quoteForm(quote))
        && !quotedInTurn(actual, quote)) continue;
      if (field !== "description" && field !== "onset" && field !== "pattern" || typeof quote !== "string" || !quote.trim()
        || quote.length > 2000 || !quotedInTurn(actual, quote)) throw new VoiceIntentError("Observations must quote this worker turn exactly.");
      observations[field] = quote;
    }
  }
  const operation = (["preview_request", "delete_work_order"] as const).find(value => value === row.operation);
  if (row.operation !== undefined && !operation) throw new VoiceIntentError("Invalid requested operation.");
  return { kind, purpose, ...(reference ? { reference } : {}), ...(fields ? { fields } : {}),
    ...(observations ? { observations } : {}), ...(operation ? { operation } : {}) };
}

/** No raw worker text, document content, unknown keys, credentials or actor IDs enter diagnostics. */
export function voicePlanDiagnostics(args: Record<string, unknown>, actual: string, failure?: unknown): Record<string, unknown> {
  const fingerprint = (value: unknown) => {
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    return { length: text.length, sha256: createHash("sha256").update(text).digest("hex"),
      ...(typeof value === "string" ? { current_span: actual.indexOf(value) } : {}) };
  };
  const safe = new Set(["question", "follow_up", "observation", "create_request", "preview_request", "correction", "preference",
    "cancel", "information", "physical_work", "mention", "not_present", "confirm", "reject", "unknown", "sound", "other",
    "observe", "history", "summary", "show", "confirm_machine", "reject_machine", "delete_work_order",
    "greeting", "identity", "capabilities", "language", "unsupported_operation", "list", "count", "groups", "lookup",
    "LOW", "MEDIUM", "HIGH", "NONE", "machine", "part", "answer", "work_order", "set", "remove", "continue", "new_fault",
    "pending", "decided", "approved", "rejected", "all", "open", "closed", "self", "any", "internal_requests",
    "cmms_work_orders", "last_7_days", "last_30_days", "all_assets", "group"]);
  const selected: Record<string, unknown> = {};
  for (const key of ["action", "topic", "machine_relation", "task_relation", "symptom_type", "priority", "priority_relation",
    "intent", "count_scope", "machine", "group", "name", "issue", "priority_quote", "source", "status", "reviewer", "period"]) {
    if (args[key] !== undefined) selected[key] = typeof args[key] === "string" && safe.has(args[key]) ? args[key] : fingerprint(args[key]);
  }
  if (args.turn && typeof args.turn === "object" && !Array.isArray(args.turn)) {
    const turn = args.turn as Record<string, unknown>, fields: Record<string, unknown> = {};
    for (const key of ["kind", "purpose", "reference", "operation"])
      if (turn[key] !== undefined) fields[key] = typeof turn[key] === "string" && safe.has(turn[key]) ? turn[key] : fingerprint(turn[key]);
    if (turn.fields !== undefined) fields.fields = Array.isArray(turn.fields)
      ? turn.fields.map(field => VOICE_FIELDS.some(value => value === field) ? field : fingerprint(field)) : fingerprint(turn.fields);
    if (turn.observations && typeof turn.observations === "object")
      fields.observations = Object.fromEntries(["description", "onset", "pattern"].flatMap(key => {
        const value = Reflect.get(turn.observations as object, key);
        return value === undefined ? [] : [[key, fingerprint(value)]];
      }));
    selected.turn = fields;
  }
  const reasons = new Set(["Invalid conversational intent.", "Invalid conversational reference.", "Invalid requested operation.",
    "A count must explicitly select all_assets or group scope.",
    "Group counts require a nonempty preserved group; all-assets counts must not select a group.",
    "Observations must quote this worker turn exactly.", "Invalid requested information fields.",
    "Dialogue slots do not match the selected operation.", "Invalid dialogue plan.", "Invalid dialogue operation.",
    "Only an explicit request_action may propose a write.", "A request quote must preserve this entire worker turn.",
    "An information act requires a read-only operation.", "Smalltalk cannot select a plant operation.",
    "Preview fields must quote the current worker turn exactly.",
    "Preview priority requires its explicitly supplied, matching priority quote.",
    "Extract only a machine span from this worker's words; do not invent or inherit a name.",
    "Use preview_request for a non-submitting preview, including a correction; not deletion, user_reply or report_breakdown.",
    "Only a positively requested deletion uses this unsupported-operation response; previews and corrections use their matching tool."]);
  return { selected, supplied_fields: Object.keys(args).length, input: fingerprint(actual),
    ...(failure instanceof VoiceIntentError ? { validation_failure: [...reasons].find(reason => failure.message === reason
      || failure.message.startsWith(`${reason} `)) ?? "intent_validation",
      failure_fingerprint: fingerprint(failure.message), failure_name: failure.name } : {}) };
}
