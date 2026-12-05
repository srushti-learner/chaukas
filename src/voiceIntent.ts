import type { Language } from "./language.js";

export function voiceIntentFailure(language: Language): string {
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
  kind: "question" | "follow_up" | "observation" | "create_request" | "preference" | "cancel";
  purpose: "information" | "physical_work";
  reference?: "machine" | "part" | "answer";
  fields?: string[];
  observations?: { description?: string; onset?: string; pattern?: string };
}
export const SEMANTIC_TOOLS = new Set(["query_assets", "discuss_fault", "report_breakdown", "ask_plant_knowledge",
  "answer_with_sources", "read_cmms", "read_record", "browse_machines", "check_stock", "list_work_orders",
  "ask_general_question", "get_current_datetime", "get_weather", "set_number_speech", "converse"]);
export const VOICE_TURN_SCHEMA = {
  type: "object", description: "Interpret the meaning of this worker turn using the conversation, not keyword matching. This is a read/draft plan, never permission to execute a write.",
  properties: {
    kind: { type: "string", enum: ["question", "follow_up", "observation", "create_request", "preference", "cancel"] },
    purpose: { type: "string", enum: ["information", "physical_work"],
      description: "information includes recorded values, history, conceptual questions and symptoms. physical_work requests instructions for operating, adjusting, repairing or bypassing equipment, not merely mentioning a technical term." },
    reference: { type: "string", enum: ["machine", "part", "answer"], description: "Only an explicit conversational reference to the current read/discussion; never supplies a write target." },
    fields: { type: "array", items: { type: "string", enum: VOICE_FIELDS }, maxItems: VOICE_FIELDS.length,
      description: "Requested CMMS information fields, interpreted semantically. Omit for a normal summary." },
    observations: { type: "object", properties: {
      description: { type: "string" }, onset: { type: "string" }, pattern: { type: "string" },
    }, additionalProperties: false,
    description: "For discuss_fault: exact quotes from the CURRENT worker words describing the symptom, timing or frequency. Unknown timing/frequency may be quoted too. Never invent or translate observations. Use an empty object when none were supplied." },
  }, required: ["kind", "purpose"], additionalProperties: false,
};

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new VoiceIntentError("Invalid conversational intent.");
  return value as Record<string, unknown>;
};
export function voiceTurn(value: unknown, actual: string): VoiceTurn | undefined {
  if (value === undefined) return undefined;
  const row = object(value);
  const kind = (["question", "follow_up", "observation", "create_request", "preference", "cancel"] as const).find(value => value === row.kind);
  const purpose = (["information", "physical_work"] as const).find(value => value === row.purpose);
  if (!actual.trim() || !kind || !purpose
    || Object.keys(row).some(key => !["kind", "purpose", "reference", "fields", "observations"].includes(key)))
    throw new VoiceIntentError("Invalid conversational intent.");
  const reference = (["machine", "part", "answer"] as const).find(value => value === row.reference);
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
      if (field !== "description" && field !== "onset" && field !== "pattern" || typeof quote !== "string" || !quote.trim()
        || quote.length > 2000 || !actual.includes(quote)) throw new VoiceIntentError("Observations must quote this worker turn exactly.");
      observations[field] = quote;
    }
  }
  return { kind, purpose, ...(reference ? { reference } : {}), ...(fields ? { fields } : {}), ...(observations ? { observations } : {}) };
}
