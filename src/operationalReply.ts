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
  | { kind: "greeting" | "voice_sample" }
  | { kind: "assistant_help"; topic: "identity" }
  | { kind: "assistant_help"; topic: "capabilities"; documents: boolean; requests: boolean; internalRequests: boolean; cmmsWrites: boolean }
  | { kind: "clarification"; field: MissingField; choices: string[]; match?: "missing" | "unknown" | "ambiguous"; exhausted?: boolean; mismatch?: boolean; heardIssue?: string; safety?: boolean; faultConflict?: boolean }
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
  en: "Hi, I'm Chaukas. What would you like help with at the plant?",
  hi: "नमस्ते, मैं चौकस हूँ। बताइए, प्लांट में किस चीज़ में मदद करूँ?",
  mr: "नमस्कार. सांगा, काय मदत हवी आहे?",
  bn: "নমস্কার। বলুন, কী সাহায্য দরকার?",
  ta: "வணக்கம். என்ன உதவி வேண்டும் என்று சொல்லுங்கள்.",
  te: "నమస్కారం. మీకు ఏ సహాయం కావాలో చెప్పండి.",
};
const IDENTITY: Record<Language, string> = {
  en: "I'm Chaukas, your helpful companion in this plant. Tell me what's wrong; I'll help you keep things Chaukas.",
  hi: "मैं चौकस हूँ—इस प्लांट में आपकी मददगार हमसफ़र। कोई दिक्कत हो, बताइए; सब चौकस रखने में आपकी मदद करूँगी।",
  mr: "मी चौकस, या प्लांटमधील तुमची मदतनीस सोबती. काही अडचण असेल तर सांगा; सगळे चौकस ठेवायला मदत करेन.",
  bn: "আমি চৌকস, এই প্ল্যান্টে আপনার সহায়ক সঙ্গী। কোনো সমস্যা হলে বলুন; সব চৌকস রাখতে সাহায্য করব।",
  ta: "நான் சௌகஸ், இந்த ஆலையில் உங்கள் உதவித் துணை. சிக்கல் இருந்தால் சொல்லுங்கள்; கவனமாகச் செயல்பட உதவுவேன்.",
  te: "నేను చౌకస్, ఈ ప్లాంట్‌లో మీ సహాయక తోడు. సమస్య ఉంటే చెప్పండి; అప్రమత్తంగా ఉండేందుకు సహాయపడతాను.",
};
function assistantHelp(reply: Extract<OperationalReply, { kind: "assistant_help" }>, language: Language): string {
  if (reply.topic === "identity") return IDENTITY[language];
  const reads: Record<Language, string> = {
    en: "I'm Chaukas. I can look up equipment, recorded work orders and current recorded stock within your authorised scope.",
    hi: "मैं चौकस हूँ। आपकी पहुँच वाली मशीनों, दर्ज वर्क ऑर्डर और मौजूदा दर्ज स्टॉक की जानकारी दे सकती हूँ।",
    mr: "मी चौकस. तुमच्या अधिकृत व्याप्तीतील उपकरणे, नोंदवलेले वर्क ऑर्डर आणि सध्याचा नोंदवलेला साठा पाहू शकते.",
    bn: "আমি চৌকস। আপনার অনুমোদিত পরিসরে যন্ত্র, নথিভুক্ত ওয়ার্ক অর্ডার ও বর্তমান নথিভুক্ত মজুতের তথ্য দিতে পারি।",
    ta: "நான் சௌகஸ். உங்கள் அனுமதி வரம்பில் சாதனங்கள், பதிவான வேலை ஆணைகள், தற்போதைய பதிவான இருப்பைத் தேடலாம்.",
    te: "నేను చౌకస్. మీ అనుమతి పరిధిలో పరికరాలు, నమోదైన వర్క్ ఆర్డర్లు, ప్రస్తుత నమోదైన స్టాక్ వివరాలు చూడగలను.",
  };
  const documents: Record<Language, string> = {
    en: "I can answer questions from accessible approved plant documents.",
    hi: "आपकी पहुँच वाले मंज़ूर प्लांट दस्तावेज़ों से सवालों के जवाब खोज सकती हूँ।",
    mr: "उपलब्ध मंजूर प्लांट दस्तऐवजांवरून प्रश्नांची उत्तरे देऊ शकते.",
    bn: "আপনার অনুমোদিত প্ল্যান্টের নথি থেকে প্রশ্নের উত্তর দিতে পারি।",
    ta: "அணுக அனுமதிக்கப்பட்ட அங்கீகரித்த ஆலை ஆவணங்களிலிருந்து பதிலளிக்கலாம்.",
    te: "మీకు అందుబాటులో ఉన్న ఆమోదిత ప్లాంట్ పత్రాల నుంచి సమాధానాలు ఇవ్వగలను.",
  };
  const requests: Record<Language, string> = reply.internalRequests ? {
    en: "After full readback and your confirmation, I can record a maintenance request for engineer review, not submit it to CMMS.",
    hi: "पूरे विवरण दोहराकर आपकी पुष्टि लेने के बाद इंजीनियर के रिव्यू के लिए मेंटेनेंस रिक्वेस्ट दर्ज कर सकती हूँ; इससे सीएमएमएस में वर्क ऑर्डर नहीं बनता।",
    mr: "संपूर्ण तपशील वाचून तुमची पुष्टी घेतल्यावर अभियंता पुनरावलोकनासाठी देखभाल विनंती नोंदवू शकते; त्यामुळे सीएमएमएस ऑर्डर बनत नाही.",
    bn: "পুরো বিবরণ পড়ে আপনার নিশ্চিতকরণের পরে ইঞ্জিনিয়ারের পর্যালোচনার জন্য রক্ষণাবেক্ষণের অনুরোধ নথিভুক্ত করতে পারি; এতে সিএমএমএসে অর্ডার তৈরি হয় না।",
    ta: "முழு விவரங்களை வாசித்து உங்கள் உறுதிக்குப் பிறகு பொறியாளர் பரிசீலனைக்கு பராமரிப்புக் கோரிக்கையைப் பதிவு செய்யலாம்; இது சிஎம்எம்எஸ் சமர்ப்பிப்பு அல்ல.",
    te: "పూర్తి వివరాలు చదివి మీ నిర్ధారణ తర్వాత ఇంజనీర్ సమీక్ష కోసం నిర్వహణ అభ్యర్థన నమోదు చేయగలను; ఇది సీఎంఎంఎస్ సమర్పణ కాదు.",
  } : {
    en: "I can help report maintenance requests after full readback and your confirmation.",
    hi: "पूरी बात दोहराकर आपकी पुष्टि के बाद रखरखाव अनुरोध दर्ज करने में मदद कर सकती हूँ।",
    mr: "संपूर्ण तपशील वाचून तुमची पुष्टी घेतल्यावर देखभाल विनंती नोंदवायला मदत करू शकते.",
    bn: "পুরো বিবরণ পড়ে আপনার নিশ্চিতকরণের পরে রক্ষণাবেক্ষণের অনুরোধ জানাতে সাহায্য করতে পারি।",
    ta: "முழு விவரங்களை வாசித்து உங்கள் உறுதிக்குப் பிறகு பராமரிப்புக் கோரிக்கையைப் பதிவு செய்ய உதவலாம்.",
    te: "పూర్తి వివరాలు చదివి మీ నిర్ధారణ తర్వాత నిర్వహణ అభ్యర్థన నమోదు చేయడంలో సహాయపడగలను.",
  };
  const writes: Record<Language, string> = {
    en: "This engineer session can request enabled synthetic CMMS changes, but every change needs fresh scope checks, readback and separate confirmation; internal approval alone never submits it.",
    hi: "इस इंजीनियर सत्र में केवल सक्षम सिंथेटिक सीएमएमएस बदलाव माँगे जा सकते हैं; हर बदलाव में ताज़ा दायरा जाँच, दोहराए गए विवरण और अलग पुष्टि ज़रूरी है। केवल आंतरिक मंज़ूरी से बदलाव नहीं भेजा जाता।",
    mr: "या अभियंता सत्रात फक्त सक्षम कृत्रिम सीएमएमएस बदल मागता येतात; प्रत्येक बदलासाठी ताजी व्याप्ती तपासणी, तपशील वाचन आणि स्वतंत्र पुष्टी आवश्यक आहे. अंतर्गत मंजुरीने बदल पाठवला जात नाही.",
    bn: "এই ইঞ্জিনিয়ার সেশনে কেবল সক্রিয় কৃত্রিম সিএমএমএস পরিবর্তন চাওয়া যায়; প্রতিবার নতুন পরিসর যাচাই, বিবরণ পাঠ ও আলাদা নিশ্চিতকরণ দরকার। শুধু অভ্যন্তরীণ অনুমোদনে জমা হয় না।",
    ta: "இந்தப் பொறியாளர் அமர்வில் செயல்படுத்திய செயற்கை சிஎம்எம்எஸ் மாற்றங்களை மட்டும் கோரலாம்; ஒவ்வொன்றுக்கும் புதிய வரம்புச் சோதனை, விவர வாசிப்பு, தனி உறுதி தேவை. உள் ஒப்புதல் மட்டும் சமர்ப்பிக்காது.",
    te: "ఈ ఇంజనీర్ సెషన్‌లో అనుమతించిన కృత్రిమ సీఎంఎంఎస్ మార్పులే కోరవచ్చు; ప్రతిసారీ తాజా పరిధి తనిఖీ, వివరాల పఠనం, ప్రత్యేక నిర్ధారణ అవసరం. అంతర్గత ఆమోదం మాత్రమే సమర్పణ కాదు.",
  };
  const limits: Record<Language, string> = {
    en: "I do not authorise physical work or safety clearance.",
    hi: "मैं भौतिक काम या सुरक्षा क्लीयरेंस की अनुमति नहीं देती।",
    mr: "मी प्रत्यक्ष कामाची किंवा सुरक्षा परवानगी देत नाही.",
    bn: "আমি সরাসরি কাজ বা নিরাপত্তার ছাড়পত্র দিই না।",
    ta: "நேரடிப் பணிக்கோ பாதுகாப்பு அனுமதிக்கோ நான் அதிகாரம் வழங்குவதில்லை.",
    te: "నేను భౌతిక పనికి లేదా భద్రతా క్లియరెన్స్‌కు అనుమతి ఇవ్వను.",
  };
  return [reads[language], reply.documents && documents[language], reply.requests && requests[language],
    reply.cmmsWrites && writes[language], limits[language]].filter(Boolean).join(" ");
}
const SAMPLE: Record<Language, string> = {
  en: "This is only a voice sample. Hello. Speak at a comfortable pace. No request has been submitted.",
  hi: "यह सिर्फ आवाज़ का नमूना है। कंप्रेसर one two। कोई अनुरोध नहीं भेजा गया है।",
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
  return challenge.kind === "record" ? "पुष्टि के लिए टिकट आईडी के सभी अंक अलग-अलग बोलिए।"
    : challenge.kind === "quantity" ? "पुष्टि के लिए मात्रा बोलिए।"
    : challenge.kind === "machine" ? "पुष्टि के लिए मशीन का पूरा नाम या अंक अलग-अलग बोलिए।"
    : "पुष्टि के लिए पार्ट का नंबर या पूरा नाम बोलिए।";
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
    en: `${quantity} pieces of ${label} are available.`, hi: `${label} के ${quantity} पीस उपलब्ध हैं।`,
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
  if (reply.kind === "record_read" || reply.kind === "sourced_answer") return reply.text;
  if (reply.kind === "clarification" && reply.field === "machine" && reply.match && !reply.exhausted && !reply.faultConflict) {
    const choices = reply.choices.map(name => spokenEquipment(name, language, reply.safety, numbers)).join(" / ");
    const prompts: Record<Language, string> = reply.match === "ambiguous" ? {
      en: `These names match: ${choices}. Say the full machine name or ID. You may name another machine or ask to list registered machines.`,
      hi: `मुझे ये नाम मिले: ${choices}। किस मशीन की बात कर रहे हैं? उसका पूरा नाम या आईडी बताइए। दूसरी मशीन बता सकते हैं, या दर्ज मशीनों की सूची पूछ सकते हैं।`,
      mr: `हे नाव जुळते: ${choices}. मशीनचे पूर्ण नाव किंवा आयडी सांगा. दुसरे मशीन सांगू शकता किंवा नोंदणीकृत मशीनची यादी विचारा.`,
      bn: `এই নামগুলি মেলে: ${choices}। পুরো মেশিনের নাম বা আইডি বলুন। অন্য মেশিন বা নথিভুক্ত তালিকা চাইতে পারেন।`,
      ta: `பொருந்தும் பெயர்கள்: ${choices}. முழுப் பெயர் அல்லது அடையாளம் கூறுங்கள். வேறு இயந்திரம் அல்லது பதிவுப் பட்டியலைக் கேட்கலாம்.`,
      te: `సరిపోలిన పేర్లు: ${choices}. పూర్తి పేరు లేదా ఐడీ చెప్పండి. వేరే యంత్రం లేదా నమోదైన జాబితాను అడగవచ్చు.`,
    } : {
      en: `${reply.match === "unknown" ? "That machine was not found in the authorised registry. " : ""}Say the machine's full registered name or ID, or ask to list registered machines.`,
      hi: `${reply.match === "unknown" ? "यह मशीन आपकी पहुँच वाली सूची में नहीं मिली। " : ""}मशीन का पूरा दर्ज नाम या आईडी बताइए; चाहें तो दर्ज मशीनों की सूची पूछ सकते हैं।`,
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
      const heard = reply.heardIssue ? `मैंने समस्या सुनी: ${spokenNumericText(reply.heardIssue, numbers)}। अभी कोई अनुरोध नहीं भेजा गया है। ` : "";
      if (reply.faultConflict) return heard + "दोनों बार समस्या अलग सुनी गई। समस्या फिर से बताइए।";
      if (reply.exhausted) return "नाम नहीं मिल पाया। कोई अनुरोध नहीं भेजा गया है। पूरा पंजीकृत नाम लेकर नया अनुरोध करें।";
      if (reply.field === "issue") return heard + "मशीन में क्या दिक्कत आ रही है? समस्या अपने शब्दों में बताइए, सिर्फ नंबर नहीं।";
      if (reply.field === "ticket_id") return "टिकट की पूरी CMMS आईडी के अंक अलग-अलग बोलिए।";
      if (reply.field === "note") return "कौन सी टिप्पणी जोड़नी है? अपने पूरे मूल शब्द बताइए। यह सत्यापित काम का प्रमाण नहीं है।";
      if (reply.field === "value") return "इस टिकट की नई स्थिति या प्राथमिकता बताइए।";
      if (reply.field === "technician_id") return "नियुक्ति के लिए मौजूदा सदस्य की आईडी के सभी अंक अलग-अलग बोलिए।";
      if (reply.field === "quantity") return heard + "कितने पार्ट चाहिए? उनकी मात्रा बता दीजिए।";
      return heard + `${reply.mismatch ? "यह मशीन का नाम है, पार्ट का नहीं। " : ""}${choices ? `${choices} में से कौन ${reply.field === "machine" ? "सी" : "सा"} ${which}?` : `${which} का पूरा दर्ज नाम बताइए।`}`;
    }
    case "orders":
      if (!reply.orders.length) return `${machine(reply.machine)} के लिए कोई खुला कार्य आदेश नहीं है।`;
      if (reply.orders.some(order => !order.status || !STATUS[order.status])) return null;
      return `${machine(reply.machine)} के ${quantity(reply.orders.length)} खुले कार्य आदेश हैं। `
        + `पहला आदेश${reply.includeRecordId ? ` ${spokenWorkOrderId(String(reply.orders[0].id), numbers.identifierLanguage)}` : ""}: ${STATUS[reply.orders[0].status!]}। पूरी सूची स्क्रीन पर है।`;
    case "readback": {
      const a = reply.action;
      if (a.effect) return null;
      if (a.name === "report_breakdown" && !hasLanguageScript(a.issue, "hi")) return null;
      const ask = confirm(reply.challenge, reply.confirmWord);
      if (!ask) return null;
      const part = a.parts[reply.step];
      const line = part ? `${digits(part.partLabel)}, मात्रा ${quantity(part.qty, true)}` : "";
      const equipment = machine(a.machineLabel, true);
      let text: string;
      if (a.edit) text = `टिकट ${digits(String(a.edit.ticketId))}, ${equipment}। ${a.edit.field === "assignees"
        ? `नियुक्त सदस्यों की पूरी सूची: ${assignmentReadback(a.edit, digits)}`
        : `${a.edit.field === "status" ? "स्थिति" : "प्राथमिकता"} ${a.edit.before} से ${a.edit.after} करनी है।`
      } यह केवल CMMS रिकॉर्ड का बदलाव है, भौतिक काम का प्रमाण या इंजीनियर की मंजूरी नहीं।`;
      else if (a.note) text = `टिकट ${digits(String(a.note.ticketId))}, ${equipment}। मूल शब्दों में टिप्पणी: "${spokenNumericText(a.note.note, numbers)}"। यह ऑपरेटर की रिपोर्ट है, सत्यापित भौतिक काम या इंजीनियर की मंजूरी नहीं।`;
      else if (a.name === "report_breakdown") {
        text = reply.step === 0 ? `${equipment}। समस्या: ${spokenNumericText(a.issue.trim(), numbers)}।${line ? ` ${line}।` : ""}` : `${line}।`;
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
        if (r.kind === "unknown") return "अभी इस अनुरोध का नतीजा अनिश्चित है। इसे दोबारा न भेजें; पहले CMMS में इसका मिलान करें।";
        return null;
      }
      if (r.id === null) return null;
      if (r.kind === "note" && r.ticketId) return `टिकट ${digits(String(r.ticketId))} पर टिप्पणी सत्यापित हुई। यह भौतिक काम का प्रमाण या इंजीनियर की मंजूरी नहीं है।`;
      if (r.kind === "ticket_update" && r.ticketId) return `टिकट ${digits(String(r.ticketId))} में CMMS बदलाव सत्यापित हुआ। यह भौतिक काम या इंजीनियर की मंजूरी नहीं है।`;
      const ids = (Array.isArray(r.id) ? r.id : [r.id])
        .map(id => r.kind === "work_order" ? spokenWorkOrderId(String(id), numbers.identifierLanguage) : digits(String(id))).join(", ");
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
