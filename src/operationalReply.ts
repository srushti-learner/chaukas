import type { Action } from "./actions.js";
import type { ExecResult } from "./executor.js";
import { hasLanguageScript, type Language } from "./language.js";
import { readbackSteps, spokenDigits, spokenNumericText, spokenEquipment, spokenQuantity, spokenWorkOrderId, type Challenge } from "./readback.js";
import type { SpeechLabel } from "./replyTranslation.js";
import { effectReceiptText, scheduleDate, type CmmsEffect, type CmmsView, type TicketEdit } from "./cmmsOperations.js";
import { renderCmmsRead } from "./cmmsSpeech.js";
import type { RecordReply } from "./recordConversation.js";
import { DEFAULT_NUMBER_SPEECH, type NumberSpeech } from "./numberSpeech.js";
import type { SourcedRead } from "./sourceAnswers.js";
import type { FaultPhase, FaultDiscussion } from "./faultConversation.js";
import { registryCategoryName } from "./assetQuery.js";

function assignmentReadback(edit: TicketEdit, digits: (text: string) => string): string {
  const members = (value: string) => {
    const ids: unknown = JSON.parse(value);
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "number")) throw new Error("Invalid assignee readback");
    return ids.map(id => {
      const user = edit.roster?.find(user => user.id === id);
      if (!user) throw new Error("Missing assignee readback");
      return `${digits(user.name)}, ID ${digits(String(id))}`;
    }).join("; ") || "none";
  };
  return `${members(edit.before)} -> ${members(edit.after)}`;
}

export type MissingField = "machine" | "part" | "issue" | "quantity" | "ticket_id" | "note" | "value" | "technician_id";
export type OperationalReply =
  | SourcedRead
  | CmmsView
  | RecordReply
  | { kind: "greeting"; salutation?: "hello" | "morning" | "afternoon" | "evening" }
  | { kind: "voice_sample" }
  | { kind: "unsupported_operation"; operation: "delete_work_order" }
  | { kind: "request_preview"; machine: string; issue: string; priority?: string }
  | { kind: "assistant_help"; topic: "identity" }
  | { kind: "fault_help"; phase: FaultPhase; noise?: boolean; fragment?: boolean; acknowledged?: string;
      facts?: Pick<FaultDiscussion, "machine" | "description" | "onset" | "pattern">; noGuidance?: boolean; canReadHistory?: boolean;
      heardMachine?: string; machineChoices?: string[]; machineCandidate?: string; knownMachine?: string; acknowledgedObservation?: string;
      rejectedCandidate?: string;
      missingMachineCategory?: FaultDiscussion["missingMachineCategory"]; machineHelp?: FaultDiscussion["machineHelp"] }
  | { kind: "assistant_help"; topic: "capabilities"; documents: boolean; requests: boolean; internalRequests: boolean; cmmsWrites: boolean }
  | { kind: "clarification"; field: MissingField; choices: string[]; candidate?: string; match?: "missing" | "unknown" | "ambiguous"; exhausted?: boolean; mismatch?: boolean; heardIssue?: string; safety?: boolean; faultConflict?: boolean; identificationHelp?: boolean }
  | { kind: "stock"; label: string; quantity: number; recordId?: string; includeRecordId?: boolean }
  | { kind: "orders"; machine: string; orders: { id: number; issue: string | null; status?: string }[]; includeRecordId?: boolean }
  | { kind: "readback"; action: Action; step: number; challenge: Challenge | null; confirmWord: string; changed?: boolean }
  | { kind: "confirmation"; challenge: Challenge | null; confirmWord: string; denial?: "audio" | "source" | "verification" | "service"; expectedMachine?: string }
  | { kind: "cancelled"; confirmationLimit?: boolean }
  | { kind: "in_progress" | "nothing_pending" }
  | { kind: "unsupported"; reason: "parts" | "approval" | "writes_disabled" | "action" }
  | { kind: "cmms_error"; code: string; httpStatus?: number }
  | { kind: "outcome"; result: ExecResult; machine: string; partCount: number; effect?: CmmsEffect };

const GREETING: Record<Language, string> = {
  en: "Hi! How can I help?",
  hi: "नमस्ते! किस चीज़ में मदद करूँ?",
  mr: "नमस्कार. सांगा, काय मदत हवी आहे?",
  bn: "নমস্কার। বলুন, কী সাহায্য দরকার?",
  ta: "வணக்கம். என்ன உதவி வேண்டும் என்று சொல்லுங்கள்.",
  te: "నమస్కారం. మీకు ఏ సహాయం కావాలో చెప్పండి.",
};
const SALUTATIONS: Record<"morning" | "afternoon" | "evening", Record<Language, string>> = {
  morning: { en: "Good morning!", hi: "सुप्रभात!", mr: "शुभ सकाळ!", bn: "সুপ্রভাত!", ta: "காலை வணக்கம்!", te: "శుభోదయం!" },
  afternoon: { en: "Good afternoon!", hi: "नमस्ते!", mr: "नमस्कार!", bn: "শুভ অপরাহ্ণ!", ta: "மதிய வணக்கம்!", te: "నమస్కారం!" },
  evening: { en: "Good evening!", hi: "शुभ संध्या!", mr: "शुभ संध्याकाळ!", bn: "শুভ সন্ধ্যা!", ta: "மாலை வணக்கம்!", te: "శుభ సాయంత్రం!" },
};
const IDENTITY: Record<Language, string> = {
  en: "I'm Chaukas, your helpful companion in this plant. Tell me what's wrong; I'll help you keep things Chaukas.",
  hi: "मैं चौकस हूँ। इस प्लांट में आपकी मदद करती हूँ। क्या जानना है?",
  mr: "मी चौकस, या प्लांटमधील तुमची मदतनीस सोबती. काही अडचण असेल तर सांगा; सगळे चौकस ठेवायला मदत करेन.",
  bn: "আমি চৌকস, এই প্ল্যান্টে আপনার সহায়ক সঙ্গী। কোনো সমস্যা হলে বলুন; সব চৌকস রাখতে সাহায্য করব।",
  ta: "நான் சௌகஸ், இந்த ஆலையில் உங்கள் உதவித் துணை. சிக்கல் இருந்தால் சொல்லுங்கள்; கவனமாகச் செயல்பட உதவுவேன்.",
  te: "నేను చౌకస్, ఈ ప్లాంట్‌లో మీ సహాయక తోడు. సమస్య ఉంటే చెప్పండి; అప్రమత్తంగా ఉండేందుకు సహాయపడతాను.",
};
function assistantHelp(reply: Extract<OperationalReply, { kind: "assistant_help" }>, language: Language): string {
  if (reply.topic === "identity") return IDENTITY[language];
  const reads: Record<Language, string> = {
    en: "I can help with equipment and stock",
    hi: "मशीन और स्टॉक की जानकारी",
    mr: "तुमच्या व्याप्तीतील उपकरणे, वर्क ऑर्डर आणि नोंदवलेला साठा पाहू शकते",
    bn: "আপনার অনুমোদিত যন্ত্র, ওয়ার্ক অর্ডার ও নথিভুক্ত মজুতের তথ্য খুঁজতে পারি",
    ta: "உங்கள் அனுமதி வரம்பில் சாதனங்கள், வேலை ஆணைகள், பதிவான இருப்பைத் தேடலாம்",
    te: "మీ అనుమతి పరిధిలో పరికరాలు, వర్క్ ఆర్డర్లు, నమోదైన స్టాక్ వివరాలు చూడగలను",
  };
  const documents: Record<Language, string> = {
    en: ", approved-document questions",
    hi: ", approve हुए docs के जवाब",
    mr: ", आणि मंजूर प्लांट दस्तऐवजांतील उत्तरेही",
    bn: ", এবং অনুমোদিত প্ল্যান্টের নথি থেকে উত্তরও",
    ta: ", அங்கீகரித்த ஆலை ஆவணங்களிலிருந்து பதிலளிக்கலாம்",
    te: ", ఆమోదిత ప్లాంట్ పత్రాల నుంచి సమాధానాలూ ఇవ్వగలను",
  };
  const requests: Record<Language, string> = reply.internalRequests ? {
    en: ", confirmed maintenance requests",
    hi: ", confirm करने पर रिक्वेस्ट देने",
    mr: "; तुमच्या पुष्टीनंतर अभियंता पुनरावलोकनासाठी विनंतीही नोंदवू शकते",
    bn: "; আপনার নিশ্চিতকরণে ইঞ্জিনিয়ারের পর্যালোচনার জন্য অনুরোধও নথিভুক্ত করতে পারি",
    ta: "; உங்கள் உறுதிக்குப் பிறகு பொறியாளர் பரிசீலனைக்கு கோரிக்கையும் பதிவு செய்யலாம்",
    te: "; మీ నిర్ధారణతో ఇంజనీర్ సమీక్ష కోసం అభ్యర్థన కూడా నమోదు చేయగలను",
  } : {
    en: ", confirmed maintenance requests",
    hi: ", confirm करने पर रिक्वेस्ट देने",
    mr: "; तुमच्या पुष्टीनंतर देखभाल विनंतीही नोंदवू शकते",
    bn: "; আপনার নিশ্চিতকরণে রক্ষণাবেক্ষণের অনুরোধও জানাতে পারি",
    ta: "; உங்கள் உறுதிக்குப் பிறகு பராமரிப்புக் கோரிக்கையும் பதிவு செய்ய உதவலாம்",
    te: "; మీ నిర్ధారణతో నిర్వహణ అభ్యర్థన కూడా నమోదు చేయగలను",
  };
  const writes: Record<Language, string> = {
    en: ", enabled CMMS changes",
    hi: " और अनुमति वाले CMMS काम",
    mr: "; सक्षम सीएमएमएस बदलांना स्वतंत्र पुष्टी लागते",
    bn: "; সক্রিয় সিএমএমএস পরিবর্তনে আলাদা নিশ্চিতকরণ দরকার",
    ta: "; செயல்படுத்திய சிஎம்எம்எஸ் மாற்றங்களுக்குத் தனி உறுதி தேவை",
    te: "; అనుమతించిన సీఎంఎంఎస్ మార్పులకు ప్రత్యేక నిర్ధారణ అవసరం",
  };
  const followup: Record<Language, string> = {
    en: ". What shall we start with?",
    hi: " में मदद कर सकती हूँ। किससे शुरू करें?",
    mr: ". कशात मदत करू?",
    bn: "। কী সাহায্য দরকার?",
    ta: ". என்ன உதவி வேண்டும்?",
    te: ". ఏ సహాయం కావాలి?",
  };
  return [reads[language], reply.documents && documents[language], reply.requests && requests[language],
    reply.cmmsWrites && writes[language], followup[language]].filter(Boolean).join("");
}
const SAMPLE: Record<Language, string> = {
  en: "This is only a voice sample. Hello. Speak at a comfortable pace. No request has been submitted.",
  hi: "यह सिर्फ आवाज़ का नमूना है। कंप्रेसर one two। कोई रिक्वेस्ट नहीं भेजी गई है।",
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
  return challenge.kind === "record" ? "पुष्टीसाठी टिकट आयडीचे सर्व अंक वेगवेगळे सांगा."
    : challenge.kind === "quantity" ? "पुष्टीसाठी प्रमाण सांगा."
    : challenge.kind === "machine" ? "पुष्टीसाठी मशीनचे पूर्ण नाव किंवा अंक वेगवेगळे सांगा."
    : "पुष्टीसाठी पार्टचा क्रमांक किंवा पूर्ण नाव सांगा.";
}

function renderMarathiReply(reply: OperationalReply, numbers: Readonly<NumberSpeech>): string | null {
  const digits = (text: string) => spokenDigits(text, numbers.identifierLanguage);
  const quantity = (value: number, safety = false) => spokenQuantity(String(value), numbers.numberLanguage, safety);
  const machine = (label: string, safety = false) => spokenEquipment(label, "mr", safety, numbers);
  const fault = (text: string) => hasLanguageScript(text, "mr")
    ? `समस्या: ${spokenNumericText(text.trim(), numbers)}.` : `समस्या मूळ शब्दांत: "${spokenNumericText(text.trim(), numbers)}".`;
  switch (reply.kind) {
    case "fault_help": case "unsupported_operation": case "request_preview": return null;
    case "assistant_help": return assistantHelp(reply, "mr");
    case "greeting": return GREETING.mr;
    case "voice_sample": return SAMPLE.mr;
    case "clarification": {
      const heard = reply.heardIssue ? `${fault(reply.heardIssue)} अद्याप कोणतीही विनंती पाठवलेली नाही. ` : "";
      if (reply.faultConflict) return heard + "दोन्ही वेळा समस्या वेगळी ऐकू आली. समस्या पुन्हा सांगा.";
      if (reply.field === "ticket_id") return "टिकटचा पूर्ण सीएमएमएस आयडी अंक वेगवेगळे सांगून द्या.";
      if (reply.field === "note") return "कोणती नोंद जोडायची? तुमचे मूळ शब्द सांगा. हा पडताळलेला कामाचा पुरावा नाही.";
      if (reply.field === "value") return "या टिकटची नवीन स्थिती किंवा प्राधान्य सांगा.";
      if (reply.field === "technician_id") return "नियुक्तीसाठी विद्यमान सदस्याचा आयडी अंक वेगवेगळे सांगून द्या.";
      if (reply.exhausted) return "तपशील जुळले नाहीत. कोणतीही विनंती पाठवलेली नाही. पूर्ण नोंदणीकृत नाव आणि समस्या सांगून नवी विनंती करा.";
      if (reply.field === "issue") return heard + "मशीनमध्ये काय समस्या आहे? फक्त नाव किंवा क्रमांक नाही, समस्या सांगा.";
      if (reply.field === "quantity") return heard + "किती पार्ट हवे आहेत? प्रमाण सांगा.";
      const choices = reply.choices.map(label => reply.field === "machine" ? machine(label, reply.safety) : digits(label)).join(" किंवा ");
      return heard + (reply.mismatch ? "हे मशीनचे नाव आहे, पार्टचे नाही. " : "")
        + (choices ? `${choices} यांपैकी कोणते ${reply.field === "machine" ? "मशीन" : "पार्ट"}?`
          : `${reply.field === "machine" ? "मशीनचे" : "पार्टचे"} पूर्ण नोंदणीकृत नाव सांगा.`);
    }
    case "stock": return stockReply(reply, "mr", numbers);
    case "orders":
      if (!reply.orders.length) return `${machine(reply.machine)} साठी कोणताही उघडा कार्य आदेश नाही.`;
      return `${machine(reply.machine)} साठी ${quantity(reply.orders.length)} कार्य आदेश आहेत. `
        + `पहिला आदेश${reply.includeRecordId ? ` ${spokenWorkOrderId(String(reply.orders[0].id), numbers.identifierLanguage)}` : ""}: ${reply.orders[0].status && MARATHI_STATUS[reply.orders[0].status]
          ? MARATHI_STATUS[reply.orders[0].status] : "मूळ स्थिती स्क्रीनवर पाहा"}. संपूर्ण यादी स्क्रीनवर आहे.`;
    case "readback": {
      const a = reply.action;
      if (a.effect) return null;
      const ask = marathiConfirm(reply.challenge, reply.confirmWord);
      if (!ask) return null;
      const part = a.parts[reply.step];
      const line = part ? `${digits(part.partLabel)}, प्रमाण ${quantity(part.qty, true)}` : "";
      const equipment = machine(a.machineLabel, true);
      let text: string;
      if (a.edit) text = `टिकट ${digits(String(a.edit.ticketId))}, ${equipment}. ${a.edit.field === "assignees"
        ? `संपूर्ण नियुक्त सदस्य यादी: ${assignmentReadback(a.edit, digits)}`
        : `${a.edit.field === "status" ? "स्थिती" : "प्राधान्य"} ${a.edit.before} वरून ${a.edit.after} करायचे आहे.`
      } हा केवळ CMMS नोंदीचा बदल आहे, प्रत्यक्ष कामाचा पुरावा किंवा इंजिनिअरची मंजुरी नाही.`;
      else if (a.note) text = `टिकट ${digits(String(a.note.ticketId))}, ${equipment}. मूळ शब्दांत नोंद: "${spokenNumericText(a.note.note, numbers)}". ही ऑपरेटरची नोंद आहे, पडताळलेले प्रत्यक्ष काम किंवा इंजिनिअरची मंजुरी नाही.`;
      else if (a.name === "report_breakdown") text = reply.step === 0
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
      if (r.kind === "note" && r.ticketId) return `टिकट ${digits(String(r.ticketId))} वर नोंद सत्यापित झाली. हा प्रत्यक्ष कामाचा पुरावा किंवा इंजिनिअरची मंजुरी नाही.`;
      if (r.kind === "ticket_update" && r.ticketId) return `टिकट ${digits(String(r.ticketId))} मधील CMMS बदल सत्यापित झाला. ही प्रत्यक्ष कामाची किंवा इंजिनिअरची मंजुरी नाही.`;
      const ids = (Array.isArray(r.id) ? r.id : [r.id])
        .map(id => r.kind === "work_order" ? spokenWorkOrderId(String(id), numbers.identifierLanguage) : digits(String(id))).join(", ");
      if (r.kind === "approval") return `इंजिनिअरच्या मंजुरीसाठी विनंती ${ids} ${r.created ? "पाठवली" : "आधीच पाठवलेली आहे"}. मंजुरीपूर्वी काम करू नका.`;
      if (r.kind === "part_request") return `पार्ट विनंती ${ids} ${r.created ? "नोंदवली" : "आधीपासून आहे"}.`;
      if (r.kind !== "work_order") return null;
      return `कार्य आदेश ${ids}${r.created ? ` ${machine(reply.machine)} साठी तयार केला` : " आधीपासून आहे"}.`
        + (reply.partCount ? ` ${quantity(reply.partCount)} पार्ट विनंत्याही नोंदवल्या आहेत.` : "")
        + (r.externalStatus ? ` स्थिती: ${MARATHI_STATUS[r.externalStatus] ?? "मूळ स्थिती स्क्रीनवर पाहा"}.` : "")
        + (r.externalId ? " हा बिघाडाचा अहवाल आहे, इंजिनिअरची मंजुरी नाही." : "");
    }
    case "cmms": return null;
    case "record_read": return reply.text;
    case "sourced_answer": return reply.text;
  }
}

function confirm(challenge: Challenge | null, word: string): string | null {
  if (!challenge) return ["haan", "हाँ", "हां"].includes(word) ? "सही है तो हाँ कहिए, नहीं तो नहीं।" : null;
  return challenge.kind === "record" ? "confirm करने के लिए टिकट आईडी के सभी अंक अलग-अलग बोलिए।"
    : challenge.kind === "quantity" ? "confirm करने के लिए quantity बोलिए।"
    : challenge.kind === "machine" ? "confirm करने के लिए मशीन का पूरा नाम या अंक अलग-अलग बोलिए।"
    : "confirm करने के लिए पार्ट का नंबर या पूरा नाम बोलिए।";
}

/** Verified operational labels only; translation cannot change their underlying identities or quantities. */
export function operationalSpeechLabels(reply: OperationalReply | undefined, language: Language,
  numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): SpeechLabel[] {
  const labels: SpeechLabel[] = [];
  const add = (source: string, spoken: string) => {
    if (source) for (const value of new Set([source, spokenDigits(source),
      spokenEquipment(source, "en", false, numbers), spoken])) labels.push({ source: value, spoken });
  };
  const addId = (source: string) => {
    const spoken = spokenDigits(source, numbers.identifierLanguage);
    labels.push({ source, spoken }, { source: spoken, spoken });
  };
  if (reply?.kind === "readback") {
    for (const text of [reply.action.note?.note, reply.action.name === "report_breakdown" ? reply.action.issue : undefined]) {
      if (text) { const literal = spokenNumericText(text, numbers); add(literal, literal); }
    }
    if (reply.action.effect) {
      const effect = reply.action.effect;
      addId(String(effect.id));
      addId(String(effect.locationId));
      if (effect.operation === "update_pm_schedule") {
        for (const a of effect.assets) { add(a.name, spokenEquipment(a.name, language, false, numbers)); addId(String(a.id)); }
        add(scheduleDate(effect.before, true, numbers), scheduleDate(effect.before, true, numbers));
        add(scheduleDate(effect.after, true, numbers), scheduleDate(effect.after, true, numbers));
      } else for (const p of effect.parts) {
        add(p.name, spokenDigits(p.name, numbers.identifierLanguage)); addId(String(p.id));
        for (const n of [p.quantity, p.available, p.inStock, p.reserved]) {
          const value = spokenQuantity(String(n), numbers.numberLanguage); add(value, value);
        }
      }
    }
    if (reply.action.edit) {
      addId(String(reply.action.edit.ticketId));
      for (const user of reply.action.edit.roster ?? []) { add(user.name, user.name); addId(String(user.id)); }
    }
    if (reply.action.note) addId(String(reply.action.note.ticketId));
    add(reply.action.machineLabel, spokenEquipment(reply.action.machineLabel, language, true, numbers));
    for (const part of reply.action.parts) {
      add(part.partLabel, spokenDigits(part.partLabel, numbers.identifierLanguage));
      const value = spokenQuantity(String(part.qty), numbers.numberLanguage); add(value, value);
    }
  } else if (reply?.kind === "orders" || reply?.kind === "outcome") {
    add(reply.machine, spokenEquipment(reply.machine, language, false, numbers));
    const ids = reply.kind === "orders" ? reply.orders.map(order => order.id)
      : reply.result.ok && reply.result.kind === "work_order" && reply.result.id !== null
        ? Array.isArray(reply.result.id) ? reply.result.id : [reply.result.id] : [];
    for (const id of ids) if (id !== null) addId(String(id));
  } else if (reply?.kind === "clarification" && reply.field === "machine") {
    for (const choice of reply.choices) add(choice, spokenEquipment(choice, language, reply.safety, numbers));
  } else if (reply?.kind === "confirmation" && reply.expectedMachine) {
    add(reply.expectedMachine, spokenEquipment(reply.expectedMachine, language, true, numbers));
  } else if (reply?.kind === "stock" && reply.recordId) {
    addId(reply.recordId);
  }
  return labels;
}

function stockReply(reply: Extract<OperationalReply, { kind: "stock" }>, language: Language, numbers: Readonly<NumberSpeech>): string {
  const label = spokenDigits(reply.label, numbers.identifierLanguage), quantity = spokenQuantity(String(reply.quantity), numbers.numberLanguage);
  const summary: Record<Language, string> = {
    en: `${quantity} pieces of ${label} are available.`, hi: `${label} के ${quantity} पीस स्टॉक में हैं।`,
    mr: `${label} चे ${quantity} नग उपलब्ध आहेत.`, bn: `${label}-এর ${quantity}টি পাওয়া যায়।`,
    ta: `${label}: ${quantity} பாகங்கள் கிடைக்கின்றன.`, te: `${label}: ${quantity} భాగాలు అందుబాటులో ఉన్నాయి.`,
  };
  if (!reply.includeRecordId || !reply.recordId) return summary[language];
  const id = spokenDigits(reply.recordId, numbers.identifierLanguage);
  const suffix: Record<Language, string> = {
    en: `CMMS part ID: ${id}.`, hi: `सीएमएमएस पार्ट आईडी ${id} है।`, mr: `सीएमएमएस पार्ट आयडी ${id}.`,
    bn: `সিএমএমএস পার্ট আইডি ${id}।`, ta: `சிஎம்எம்எஸ் பாக அடையாளம் ${id}.`, te: `సిఎంఎంఎస్ భాగం ఐడీ ${id}.`,
  };
  return `${summary[language]} ${suffix[language]}`;
}

/** Only reviewed scaffolding is localised; verified number speech never changes the underlying identities. */
export function renderOperationalReply(reply: OperationalReply | undefined, language: Language,
  numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string | null {
  if (!reply) return null;
  if (reply.kind === "request_preview") {
    const prefix = { en: "Unsubmitted preview only; not confirmable.", hi: "सिर्फ मसौदा है; भेजा नहीं गया और पुष्टि से नहीं भेजा जा सकता।",
      mr: "फक्त मसुदा; पाठवलेला नाही आणि पुष्टी करून पाठवता येत नाही.", bn: "শুধু খসড়া; পাঠানো হয়নি, নিশ্চিত করে পাঠানো যাবে না।",
      ta: "வரைவு மட்டும்; அனுப்பப்படவில்லை, உறுதிப்படுத்தி அனுப்ப முடியாது.", te: "ముసాయిదా మాత్రమే; పంపలేదు, నిర్ధారణతో పంపలేరు." }[language];
    return `${prefix} ${spokenEquipment(reply.machine, language, false, numbers)}: "${reply.issue}".${reply.priority ? ` ${reply.priority}.` : ""}`;
  }
  if (reply.kind === "clarification" && reply.candidate) {
    const name = spokenEquipment(reply.candidate, numbers.numberLanguage, false, numbers);
    return { en: `Do you mean ${name}?`, hi: `क्या ${name} की बात कर रहे हैं?`, mr: `${name} म्हणायचे आहे का?`,
      bn: `আপনি কি ${name} বোঝাচ্ছেন?`, ta: `${name} என்பதைத்தான் சொல்கிறீர்களா?`, te: `${name} గురించే చెబుతున్నారా?` }[language];
  }
  if (reply.kind === "unsupported_operation") return {
    en: "I can't delete work orders in Chaukas. I can read their details.",
    hi: "चौकस में वर्क ऑर्डर डिलीट नहीं कर सकती। उसकी जानकारी पढ़ सकती हूँ।",
    mr: "चौकसमध्ये कार्य आदेश हटवता येत नाही. त्याचे तपशील वाचू शकते.",
    bn: "চৌকসে কাজের আদেশ মুছতে পারি না। তার বিবরণ পড়তে পারি।",
    ta: "சௌகஸில் வேலை ஆணைகளை நீக்க முடியாது. அவற்றின் விவரங்களைப் படிக்கலாம்.",
    te: "చౌకస్‌లో పని ఆదేశాలను తొలగించలేను. వాటి వివరాలను చదవగలను.",
  }[language];
  if (reply.kind === "greeting" && reply.salutation && reply.salutation !== "hello")
    return SALUTATIONS[reply.salutation][language];
  if (reply.kind === "fault_help") {
    if (language !== "en" && language !== "hi" && language !== "mr") return null;
    const hi = language === "hi", mr = language === "mr";
    const prompts: Record<FaultPhase, [string, string, string]> = {
      sound: ["What did it sound like: rattling, grinding, or something else you already heard?", "पहले सुनी आवाज़ कैसी थी: खड़खड़ाहट, घिसने जैसी, या कुछ और?", "आधी ऐकलेला आवाज कसा होता: खडखड, घासल्यासारखा, की आणखी काही?"],
      onset: ["When did you first notice that sound?", "यह आवाज़ पहली बार कब सुनी थी?", "हा आवाज पहिल्यांदा कधी ऐकला?"],
      machine: ["Which machine was it? I can read the registered names if you don't know its name or ID.", "कौनसी मशीन थी? नाम या आईडी याद नहीं तो दर्ज मशीनों की लिस्ट सुना सकती हूँ।", "कोणती मशीन होती? नाव किंवा आयडी आठवत नसेल तर नोंदणीकृत नावांची यादी वाचू शकते."],
      pattern: ["From what you already noticed, was it continuous or intermittent?", "पहले जो महसूस हुआ था, वह लगातार था या रुक-रुककर?", "आधी जाणवलेला आवाज सतत होता की मधूनमधून?"],
      history: ["You can share these observations with an engineer; no request was submitted. Would you like the machine's recorded history?", "ये बातें इंजीनियर को बता सकते हैं। कोई रिक्वेस्ट नहीं भेजी गई। मशीन की रिकॉर्ड हुई history सुननी है?", "ही निरीक्षणे अभियंत्याला सांगू शकता. कोणतीही रिक्वेस्ट पाठवलेली नाही. मशीनचा नोंदवलेला इतिहास ऐकायचा आहे का?"],
      report: ["Please say the machine and the full fault you want to report. Discussion alone does not create a request.", "रिक्वेस्ट के लिए मशीन और पूरी समस्या फिर बताइए। अभी कोई रिक्वेस्ट दर्ज नहीं हुई है।", "ज्या मशीनची समस्या नोंदवायची आहे, तिचे नाव आणि संपूर्ण समस्या पुन्हा सांगा. फक्त चर्चेतून रिक्वेस्ट तयार होत नाही."],
      changed: ["The session context changed. Please describe the symptom again.", "इस बातचीत की जानकारी बदल गई है। दिक्कत फिर बताइए।", "संभाषणातील माहिती बदलली आहे. समस्या पुन्हा सांगा."],
    };
    let prompt = prompts[reply.phase][mr ? 2 : hi ? 1 : 0];
    if (reply.phase === "machine" && reply.machineHelp) {
      const help = {
        list: ["I can read the registered names. Is a name or label already safely visible?",
          "दर्ज नामों की लिस्ट सुना सकती हूँ। कोई नाम या लेबल पहले से सुरक्षित जगह से दिख रहा है?",
          "नोंदवलेली नावे वाचू शकते. नाव किंवा लेबल आधीच सुरक्षित जागेवरून दिसत आहे का?"],
        supervisor: ["Please ask a supervisor or engineer for the registered name. No machine is selected.",
          "मशीन का दर्ज नाम सुपरवाइज़र या इंजीनियर से पूछिए। अभी कोई मशीन नहीं चुनी है।",
          "नोंदवलेले नाव पर्यवेक्षक किंवा अभियंत्याला विचारा. अजून कोणतीही मशीन निवडलेली नाही."],
        paused: ["I can't identify the machine without its registered name. We can continue when it's known.",
          "दर्ज नाम के बिना मशीन तय नहीं कर सकती। नाम मिलने पर आगे बात कर सकते हैं।",
          "नोंदवलेल्या नावाशिवाय मशीन ओळखता येत नाही. नाव समजल्यावर पुढे बोलू शकतो."],
      };
      prompt = help[reply.machineHelp][mr ? 2 : hi ? 1 : 0];
    } else if (reply.phase === "machine" && (reply.heardMachine || reply.machineCandidate)) {
      const heard = spokenEquipment(reply.heardMachine ?? "", numbers.numberLanguage, false, numbers);
      const names = reply.machineChoices?.map(name => spokenEquipment(name, numbers.numberLanguage, false, numbers)).join("; ");
      const candidate = reply.machineCandidate && spokenEquipment(reply.machineCandidate, numbers.numberLanguage, false, numbers);
      const category = reply.missingMachineCategory && registryCategoryName(reply.missingMachineCategory, language);
      // A motor is usually part of a machine: ask for the machine it belongs to.
      const component = reply.missingMachineCategory === "motor";
      const list = mr ? `${category ? `${category} चे नोंदवलेले नाव सापडले नाही. ` : ""}${component
        ? "ही मोटर कोणत्या मशीनमध्ये आहे? त्या मशीनचे नोंदवलेले नाव सांगा, किंवा " : ""}नोंदवलेल्या मशीनची यादी वाचू शकते.`
        : hi ? `${category ? `${category} का कोई दर्ज नाम नहीं मिला। ` : ""}${component
        ? "यह मोटर किस मशीन में लगी है? उस मशीन का दर्ज नाम बताइए, या " : ""}दर्ज मशीनों की लिस्ट सुना सकती हूँ।`
        : `${category ? `No registered ${category} names were found. ` : ""}${component
        ? "Which machine is this motor part of? Say that machine's registered name, or " : ""}I can read the registered machine names.`;
      prompt = candidate ? mr ? `${candidate} म्हणायचे आहे का?`
        : hi ? `क्या ${candidate} की बात कर रहे हैं?` : `Do you mean ${candidate}?`
        : mr ? `"${heard}" हे नाव नोंदीत सापडले नाही. ${names ? `इतर नोंदणीकृत नावे: ${names}. यापैकी कोणते असल्यास पूर्ण नाव सांगा.`
        : list}`
        : hi ? `"${heard}" नाम रिकॉर्ड में नहीं मिला। ${names ? `दूसरे दर्ज नाम: ${names}। इनमें से कोई है तो पूरा नाम बताइए।`
        : list}`
        : `I couldn't find "${heard}" in the records. ${names ? `Other registered names: ${names}. Say the full name if it's one of these.`
          : list}`;
    }
    if (reply.phase === "history" && reply.canReadHistory === false)
      prompt = mr ? "ही निरीक्षणे अभियंत्याला सांगू शकता. कोणतीही रिक्वेस्ट पाठवलेली नाही."
        : hi ? "ये बातें इंजीनियर को बता सकते हैं। कोई रिक्वेस्ट नहीं भेजी गई।"
        : "You can share these observations with an engineer; no request was submitted.";
    if (reply.noise === false && reply.phase === "sound")
      prompt = mr ? "समस्येबद्दल आतापर्यंत काय पाहिले किंवा ऐकले होते?"
        : hi ? "समस्या के बारे में अब तक क्या देखा या सुना था?" : "What have you already noticed about the problem?";
    if (reply.noise === false && reply.phase === "onset")
      prompt = mr ? "हे पहिल्यांदा कधी जाणवले?" : hi ? "यह पहली बार कब महसूस हुआ था?" : "When did you first notice it?";
    if (reply.fragment) prompt = (mr ? "वर्णन स्पष्ट झाले नाही. " : hi ? "बात साफ़ नहीं हुई। " : "I didn't get a clear description. ") + prompt;
    if (reply.acknowledged) prompt = (mr ? "वेळ नोंदवली आहे: " : hi ? "समय नोट है: " : "Time noted: ")
      + spokenNumericText(reply.acknowledged, numbers) + " " + prompt;
    if (reply.acknowledgedObservation) prompt = (mr ? "तुम्ही सांगितले: " : hi ? "आपने कहा: " : "You said: ")
      + spokenNumericText(reply.acknowledgedObservation, numbers) + " " + prompt;
    if (reply.rejectedCandidate) {
      const name = spokenEquipment(reply.rejectedCandidate, numbers.numberLanguage, false, numbers);
      prompt = (mr ? `ठीक आहे, ${name} नाही. ` : hi ? `ठीक है, ${name} नहीं। ` : `Okay, not ${name}. `) + prompt;
    }
    if (reply.knownMachine) {
      const name = spokenEquipment(reply.knownMachine, numbers.numberLanguage, false, numbers);
      prompt = (mr ? `आपण "${name}" बद्दल बोलत आहोत. ` : hi ? `हम "${name}" की बात कर रहे हैं। ` : `"${name}" is already identified for this discussion. `) + prompt;
    }
    const labels = mr ? ["मशीन", "तुम्ही सांगितले", "वेळ", "स्वरूप"]
      : hi ? ["मशीन", "आपने बताया", "समय", "और"] : ["Machine", "You described", "First noticed", "Pattern"];
    const facts = reply.facts;
    const values = facts ? [facts.machine, facts.description, facts.onset, facts.pattern] : [];
    const summary = values.flatMap((value, index) => !value || values.indexOf(value) !== index ? []
      : [`${labels[index]}: "${index === 0 ? spokenEquipment(value, numbers.numberLanguage, false, numbers) : spokenNumericText(value, numbers)}"`]).join(". ");
    const guidance = reply.noGuidance ? mr ? "या निरीक्षणांसाठी मंजूर दस्तऐवजांत तपासणीचे निर्देश सापडले नाहीत."
      : hi ? "approve हुए docs में इन बातों के लिए जाँच के निर्देश नहीं मिले।"
      : "Approved diagnostic guidance was not found for these observations." : "";
    return [summary && `${summary}.`, guidance, prompt].filter(Boolean).join(" ");
  }
  if (reply.kind === "record_read" || reply.kind === "sourced_answer") return reply.text;
  if (reply.kind === "clarification" && reply.faultConflict && language === "en")
    return "The fault details didn't match. Please say the full fault again.";
  if (reply.kind === "clarification" && reply.field === "machine" && reply.identificationHelp) {
    return {
      en: "If a name or asset label is already safely visible, what does it say? Otherwise I can read the accessible registered machines.",
      hi: "अगर सुरक्षित जगह से नाम या एसेट लेबल पहले से दिख रहा है, उस पर क्या लिखा है? नहीं तो दर्ज मशीनों की लिस्ट सुना सकती हूँ।",
      mr: "सुरक्षित जागेवरून नाव किंवा अॅसेट लेबल आधीच दिसत असेल, त्यावर काय लिहिले आहे? नसेल तर उपलब्ध नोंदणीकृत मशीनची यादी वाचू शकते.",
      bn: "নিরাপদ জায়গা থেকে নাম বা অ্যাসেট লেবেল আগে থেকেই দেখা গেলে, তাতে কী লেখা আছে? নইলে অনুমোদিত নথিভুক্ত মেশিনের তালিকা পড়তে পারি।",
      ta: "பாதுகாப்பான இடத்திலிருந்தே பெயர் அல்லது சாதன அடையாளம் ஏற்கனவே தெரிந்தால், அதில் என்ன உள்ளது? இல்லையெனில் அனுமதிக்கப்பட்ட பதிவு இயந்திரங்களின் பட்டியலை வாசிக்கலாம்.",
      te: "సురక్షితమైన చోటు నుంచే పేరు లేదా ఆస్తి లేబుల్ ఇప్పటికే కనిపిస్తే, దానిపై ఏముంది? లేకపోతే అందుబాటులోని నమోదిత యంత్రాల జాబితా చదవగలను.",
    }[language];
  }
  if (reply.kind === "clarification" && reply.field === "machine" && reply.match && !reply.exhausted && !reply.faultConflict) {
    const choices = reply.choices.map(name => spokenEquipment(name, language, reply.safety, numbers)).join(" / ");
    const prompts: Record<Language, string> = reply.match === "ambiguous" ? {
      en: `These names match: ${choices}. Say the full machine name or ID. You may name another machine or ask to list registered machines.`,
      hi: `मुझे ये नाम मिले: ${choices}। किस मशीन की बात कर रहे हैं? पूरा नाम या आईडी बताइए। दूसरी मशीन का नाम या दर्ज मशीनों की लिस्ट भी पूछ सकते हैं।`,
      mr: `हे नाव जुळते: ${choices}. मशीनचे पूर्ण नाव किंवा आयडी सांगा. दुसरे मशीन सांगू शकता किंवा नोंदणीकृत मशीनची यादी विचारा.`,
      bn: `এই নামগুলি মেলে: ${choices}। পুরো মেশিনের নাম বা আইডি বলুন। অন্য মেশিন বা নথিভুক্ত তালিকা চাইতে পারেন।`,
      ta: `பொருந்தும் பெயர்கள்: ${choices}. முழுப் பெயர் அல்லது அடையாளம் கூறுங்கள். வேறு இயந்திரம் அல்லது பதிவுப் பட்டியலைக் கேட்கலாம்.`,
      te: `సరిపోలిన పేర్లు: ${choices}. పూర్తి పేరు లేదా ఐడీ చెప్పండి. వేరే యంత్రం లేదా నమోదైన జాబితాను అడగవచ్చు.`,
    } : {
      en: `${reply.match === "unknown" ? "That machine was not found in the authorised registry. " : ""}Which machine is it? If you don't know its name or ID, I can read the accessible registered machines.${reply.heardIssue ? " Machine-specific checks need applicable approved guidance." : ""}`,
      hi: `${reply.match === "unknown" ? "यह मशीन आपकी लिस्ट में नहीं मिली। " : ""}किस मशीन की बात है? नाम या आईडी नहीं पता तो दर्ज मशीनों की लिस्ट सुना सकती हूँ।${reply.heardIssue ? " इस मशीन की जाँच के लिए उस पर लागू approve हुए निर्देश चाहिए।" : ""}`,
      mr: `${reply.match === "unknown" ? "हे मशीन अधिकृत नोंदीत सापडले नाही. " : ""}मशीनचे पूर्ण नोंदणीकृत नाव किंवा आयडी सांगा, किंवा मशीनची यादी विचारा.`,
      bn: `${reply.match === "unknown" ? "মেশিনটি অনুমোদিত নথিতে মেলেনি। " : ""}পুরো নিবন্ধিত নাম বা আইডি বলুন, অথবা মেশিনের তালিকা চান।`,
      ta: `${reply.match === "unknown" ? "அந்த இயந்திரம் அனுமதிக்கப்பட்ட பதிவில் இல்லை. " : ""}முழுப் பதிவுப் பெயர் அல்லது அடையாளம் கூறுங்கள், அல்லது இயந்திரப் பட்டியலைக் கேளுங்கள்.`,
      te: `${reply.match === "unknown" ? "ఆ యంత్రం అనుమతించిన రిజిస్ట్రీలో దొరకలేదు. " : ""}పూర్తి నమోదైన పేరు లేదా ఐడీ చెప్పండి, లేదా యంత్రాల జాబితా అడగండి.`,
    };
    return prompts[language];
  }
  if (reply.kind === "assistant_help") return assistantHelp(reply, language);
  if (reply.kind === "greeting") return GREETING[language];
  if (reply.kind === "voice_sample") return SAMPLE[language];
  if (reply.kind === "stock") return stockReply(reply, language, numbers);
  if (reply.kind === "cmms") {
    return renderCmmsRead(reply, language, numbers);
  }
  if (language === "mr") return renderMarathiReply(reply, numbers);
  if (language === "en" && reply.kind === "readback") {
    const step = readbackSteps(reply.action, { confirmWord: reply.confirmWord,
      challenge: reply.challenge ? { ...reply.challenge, step: reply.step } : null, natural: true, numbers })[reply.step];
    return step ? `${reply.changed ? "The details changed. " : ""}${step.text}` : null;
  }
  if (language === "en" && reply.kind === "confirmation") {
    if (reply.denial === "service") return "Confirmation verification is unavailable. Nothing was submitted. Wait before trying again, or say no to cancel.";
    const prefix = reply.denial === "source" ? "The complete fresh answer could not be linked to its recording. Nothing was submitted. "
      : reply.denial === "audio" ? "The answer audio was incomplete, unclear or too short. Nothing was submitted. "
      : reply.denial === "verification" ? "The independent confirmation hearings did not verify the same answer. Nothing was submitted. " : "";
    return prefix + (reply.expectedMachine
      ? `To confirm, say ${spokenEquipment(reply.expectedMachine, "en", true, numbers)}, or say no to cancel.`
      : reply.challenge ? `To confirm, say the ${reply.challenge.prompt}.` : `Say ${reply.confirmWord} only after the complete readback.`);
  }
  if (language === "en" && reply.kind === "outcome" && reply.result.ok && reply.result.id !== null) {
    const r = reply.result, id = (value: string | number) => spokenDigits(String(value), numbers.identifierLanguage);
    const ids = (Array.isArray(r.id) ? r.id : [r.id]).filter((value): value is number => value !== null).map(id).join(", ");
    if (reply.effect) return effectReceiptText(reply.effect, numbers);
    if (r.kind === "note" || r.kind === "ticket_update") return `Ticket ${id(r.ticketId ?? String(r.id))}: ${r.kind === "note" ? "reported note" : "CMMS metadata change"} verified. Not physical-work verification or engineer approval.`;
    if (r.kind === "work_order") return `Work order ${ids} ${r.created ? "created" : "already exists"} for ${spokenEquipment(reply.machine, "en", false, numbers)}.`
      + (reply.partCount ? ` ${spokenQuantity(String(reply.partCount), numbers.numberLanguage)} part requests recorded.` : "")
      + (r.externalStatus ? ` Recorded status: ${r.externalStatus}.` : "") + " Not engineer approval.";
    if (r.kind === "part_request") return `Part request ${ids} ${r.created ? "recorded" : "already exists"}.`;
    if (r.kind === "approval") return `Approval request ${ids} ${r.created ? "submitted" : "already exists"}. Wait for engineer approval before work.`;
  }
  if (language !== "hi") return null;
  const digits = (text: string) => spokenDigits(text, numbers.identifierLanguage);
  const quantity = (value: number, safety = false) => spokenQuantity(String(value), numbers.numberLanguage, safety);
  const machine = (label: string, safety = false) => spokenEquipment(label, "hi", safety, numbers);
  switch (reply.kind) {
    case "clarification": {
      const which = reply.field === "machine" ? "मशीन" : "पार्ट";
      const choices = reply.choices.map(label => reply.field === "machine" ? machine(label, reply.safety) : digits(label)).join(" या ");
      if (reply.heardIssue && !hasLanguageScript(reply.heardIssue, "hi")) return null;
      const heard = reply.heardIssue ? `आपने बताया: ${spokenNumericText(reply.heardIssue, numbers)}। अभी कोई रिक्वेस्ट नहीं भेजी गई है। ` : "";
      if (reply.faultConflict) return heard + "दोनों बार समस्या अलग सुनी गई। समस्या फिर से बताइए।";
      if (reply.exhausted) return "नाम नहीं मिला। कोई रिक्वेस्ट नहीं भेजी गई है। पूरा दर्ज नाम बताकर नई रिक्वेस्ट दें।";
      if (reply.field === "issue") return heard + "मशीन में क्या दिक्कत आ रही है? समस्या अपने शब्दों में बताइए, सिर्फ नंबर नहीं।";
      if (reply.field === "ticket_id") return "टिकट की पूरी CMMS आईडी के अंक अलग-अलग बोलिए।";
      if (reply.field === "note") return "क्या नोट जोड़ना है? अपने पूरे शब्द बताइए। यह काम होने का सबूत नहीं है।";
      if (reply.field === "value") return "इस टिकट का नया status या priority बताइए।";
      if (reply.field === "technician_id") return "किस मौजूदा सदस्य को assign करना है? उसकी आईडी के सभी अंक अलग-अलग बोलिए।";
      if (reply.field === "quantity") return heard + "कितने पार्ट चाहिए? quantity बता दीजिए।";
      return heard + `${reply.mismatch ? "यह मशीन का नाम है, पार्ट का नहीं। " : ""}${choices ? `${choices} में से कौन ${reply.field === "machine" ? "सी" : "सा"} ${which}?` : `${which} का पूरा दर्ज नाम बताइए।`}`;
    }
    case "orders":
      if (!reply.orders.length) return `${machine(reply.machine)} के लिए कोई खुला वर्क ऑर्डर नहीं है।`;
      if (reply.orders.some(order => !order.status || !STATUS[order.status])) return null;
      return `${machine(reply.machine)} के ${quantity(reply.orders.length)} खुले वर्क ऑर्डर हैं। `
        + `पहला वर्क ऑर्डर${reply.includeRecordId ? ` ${spokenWorkOrderId(String(reply.orders[0].id), numbers.identifierLanguage)}` : ""}: ${STATUS[reply.orders[0].status!]}। पूरी लिस्ट स्क्रीन पर है।`;
    case "readback": {
      const a = reply.action;
      if (a.effect) return null;
      if (a.name === "report_breakdown" && !hasLanguageScript(a.issue, "hi")) return null;
      const ask = confirm(reply.challenge, reply.confirmWord);
      if (!ask) return null;
      const part = a.parts[reply.step];
      const line = part ? `${digits(part.partLabel)}, quantity ${quantity(part.qty, true)}` : "";
      const equipment = machine(a.machineLabel, true);
      let text: string;
      if (a.edit) text = `टिकट ${digits(String(a.edit.ticketId))}, ${equipment}। ${a.edit.field === "assignees"
        ? `assign किए गए सदस्यों की पूरी लिस्ट: ${assignmentReadback(a.edit, digits)}`
        : `${a.edit.field === "status" ? "status" : "priority"} ${a.edit.before} से ${a.edit.after} करनी है।`
      } यह सिर्फ CMMS रिकॉर्ड का बदलाव है। इससे असल काम होने या इंजीनियर की मंजूरी का सबूत नहीं मिलता।`;
      else if (a.note) text = `टिकट ${digits(String(a.note.ticketId))}, ${equipment}। आपके शब्दों में नोट: "${spokenNumericText(a.note.note, numbers)}"। यह ऑपरेटर की रिपोर्ट है। इससे असल काम होने या इंजीनियर की मंजूरी का सबूत नहीं मिलता।`;
      else if (a.name === "report_breakdown") {
        text = reply.step === 0 ? `${equipment}। समस्या: ${spokenNumericText(a.issue.trim(), numbers)}।${line ? ` ${line}।` : ""}` : `${line}।`;
      } else if (a.name === "request_part") {
        text = `${line}${reply.step === 0 && a.machineId ? `, ${equipment} के लिए` : ""}।`;
      } else if (a.name === "request_lockout") {
        text = `${equipment} के लिए लॉकआउट की रिक्वेस्ट। इसे इंजीनियर की मंजूरी चाहिए। मंजूरी से पहले काम न करें।`;
      } else return null;
      return `${reply.changed ? "जानकारी बदल गई है। " : ""}${text} ${ask}`;
    }
    case "confirmation": {
      if (reply.denial === "service") return "confirm करने की जाँच अभी नहीं हो पा रही। रिक्वेस्ट नहीं भेजी गई। थोड़ी देर बाद कोशिश करें या नहीं कहकर रद्द करें।";
      if (reply.denial === "source") return "confirm करने का पूरा नया जवाब रिकॉर्डिंग से नहीं जुड़ पाया। मेरे बोलने के बाद एक पल रुककर पूरा जवाब दें। फिर दिक्कत हो तो कीबोर्ड से नई रिक्वेस्ट दें, या नहीं कहकर रद्द करें।";
      const prefix = reply.denial === "audio" ? "जवाब की आवाज़ पूरी, साफ़ या काफ़ी लंबी नहीं मिली। "
        : reply.denial === "verification" ? "अलग-अलग सुनकर की गई जाँच पूरी नहीं हुई, या दोनों बार जवाब एक जैसा नहीं मिला। " : "";
      const message = reply.expectedMachine
        ? `confirm करने के लिए ${machine(reply.expectedMachine, true)} बोलिए, या नहीं कहकर रद्द करें।`
        : confirm(reply.challenge, reply.confirmWord);
      return message === null ? null : prefix + message;
    }
    case "cancelled": return reply.confirmationLimit
      ? "कई बार जाँच के बाद भी जवाब पक्का नहीं हुआ। कोई रिक्वेस्ट नहीं भेजी गई है। रिक्वेस्ट रद्द कर दी। शोर कम होने पर फिर शुरू करें, या कीबोर्ड से नई रिक्वेस्ट दें।"
      : "ठीक है, रिक्वेस्ट रद्द कर दी।";
    case "in_progress": return "रिक्वेस्ट भेजी जा रही है। नतीजा आने तक इसे दोबारा न भेजें।";
    case "nothing_pending": return "अभी confirm करने के लिए कोई रिक्वेस्ट बाकी नहीं है।";
    case "unsupported":
      return reply.reason === "parts" ? "MaintainX में पार्ट रिक्वेस्ट अभी जुड़ी नहीं है। कोई रिक्वेस्ट नहीं भेजी गई। पार्ट के लिए मंज़ूर CMMS तरीका इस्तेमाल करें।"
        : reply.reason === "approval" ? "इंजीनियर की मंजूरी वाला तरीका अभी जुड़ा नहीं है। यह रिक्वेस्ट नहीं भेजी गई।"
        : reply.reason === "writes_disabled" ? "MaintainX में रिक्वेस्ट भेजना अभी बंद है। कोई रिक्वेस्ट नहीं भेजी गई।"
        : "यह काम अभी यहाँ नहीं हो सकता। कोई रिक्वेस्ट नहीं भेजी गई।";
    case "cmms_error":
      return `MaintainX से नतीजा नहीं मिला। error: ${reply.code}${reply.httpStatus ? `, HTTP ${digits(String(reply.httpStatus))}` : ""}। रिक्वेस्ट पूरी हुई या नहीं, यह पक्का नहीं हुआ है।`;
    case "outcome": {
      const r = reply.result;
      if (!r.ok) {
        if (r.kind === "unknown") return "अभी रिक्वेस्ट का नतीजा पक्का नहीं है। इसे दोबारा न भेजें। पहले CMMS में इसका मिलान करें।";
        return null;
      }
      if (r.id === null) return null;
      if (r.kind === "note" && r.ticketId) return `टिकट ${digits(String(r.ticketId))} पर नोट रिकॉर्ड में मिल गया। इससे असल काम होने या इंजीनियर की मंजूरी का सबूत नहीं मिलता।`;
      if (r.kind === "ticket_update" && r.ticketId) return `टिकट ${digits(String(r.ticketId))} में CMMS बदलाव की जाँच हो गई। इससे असल काम होने या इंजीनियर की मंजूरी का सबूत नहीं मिलता।`;
      const ids = (Array.isArray(r.id) ? r.id : [r.id])
        .map(id => r.kind === "work_order" ? spokenWorkOrderId(String(id), numbers.identifierLanguage) : digits(String(id))).join(", ");
      if (r.kind === "approval") return `इंजीनियर की मंजूरी के लिए रिक्वेस्ट ${ids} ${r.created ? "भेज दी" : "पहले ही भेजी गई है"}। मंजूरी से पहले काम न करें।`;
      if (r.kind === "part_request") return `पार्ट रिक्वेस्ट ${ids} ${r.created ? "बना दी" : "पहले से मौजूद है"}।`;
      if (r.kind !== "work_order" || r.id === null) return null;
      const status = r.externalStatus ? STATUS[r.externalStatus] : undefined;
      if (r.externalStatus && !status) return null;
      return `वर्क ऑर्डर ${ids}${r.created ? ` ${machine(reply.machine)} के लिए बना दिया` : " पहले से मौजूद है"}।`
        + (reply.partCount ? ` ${quantity(reply.partCount)} पार्ट रिक्वेस्ट भी दर्ज हैं।` : "")
        + (status ? ` status: ${status}।` : "") + (r.externalId ? " यह खराबी की रिपोर्ट है, इंजीनियर की मंजूरी नहीं।" : "");
    }
  }
}
