import type { Action } from "./actions.js";
import type { ExecResult } from "./executor.js";
import { hasLanguageScript, type Language } from "./language.js";
import { readbackSteps, spokenDigits, spokenEquipment, spokenQuantity, spokenWorkOrderId, type Challenge } from "./readback.js";
import type { SpeechLabel } from "./replyTranslation.js";

export type MissingField = "machine" | "part" | "issue" | "quantity";
export type OperationalReply =
  | { kind: "greeting" | "voice_sample" }
  | { kind: "clarification"; field: MissingField; choices: string[]; exhausted?: boolean; mismatch?: boolean; heardIssue?: string; safety?: boolean; faultConflict?: boolean }
  | { kind: "stock"; label: string; quantity: number; recordId?: string }
  | { kind: "orders"; machine: string; orders: { id: number; issue: string | null; status?: string }[] }
  | { kind: "readback"; action: Action; step: number; challenge: Challenge | null; confirmWord: string; changed?: boolean }
  | { kind: "confirmation"; challenge: Challenge | null; confirmWord: string; denial?: "audio" | "source" | "verification" | "service"; expectedMachine?: string }
  | { kind: "cancelled"; confirmationLimit?: boolean }
  | { kind: "in_progress" | "nothing_pending" }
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
const MARATHI_STATUS: Record<string, string> = {
  OPEN: "उघडा आहे", IN_PROGRESS: "काम सुरू आहे", ON_HOLD: "काम थांबवले आहे",
  DONE: "पूर्ण झाला आहे", CANCELED: "रद्द झाला आहे", SKIPPED: "वगळला आहे",
};

function marathiConfirm(challenge: Challenge | null, word: string): string | null {
  if (!challenge) return ["haan", "हाँ", "हां", "ho", "hoy", "हो", "होय"].includes(word)
    ? "योग्य असल्यास होय म्हणा, नाहीतर नाही म्हणा." : null;
  return challenge.kind === "quantity" ? "पुष्टीसाठी प्रमाण सांगा."
    : challenge.kind === "machine" ? "पुष्टीसाठी मशीनचे पूर्ण नाव किंवा अंक वेगवेगळे सांगा."
    : "पुष्टीसाठी पार्टचा क्रमांक किंवा पूर्ण नाव सांगा.";
}

function renderMarathiReply(reply: OperationalReply): string | null {
  const digits = (text: string) => spokenDigits(text, "mr");
  const quantity = (value: number, safety = false) => spokenQuantity(String(value), "mr", safety);
  const machine = (label: string, safety = false) => spokenEquipment(label, "mr", safety);
  const fault = (text: string) => hasLanguageScript(text, "mr")
    ? `समस्या: ${digits(text.trim())}.` : `समस्या मूळ शब्दांत: "${digits(text.trim())}".`;
  switch (reply.kind) {
    case "greeting": return GREETING.mr;
    case "voice_sample": return SAMPLE.mr;
    case "clarification": {
      const heard = reply.heardIssue ? `${fault(reply.heardIssue)} अद्याप कोणतीही विनंती पाठवलेली नाही. ` : "";
      if (reply.faultConflict) return heard + "दोन्ही वेळा समस्या वेगळी ऐकू आली. समस्या पुन्हा सांगा.";
      if (reply.exhausted) return "तपशील जुळले नाहीत. कोणतीही विनंती पाठवलेली नाही. पूर्ण नोंदणीकृत नाव आणि समस्या सांगून नवी विनंती करा.";
      if (reply.field === "issue") return heard + "मशीनमध्ये काय समस्या आहे? फक्त नाव किंवा क्रमांक नाही, समस्या सांगा.";
      if (reply.field === "quantity") return heard + "किती पार्ट हवे आहेत? प्रमाण सांगा.";
      const choices = reply.choices.map(label => reply.field === "machine" ? machine(label, reply.safety) : digits(label)).join(" किंवा ");
      return heard + (reply.mismatch ? "हे मशीनचे नाव आहे, पार्टचे नाही. " : "")
        + (choices ? `${choices} यांपैकी कोणते ${reply.field === "machine" ? "मशीन" : "पार्ट"}?`
          : `${reply.field === "machine" ? "मशीनचे" : "पार्टचे"} पूर्ण नोंदणीकृत नाव सांगा.`);
    }
    case "stock": return reply.recordId
      ? `पार्ट ${digits(reply.label)} सापडला. सीएमएमएस पार्ट आयडी ${digits(reply.recordId)}. सध्याचा साठा ${quantity(reply.quantity)}.`
      : reply.quantity === 0 ? `${digits(reply.label)} साठ्यात नाही.`
        : `${digits(reply.label)}: सध्या साठ्यात ${quantity(reply.quantity)} आहेत.`;
    case "orders":
      if (!reply.orders.length) return `${machine(reply.machine)} साठी कोणताही उघडा कार्य आदेश नाही.`;
      return `${machine(reply.machine)} साठी ${quantity(reply.orders.length)} कार्य आदेश आहेत. `
        + `पहिला आदेश ${spokenWorkOrderId(String(reply.orders[0].id), "mr")}: ${reply.orders[0].status && MARATHI_STATUS[reply.orders[0].status]
          ? MARATHI_STATUS[reply.orders[0].status] : "मूळ स्थिती स्क्रीनवर पाहा"}. संपूर्ण यादी स्क्रीनवर आहे.`;
    case "readback": {
      const a = reply.action;
      const ask = marathiConfirm(reply.challenge, reply.confirmWord);
      if (!ask) return null;
      const part = a.parts[reply.step];
      const line = part ? `${digits(part.partLabel)}, प्रमाण ${quantity(part.qty, true)}` : "";
      const equipment = machine(a.machineLabel, true);
      let text: string;
      if (a.name === "report_breakdown") text = reply.step === 0
        ? `${equipment}. ${fault(a.issue)}${line ? ` ${line}.` : ""}` : `${line}.`;
      else if (a.name === "request_part") text = `${line}${reply.step === 0 && a.machineId ? `, ${equipment} साठी` : ""}.`;
      else if (a.name === "request_lockout") text = `${equipment} साठी लॉकआउटची विनंती. यासाठी इंजिनिअरची मंजुरी आवश्यक आहे. मंजुरीपूर्वी काम करू नका.`;
      else return null;
      return `${reply.changed ? "तपशील बदलले आहेत. " : ""}${text} ${ask}`;
    }
    case "confirmation": {
      if (reply.denial === "service") return "पुष्टीची सेवा सध्या उपलब्ध नाही. विनंती पाठवलेली नाही. थोड्या वेळाने पुन्हा प्रयत्न करा किंवा नाही म्हणून रद्द करा.";
      if (reply.denial === "source") return "पुष्टीचे संपूर्ण नवे उत्तर रेकॉर्डिंगशी जोडता आले नाही. माझे बोलणे संपल्यावर एक क्षण थांबून पूर्ण उत्तर द्या. पुन्हा समस्या आल्यास कीबोर्डवरून नवी विनंती करा किंवा नाही म्हणून रद्द करा.";
      const prefix = reply.denial === "audio" ? "उत्तराचा आवाज पूर्ण, स्पष्ट किंवा पुरेसा लांब मिळाला नाही. "
        : reply.denial === "verification" ? "पुष्टीची तपासणी पूर्ण झाली नाही किंवा दोन्ही ऐकलेली उत्तरे जुळली नाहीत. " : "";
      const ask = reply.expectedMachine ? `पुष्टीसाठी ${machine(reply.expectedMachine, true)} सांगा, किंवा नाही म्हणून रद्द करा.`
        : marathiConfirm(reply.challenge, reply.confirmWord);
      return ask === null ? null : prefix + ask;
    }
    case "cancelled": return reply.confirmationLimit
      ? "पुष्टी वारंवार सत्यापित झाली नाही. कोणतीही विनंती पाठवलेली नाही. विनंती रद्द केली. काही वेळाने स्पष्ट आवाजात पुन्हा सुरू करा किंवा कीबोर्डवरून नवी विनंती करा."
      : "ठीक आहे, विनंती रद्द केली.";
    case "in_progress": return "विनंती पाठवली जात आहे. निकाल येईपर्यंत ती पुन्हा पाठवू नका.";
    case "nothing_pending": return "सध्या पुष्टीसाठी कोणतीही विनंती बाकी नाही.";
    case "unsupported": return reply.reason === "parts"
      ? "MaintainX मधील पार्ट विनंतीची जोडणी अद्याप उपलब्ध नाही. विनंती पाठवलेली नाही. अधिकृत CMMS प्रक्रिया वापरा."
      : reply.reason === "approval" ? "इंजिनिअरच्या मंजुरीच्या प्रक्रियेची जोडणी अद्याप उपलब्ध नाही. विनंती पाठवलेली नाही."
      : reply.reason === "writes_disabled" ? "MaintainX मध्ये विनंती पाठवणे सध्या बंद आहे. विनंती पाठवलेली नाही."
      : "हे काम सध्या समर्थित नाही. विनंती पाठवलेली नाही.";
    case "cmms_error": return `MaintainX कडून निकाल मिळाला नाही. त्रुटी: ${reply.code}${reply.httpStatus ? `, HTTP ${digits(String(reply.httpStatus))}` : ""}. विनंती यशस्वी झाल्याची पुष्टी नाही.`;
    case "outcome": {
      const r = reply.result;
      if (!r.ok) return r.kind === "unknown"
        ? "विनंतीचा निकाल अद्याप अनिश्चित आहे. पुन्हा पाठवू नका. CMMS मध्ये ही विनंती तपासून निकाल जुळवा."
        : "विनंती यशस्वी झाल्याची पुष्टी नाही. स्क्रीनवरील मूळ निकाल पाहा.";
      if (r.id === null) return null;
      const ids = (Array.isArray(r.id) ? r.id : [r.id])
        .map(id => r.kind === "work_order" ? spokenWorkOrderId(String(id), "mr") : digits(String(id))).join(", ");
      if (r.kind === "approval") return `इंजिनिअरच्या मंजुरीसाठी विनंती ${ids} ${r.created ? "पाठवली" : "आधीच पाठवलेली आहे"}. मंजुरीपूर्वी काम करू नका.`;
      if (r.kind === "part_request") return `पार्ट विनंती ${ids} ${r.created ? "नोंदवली" : "आधीपासून आहे"}.`;
      if (r.kind !== "work_order") return null;
      return `कार्य आदेश ${ids}${r.created ? ` ${machine(reply.machine)} साठी तयार केला` : " आधीपासून आहे"}.`
        + (reply.partCount ? ` ${quantity(reply.partCount)} पार्ट विनंत्याही नोंदवल्या आहेत.` : "")
        + (r.externalStatus ? ` स्थिती: ${MARATHI_STATUS[r.externalStatus] ?? "मूळ स्थिती स्क्रीनवर पाहा"}.` : "")
        + (r.externalId ? " हा बिघाडाचा अहवाल आहे, इंजिनिअरची मंजुरी नाही." : "");
    }
  }
}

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
  } else if (reply?.kind === "confirmation" && reply.expectedMachine) {
    add(reply.expectedMachine, spokenEquipment(reply.expectedMachine, language, true));
  } else if (reply?.kind === "stock" && reply.recordId) {
    add(reply.recordId, spokenDigits(reply.recordId, language));
  }
  return labels;
}

/** Only reviewed scaffolding is localised; verified number speech never changes the underlying identities. */
export function renderOperationalReply(reply: OperationalReply | undefined, language: Language): string | null {
  if (!reply) return null;
  if (reply.kind === "greeting") return GREETING[language];
  if (reply.kind === "voice_sample") return SAMPLE[language];
  if (language === "mr") return renderMarathiReply(reply);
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
      if (reply.faultConflict) return heard + "दोनों बार समस्या अलग सुनी गई। समस्या फिर से बताइए।";
      if (reply.exhausted) return "नाम नहीं मिल पाया। कोई अनुरोध नहीं भेजा गया है। पूरा पंजीकृत नाम लेकर नया अनुरोध करें।";
      if (reply.field === "issue") return heard + "मशीन में क्या समस्या है? केवल नंबर नहीं, समस्या बताइए।";
      if (reply.field === "quantity") return heard + "कितने पार्ट चाहिए? मात्रा बताइए।";
      return heard + `${reply.mismatch ? "यह मशीन का नाम है, पार्ट का नहीं। " : ""}${choices ? `${choices} में से कौन ${reply.field === "machine" ? "सी" : "सा"} ${which}?` : `${which} का पूरा पंजीकृत नाम बताइए।`}`;
    }
    case "stock":
      return reply.recordId
        ? `पार्ट ${digits(reply.label)} मिला। सीएमएमएस पार्ट आईडी ${digits(reply.recordId)}। अभी स्टॉक में ${quantity(reply.quantity)} हैं।`
        : reply.quantity === 0 ? `${digits(reply.label)} स्टॉक में नहीं है।`
          : `${digits(reply.label)}: अभी स्टॉक में ${quantity(reply.quantity)} हैं।`;
    case "orders":
      if (!reply.orders.length) return `${machine(reply.machine)} के लिए कोई खुला कार्य आदेश नहीं है।`;
      if (reply.orders.some(order => !order.status || !STATUS[order.status])) return null;
      return `${machine(reply.machine)} के ${quantity(reply.orders.length)} खुले कार्य आदेश हैं। `
        + `पहला आदेश ${spokenWorkOrderId(String(reply.orders[0].id), "hi")}: ${STATUS[reply.orders[0].status!]}। पूरी सूची स्क्रीन पर है।`;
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
    case "confirmation": {
      if (reply.denial === "service") return "पुष्टि की सेवा अभी उपलब्ध नहीं है। अनुरोध नहीं भेजा गया है। थोड़ी देर बाद कोशिश करें या नहीं कहकर रद्द करें।";
      if (reply.denial === "source") return "पुष्टि का पूरा नया जवाब रिकॉर्डिंग से नहीं जुड़ पाया। मेरे बोलने के बाद एक पल रुककर पूरा जवाब दें। दोबारा समस्या हो तो कीबोर्ड विकल्प से नया अनुरोध दें, या नहीं कहकर रद्द करें।";
      const prefix = reply.denial === "audio" ? "उत्तर की आवाज़ पूरी, स्पष्ट या पर्याप्त लंबी नहीं मिली। "
        : reply.denial === "verification" ? "पुष्टि की जाँच पूरी नहीं हुई या दोनों सुनवाई के उत्तर मेल नहीं खाए। " : "";
      const message = reply.expectedMachine
        ? `पुष्टि के लिए ${machine(reply.expectedMachine, true)} बोलिए, या नहीं कहकर रद्द करें।`
        : confirm(reply.challenge, reply.confirmWord);
      return message === null ? null : prefix + message;
    }
    case "cancelled": return reply.confirmationLimit
      ? "पुष्टि कई बार सत्यापित नहीं हुई। कोई अनुरोध नहीं भेजा गया है। अनुरोध रद्द कर दिया। शोर कम होने पर फिर से शुरू करें, या कीबोर्ड विकल्प से नया अनुरोध दें।"
      : "ठीक है, अनुरोध रद्द कर दिया।";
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
