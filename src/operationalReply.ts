import type { Action } from "./actions.js";
import type { ExecResult } from "./executor.js";
import { hasLanguageScript, type Language } from "./language.js";
import { readbackSteps, spokenDigits, spokenEquipment, spokenQuantity, spokenWorkOrderId, type Challenge } from "./readback.js";
import type { SpeechLabel } from "./replyTranslation.js";

export type MissingField = "machine" | "part" | "issue" | "quantity";
export type OperationalReply =
  | { kind: "greeting" | "voice_sample" }
  | { kind: "clarification"; field: MissingField; choices: string[]; exhausted?: boolean; mismatch?: boolean; heardIssue?: string; safety?: boolean }
  | { kind: "stock"; label: string; quantity: number }
  | { kind: "orders"; machine: string; orders: { id: number; issue: string | null; status?: string }[] }
  | { kind: "readback"; action: Action; step: number; challenge: Challenge | null; confirmWord: string; changed?: boolean }
  | { kind: "confirmation"; challenge: Challenge | null; confirmWord: string }
  | { kind: "cancelled" | "in_progress" | "nothing_pending" }
  | { kind: "unsupported"; reason: "parts" | "approval" | "writes_disabled" | "action" }
  | { kind: "cmms_error"; code: string; httpStatus?: number }
  | { kind: "outcome"; result: ExecResult; machine: string; partCount: number };

const GREETING: Record<Language, string> = {
  en: "Hello. Tell me what you need.",
  hi: "नमस्ते। बताइए, क्या मदद चाहिए?",
  mr: "नमस्कार. सांगा, काय मदत हवी आहे?",
  bn: "নমস্কার। বলুন, কী সাহায্য দরকার?",
  ta: "வணக்கம். என்ன உதவி வேண்டும் என்று சொல்லுங்கள்.",
  te: "నమస్కారం. మీకు ఏ సహాయం కావాలో చెప్పండి.",
};
const SAMPLE: Record<Language, string> = {
  en: "This is only a voice sample. Hello. Speak at a comfortable pace. No request has been submitted.",
  hi: "यह सिर्फ आवाज़ का नमूना है। सामान्य बातचीत: कंप्रेसर बारह। पुष्टि में: कंप्रेसर बारह—अंक एक, दो। कोई अनुरोध नहीं भेजा गया है।",
  mr: "हा फक्त आवाजाचा नमुना आहे. नमस्कार. आरामात बोला. कोणतीही विनंती पाठवलेली नाही.",
  bn: "এটি শুধু কণ্ঠস্বরের নমুনা। নমস্কার। স্বাভাবিক গতিতে বলুন। কোনো অনুরোধ পাঠানো হয়নি।",
  ta: "இது குரல் மாதிரி மட்டுமே. வணக்கம். இயல்பான வேகத்தில் பேசுங்கள். எந்தக் கோரிக்கையும் அனுப்பப்படவில்லை.",
  te: "ఇది కేవలం స్వర నమూనా. నమస్కారం. సహజమైన వేగంతో మాట్లాడండి. ఏ అభ్యర్థన పంపబడలేదు.",
};
const STATUS: Record<string, string> = {
  OPEN: "खुला है", IN_PROGRESS: "काम चल रहा है", ON_HOLD: "रुका हुआ है",
  DONE: "पूरा है", CANCELED: "रद्द है", SKIPPED: "छोड़ा गया है",
};

function confirm(challenge: Challenge | null, word: string): string | null {
  if (!challenge) return ["haan", "हाँ", "हां"].includes(word) ? "सही है तो हाँ कहिए, नहीं तो नहीं।" : null;
  return challenge.kind === "quantity" ? "पुष्टि के लिए मात्रा बोलिए।"
    : challenge.kind === "machine" ? "पुष्टि के लिए मशीन का पूरा नाम या अंक अलग-अलग बोलिए।"
    : "पुष्टि के लिए पार्ट का नंबर या पूरा नाम बोलिए।";
}

/** Verified operational labels only; translation cannot change their underlying identities or quantities. */
export function operationalSpeechLabels(reply: OperationalReply | undefined, language: Language): SpeechLabel[] {
  const labels: SpeechLabel[] = [];
  const add = (source: string, spoken: string) => {
    if (source) for (const value of new Set([source, spokenDigits(source)])) labels.push({ source: value, spoken });
  };
  if (reply?.kind === "readback") {
    add(reply.action.machineLabel, spokenEquipment(reply.action.machineLabel, language, true));
    for (const part of reply.action.parts) {
      add(part.partLabel, spokenDigits(part.partLabel, language));
      labels.push({ source: spokenDigits(String(part.qty)), spoken: spokenQuantity(String(part.qty), language, true) });
    }
  } else if (reply?.kind === "orders" || reply?.kind === "outcome") {
    add(reply.machine, spokenEquipment(reply.machine, language));
    const ids = reply.kind === "orders" ? reply.orders.map(order => order.id)
      : reply.result.ok && reply.result.kind === "work_order" && reply.result.id !== null
        ? Array.isArray(reply.result.id) ? reply.result.id : [reply.result.id] : [];
    for (const id of ids) add(String(id), spokenWorkOrderId(String(id), language));
  } else if (reply?.kind === "clarification" && reply.field === "machine") {
    for (const choice of reply.choices) add(choice, spokenEquipment(choice, language, reply.safety));
  }
  return labels;
}

/** Only reviewed scaffolding is localised; verified number speech never changes the underlying identities. */
export function renderOperationalReply(reply: OperationalReply | undefined, language: Language): string | null {
  if (!reply) return null;
  if (reply.kind === "greeting") return GREETING[language];
  if (reply.kind === "voice_sample") return SAMPLE[language];
  if (language === "en" && reply.kind === "readback") {
    const step = readbackSteps(reply.action, { confirmWord: reply.confirmWord,
      challenge: reply.challenge ? { ...reply.challenge, step: reply.step } : null, natural: true })[reply.step];
    return step ? `${reply.changed ? "The details changed. " : ""}${step.text}` : null;
  }
  if (language !== "hi") return null;
  const digits = (text: string) => spokenDigits(text, "hi");
  const quantity = (value: number, safety = false) => spokenQuantity(String(value), "hi", safety);
  const machine = (label: string, safety = false) => spokenEquipment(label, "hi", safety);
  switch (reply.kind) {
    case "clarification": {
      const which = reply.field === "machine" ? "मशीन" : "पार्ट";
      const choices = reply.choices.map(label => reply.field === "machine" ? machine(label, reply.safety) : digits(label)).join(" या ");
      if (reply.heardIssue && !hasLanguageScript(reply.heardIssue, "hi")) return null;
      const heard = reply.heardIssue ? `मैंने समस्या सुनी: ${digits(reply.heardIssue)}। अभी कोई अनुरोध नहीं भेजा गया है। ` : "";
      if (reply.exhausted) return "नाम नहीं मिल पाया। कोई अनुरोध नहीं भेजा गया है। पूरा पंजीकृत नाम लेकर नया अनुरोध करें।";
      if (reply.field === "issue") return heard + "मशीन में क्या समस्या है? केवल नंबर नहीं, समस्या बताइए।";
      if (reply.field === "quantity") return heard + "कितने पार्ट चाहिए? मात्रा बताइए।";
      return heard + `${reply.mismatch ? "यह मशीन का नाम है, पार्ट का नहीं। " : ""}${choices ? `${choices} में से कौन ${reply.field === "machine" ? "सी" : "सा"} ${which}?` : `${which} का पूरा पंजीकृत नाम बताइए।`}`;
    }
    case "stock":
      return reply.quantity === 0 ? `${digits(reply.label)} स्टॉक में नहीं है।`
        : `${digits(reply.label)}: अभी स्टॉक में ${quantity(reply.quantity)} हैं।`;
    case "orders":
      if (!reply.orders.length) return `${machine(reply.machine)} के लिए कोई खुला कार्य आदेश नहीं है।`;
      if (reply.orders.some(order => !order.status || !STATUS[order.status])) return null;
      return `${machine(reply.machine)} के ${quantity(reply.orders.length)} खुले कार्य आदेश हैं। `
        + reply.orders.map(order => `आदेश ${spokenWorkOrderId(String(order.id), "hi")}: ${STATUS[order.status!]}`).join("। ") + "।";
    case "readback": {
      const a = reply.action;
      if (a.name === "report_breakdown" && !hasLanguageScript(a.issue, "hi")) return null;
      const ask = confirm(reply.challenge, reply.confirmWord);
      if (!ask) return null;
      const part = a.parts[reply.step];
      const line = part ? `${digits(part.partLabel)}, मात्रा ${quantity(part.qty, true)}` : "";
      const equipment = machine(a.machineLabel, true);
      let text: string;
      if (a.name === "report_breakdown") {
        text = reply.step === 0 ? `${equipment}। समस्या: ${digits(a.issue.trim())}।${line ? ` ${line}।` : ""}` : `${line}।`;
      } else if (a.name === "request_part") {
        text = `${line}${reply.step === 0 && a.machineId ? `, ${equipment} के लिए` : ""}।`;
      } else if (a.name === "request_lockout") {
        text = `${equipment} के लिए लॉकआउट का अनुरोध। इसे इंजीनियर की मंजूरी चाहिए। मंजूरी से पहले काम न करें।`;
      } else return null;
      return `${reply.changed ? "विवरण बदल गया है। " : ""}${text} ${ask}`;
    }
    case "confirmation": return confirm(reply.challenge, reply.confirmWord);
    case "cancelled": return "ठीक है, अनुरोध रद्द कर दिया।";
    case "in_progress": return "अनुरोध भेजा जा रहा है। नतीजा आने तक इसे दोबारा न भेजें।";
    case "nothing_pending": return "अभी पुष्टि के लिए कोई अनुरोध बाकी नहीं है।";
    case "unsupported":
      return reply.reason === "parts" ? "MaintainX में पार्ट अनुरोध अभी जुड़ा नहीं है। कोई अनुरोध नहीं भेजा गया। पार्ट के लिए अधिकृत CMMS प्रक्रिया इस्तेमाल करें।"
        : reply.reason === "approval" ? "इंजीनियर की मंजूरी वाली प्रक्रिया अभी जुड़ी नहीं है। यह अनुरोध नहीं भेजा गया।"
        : reply.reason === "writes_disabled" ? "MaintainX में अनुरोध भेजना अभी बंद है। कोई अनुरोध नहीं भेजा गया।"
        : "यह काम अभी समर्थित नहीं है। कोई अनुरोध नहीं भेजा गया।";
    case "cmms_error":
      return `MaintainX से नतीजा नहीं मिल पाया। त्रुटि: ${reply.code}${reply.httpStatus ? `, HTTP ${digits(String(reply.httpStatus))}` : ""}। सफल अनुरोध की पुष्टि नहीं हुई है।`;
    case "outcome": {
      const r = reply.result;
      if (!r.ok) {
        if (r.kind === "unknown") return "अनुरोध का नतीजा अभी अनिश्चित है। दोबारा न भेजें। CMMS में जाँच कर इस अनुरोध का मिलान करें।";
        return null;
      }
      if (r.id === null) return null;
      const ids = (Array.isArray(r.id) ? r.id : [r.id])
        .map(id => r.kind === "work_order" ? spokenWorkOrderId(String(id), "hi") : digits(String(id))).join(", ");
      if (r.kind === "approval") return `इंजीनियर की मंजूरी के लिए अनुरोध ${ids} ${r.created ? "भेज दिया" : "पहले ही भेजा गया है"}। मंजूरी से पहले काम न करें।`;
      if (r.kind === "part_request") return `पार्ट अनुरोध ${ids} ${r.created ? "बना दिया" : "पहले से मौजूद है"}।`;
      if (r.kind !== "work_order" || r.id === null) return null;
      const status = r.externalStatus ? STATUS[r.externalStatus] : undefined;
      if (r.externalStatus && !status) return null;
      return `कार्य आदेश ${ids}${r.created ? ` ${machine(reply.machine)} के लिए बना दिया` : " पहले से मौजूद है"}।`
        + (reply.partCount ? ` ${quantity(reply.partCount)} पार्ट अनुरोध भी दर्ज हैं।` : "")
        + (status ? ` स्थिति: ${status}।` : "") + (r.externalId ? " यह खराबी की रिपोर्ट है, इंजीनियर की मंजूरी नहीं।" : "");
    }
  }
}
