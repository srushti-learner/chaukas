import type { CmmsView } from "./cmmsOperations.js";
import { type Language } from "./language.js";
import { spokenDigits, spokenReadNumber, spokenEquipment, spokenWorkOrderId } from "./readback.js";
import { approvedNumberSpeechMatches, DEFAULT_NUMBER_SPEECH, type NumberSpeech } from "./numberSpeech.js";
import { phrased, vary, type Phrase, type ReplyMemory, type Variants } from "./replyPhrasing.js";

const DETAILS: Record<Language, string> = {
  en: "You can ask me to read the details.", hi: "चाहें तो बाकी जानकारी भी सुना सकती हूँ।", mr: "हवे असल्यास तपशीलही ऐकू शकता.",
  bn: "চাইলে বিস্তারিতও শুনতে পারেন।", ta: "விரும்பினால் விவரங்களையும் கேட்கலாம்.", te: "కావాలంటే వివరాలు కూడా వినవచ్చు.",
};
/** Rotating offer to read more, so consecutive record reads do not end on the same sentence. */
const MORE_DETAILS: Variants<Phrase> = [
  { en: DETAILS.en, hi: DETAILS.hi, mr: DETAILS.mr },
  { en: "Want me to go through the details?", hi: "पूरी जानकारी सुनाऊँ?", mr: "पूर्ण तपशील सांगू का?" },
  { en: "I can read out the rest if that helps.", hi: "चाहें तो बाकी डिटेल भी बता दूँ।", mr: "हवे असल्यास बाकीचे तपशील वाचून दाखवते." },
];
const STATES: Record<Language, Record<string, string>> = {
  en: { OPEN: "open", IN_PROGRESS: "in progress", ON_HOLD: "on hold", DONE: "recorded complete", CANCELED: "cancelled", SKIPPED: "skipped" },
  hi: { OPEN: "खुला", IN_PROGRESS: "काम जारी", ON_HOLD: "रुका हुआ", DONE: "रिकॉर्ड में पूरा दर्ज", CANCELED: "रद्द", SKIPPED: "छोड़ा गया" },
  mr: { OPEN: "उघडा", IN_PROGRESS: "काम सुरू", ON_HOLD: "स्थगित", DONE: "नोंदीत पूर्ण", CANCELED: "रद्द", SKIPPED: "वगळलेला" },
  bn: { OPEN: "খোলা", IN_PROGRESS: "কাজ চলছে", ON_HOLD: "স্থগিত", DONE: "নথিতে সম্পূর্ণ", CANCELED: "বাতিল", SKIPPED: "বাদ দেওয়া" },
  ta: { OPEN: "திறந்துள்ளது", IN_PROGRESS: "நடைபெறுகிறது", ON_HOLD: "நிறுத்தப்பட்டுள்ளது", DONE: "பதிவில் முடிந்துள்ளது", CANCELED: "ரத்தானது", SKIPPED: "தவிர்க்கப்பட்டது" },
  te: { OPEN: "తెరిచి ఉంది", IN_PROGRESS: "పని జరుగుతోంది", ON_HOLD: "నిలిపి ఉంది", DONE: "రికార్డులో పూర్తయింది", CANCELED: "రద్దయింది", SKIPPED: "దాటవేయబడింది" },
};
const PRIORITIES: Record<Language, Record<string, string>> = {
  en: { NONE: "none", LOW: "low", MEDIUM: "medium", HIGH: "high" },
  hi: { NONE: "कोई नहीं", LOW: "कम", MEDIUM: "medium", HIGH: "high" },
  mr: { NONE: "नाही", LOW: "कमी", MEDIUM: "मध्यम", HIGH: "उच्च" },
  bn: { NONE: "নেই", LOW: "নিম্ন", MEDIUM: "মাঝারি", HIGH: "উচ্চ" },
  ta: { NONE: "இல்லை", LOW: "குறைவு", MEDIUM: "நடுத்தரம்", HIGH: "அதிகம்" },
  te: { NONE: "లేదు", LOW: "తక్కువ", MEDIUM: "మధ్యస్థం", HIGH: "అధికం" },
};
export function cmmsFieldValue(field: string, value: string, language: Language): string {
  if (field === "parts" && value === "[]") return {
    en: "No attached parts recorded", hi: "कोई जुड़ा पार्ट दर्ज नहीं है", mr: "जोडलेला पार्ट नोंदवलेला नाही",
    bn: "যুক্ত যন্ত্রাংশ নথিভুক্ত নেই", ta: "இணைந்த பாகங்கள் பதிவாகவில்லை", te: "జత భాగాలు నమోదు కాలేదు",
  }[language];
  return field === "status" ? STATES[language][value] ?? value
    : field === "priority" ? PRIORITIES[language][value] ?? value : value;
}
/** Read structured facts, never raw vendor titles, debug scaffolding or procedure prose. */
export function renderCmmsRead(view: CmmsView, language: Language, numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH,
  memory?: ReplyMemory): string {
  const details = () => phrased(language) ? vary(memory, view, "cmms_details", MORE_DETAILS)[language] : DETAILS[language];
  const pick = (values: Record<Language, string>) => values[language];
  const n = (value: string | number) => spokenReadNumber(String(value), numbers.numberLanguage);
  const idNumber = (value: string) => spokenWorkOrderId(value, numbers.identifierLanguage);
  const s = view.speech, subject = spokenEquipment(view.subject, language, false, numbers);
  let summary: string;
  if (!s) return details();
  if (s.kind === "tickets") {
    const count = n(s.count);
    summary = pick({
      en: `${subject}: ${count} recorded work ${s.count === 1 ? "order" : "orders"}${s.filtered ? " in this search" : ""}.`,
      hi: `${subject} ${s.filtered ? "की खोज में" : "के रिकॉर्ड में"} ${count} वर्क ऑर्डर हैं।`,
      mr: `${subject} ${s.filtered ? "च्या शोधात" : "च्या नोंदीत"} ${count} कार्य आदेश आहेत.`,
      bn: `${subject}-এর ${s.filtered ? "অনুসন্ধানে" : "নথিতে"} ${count}টি কাজের আদেশ আছে।`,
      ta: `${subject}: ${count} பணியாணைகள் ${s.filtered ? "தேடலில் உள்ளன" : "பதிவாகியுள்ளன"}.`,
      te: `${subject}: ${count} పని ఆదేశాలు ${s.filtered ? "శోధనలో ఉన్నాయి" : "రికార్డులో ఉన్నాయి"}.`,
    });
    if (s.first) {
      const id = idNumber(s.first.id), state = STATES[language][s.first.status];
      summary += " " + (view.includeRecordId ? pick({
        en: `First work order number: ${id}.${state ? ` Recorded status: ${state}.` : ""}`,
        hi: `पहले वर्क ऑर्डर का नंबर ${id} है।${state ? ` रिकॉर्ड में status: ${state}।` : ""}`,
        mr: `पहिल्या कार्य आदेशाचा क्रमांक ${id} आहे.${state ? ` नोंदवलेली स्थिती: ${state}.` : ""}`,
        bn: `প্রথম কাজের আদেশের নম্বর ${id}।${state ? ` নথিভুক্ত অবস্থা: ${state}।` : ""}`,
        ta: `முதல் பணியாணை எண் ${id}.${state ? ` பதிவான நிலை: ${state}.` : ""}`,
        te: `మొదటి పని ఆదేశం సంఖ్య ${id}.${state ? ` నమోదైన స్థితి: ${state}.` : ""}`,
      }) : state ? pick({
        en: `${s.count === 1 ? "It's" : "The first is"} recorded as ${state}.`, hi: `पहले वर्क ऑर्डर का रिकॉर्ड में status: ${state}।`,
        mr: `पहिल्या कार्य आदेशाची नोंदवलेली स्थिती: ${state}.`, bn: `প্রথম নথিভুক্ত অবস্থা: ${state}।`,
        ta: `முதலில் பதிவான நிலை: ${state}.`, te: `మొదట నమోదైన స్థితి: ${state}.`,
      }) : "");
    }
  } else if (s.kind === "storage") {
    const id = idNumber(s.id), available = n(s.available);
    summary = pick({
      en: `${subject}: ${available} pieces available.${view.includeRecordId ? ` CMMS part ID ${id}.` : ""}`,
      hi: `${subject} के ${available} पीस स्टॉक में हैं।${view.includeRecordId ? ` CMMS पार्ट आईडी ${id} है।` : ""}`,
      mr: `${subject} चे ${available} नग उपलब्ध आहेत.${view.includeRecordId ? ` सीएमएमएस पार्ट आयडी ${id}.` : ""}`,
      bn: `${subject}-এর ${available}টি পাওয়া যায়।${view.includeRecordId ? ` সিএমএমএস পার্ট আইডি ${id}।` : ""}`,
      ta: `${subject}: ${available} பாகங்கள் கிடைக்கின்றன.${view.includeRecordId ? ` சிஎம்எம்எஸ் பாக அடையாளம் ${id}.` : ""}`,
      te: `${subject}: ${available} భాగాలు అందుబాటులో ఉన్నాయి.${view.includeRecordId ? ` సిఎంఎంఎస్ భాగం ఐడీ ${id}.` : ""}`,
    });
    if (s.minimum !== null) {
      const minimum = n(s.minimum);
      summary += " " + pick({
        en: `Minimum stock threshold: ${minimum}.`, hi: `स्टॉक की minimum limit ${minimum} है।`, mr: `किमान साठा मर्यादा ${minimum} आहे.`,
        bn: `ন্যূনতম মজুতসীমা ${minimum}।`, ta: `குறைந்தபட்ச இருப்பு வரம்பு ${minimum}.`, te: `కనీస నిల్వ పరిమితి ${minimum}.`,
      });
    }
    const bin = s.storage ? spokenDigits(s.storage, numbers.identifierLanguage) : null;
    summary += " " + (bin ? pick({
      en: `Storage: ${bin}.`, hi: `स्टोरेज बिन ${bin} है।`, mr: `साठवण बिन ${bin} आहे.`,
      bn: `সংরক্ষণের বিন ${bin}।`, ta: `சேமிப்பு இடம் ${bin}.`, te: `నిల్వ బిన్ ${bin}.`,
    }) : pick({
      en: "Storage bin is not recorded.", hi: "स्टोरेज बिन दर्ज नहीं है।", mr: "साठवण बिन नोंदवलेला नाही.",
      bn: "সংরক্ষণের বিন নথিভুক্ত নেই।", ta: "சேமிப்பு இடம் பதிவாகவில்லை.", te: "నిల్వ బిన్ నమోదు కాలేదు.",
    }));
  } else if (s.kind === "asset") {
    const id = idNumber(s.id);
    summary = pick({
      en: `${subject}${view.includeRecordId ? `, asset number ${id}` : ""}.`,
      hi: `${subject}${view.includeRecordId ? ` का एसेट नंबर ${id} है` : ""}।`,
      mr: `${subject}${view.includeRecordId ? ` चा मालमत्ता क्रमांक ${id} आहे` : ""}.`,
      bn: `${subject}${view.includeRecordId ? `-এর সম্পদ নম্বর ${id}` : ""}।`,
      ta: `${subject}${view.includeRecordId ? `, சாதன எண் ${id}` : ""}.`,
      te: `${subject}${view.includeRecordId ? `, ఆస్తి సంఖ్య ${id}` : ""}.`,
    });
  } else if (s.kind === "ticket") {
    const id = idNumber(s.id), state = STATES[language][s.status];
    summary = pick({
      en: `Work order ${id}.${state ? ` Recorded status: ${state}.` : ""}`,
      hi: `वर्क ऑर्डर नंबर ${id}।${state ? ` रिकॉर्ड में status: ${state}।` : ""}`,
      mr: `कार्य आदेश क्रमांक ${id}.${state ? ` नोंदवलेली स्थिती: ${state}.` : ""}`,
      bn: `কাজের আদেশ নম্বর ${id}।${state ? ` নথিভুক্ত অবস্থা: ${state}।` : ""}`,
      ta: `பணியாணை எண் ${id}.${state ? ` பதிவான நிலை: ${state}.` : ""}`,
      te: `పని ఆదేశం సంఖ్య ${id}.${state ? ` నమోదైన స్థితి: ${state}.` : ""}`,
    });
    const priority = PRIORITIES[language][s.priority], notes = n(s.notes);
    if (priority) summary += " " + pick({
      en: `Priority: ${priority}. Recorded notes: ${notes}.`, hi: `priority: ${priority}। रिकॉर्ड के नोट: ${notes}।`,
      mr: `प्राधान्य: ${priority}. नोंदवलेल्या टिप्पणी: ${notes}.`, bn: `অগ্রাধিকার: ${priority}। নথিভুক্ত মন্তব্য: ${notes}।`,
      ta: `முன்னுரிமை: ${priority}. பதிவான குறிப்புகள்: ${notes}.`, te: `ప్రాధాన్యత: ${priority}. నమోదైన గమనికలు: ${notes}.`,
    });
  } else {
    const count = n(s.count);
    const words = s.kind === "roster" ? {
      en: `${count} assignable organisation members.`, hi: `टीम में ${count} सदस्य हैं जिन्हें assign कर सकते हैं।`, mr: `संस्थेत ${count} नियुक्त करता येणारे सदस्य आहेत.`,
      bn: `সংস্থায় ${count} জন নিয়োগযোগ্য সদস্য আছেন।`, ta: `${count} நியமிக்கக்கூடிய நிறுவன உறுப்பினர்கள் உள்ளனர்.`, te: `${count} కేటాయించగల సంస్థ సభ్యులు ఉన్నారు.`,
    } : s.kind === "schedules" ? {
      en: `${subject}: ${count} recorded maintenance schedules.`, hi: `${subject} के लिए ${count} maintenance schedules रिकॉर्ड में हैं।`, mr: `${subject} साठी ${count} देखभाल वेळापत्रके नोंदवली आहेत.`,
      bn: `${subject}-এর জন্য ${count}টি রক্ষণাবেক্ষণ সূচি নথিভুক্ত আছে।`, ta: `${subject}: ${count} பராமரிப்பு அட்டவணைகள் பதிவாகியுள்ளன.`, te: `${subject}: ${count} నిర్వహణ షెడ్యూళ్లు నమోదయ్యాయి.`,
    } : {
      en: `Work order ${idNumber(s.ticketId)}: ${count} recorded checklist fields; ${s.attached ? "checklist attached" : "no checklist attached"}.`,
      hi: `वर्क ऑर्डर ${idNumber(s.ticketId)} की चेकलिस्ट में ${count} दर्ज फ़ील्ड हैं।${s.attached ? "" : " चेकलिस्ट जुड़ी नहीं है।"}`,
      mr: `कार्य आदेश ${idNumber(s.ticketId)} च्या चेकलिस्टमध्ये ${count} नोंदवलेली फील्ड आहेत.${s.attached ? "" : " चेकलिस्ट जोडलेली नाही."}`,
      bn: `কাজের আদেশ ${idNumber(s.ticketId)}: ${count}টি চেকলিস্ট ঘর নথিভুক্ত।${s.attached ? "" : " চেকলিস্ট যুক্ত নেই।"}`,
      ta: `பணியாணை ${idNumber(s.ticketId)}: ${count} பதிவான சரிபார்ப்புப் புலங்கள்.${s.attached ? "" : " சரிபார்ப்புப் பட்டியல் இணைக்கப்படவில்லை."}`,
      te: `పని ఆదేశం ${idNumber(s.ticketId)}: ${count} నమోదైన చెక్‌లిస్ట్ ఫీల్డ్‌లు.${s.attached ? "" : " చెక్‌లిస్ట్ జతకాలేదు."}`,
    };
    summary = pick(words);
  }
  return s.kind === "tickets" ? summary : `${summary} ${details()}`;
}

/** Only exact alternate spellings of known read-result numbers are equivalent. All other words still match. */
export function cmmsReadSpeechMatches(_view: CmmsView, _language: Language, expected: string, heard: string): boolean {
  return readSpeechMatches(expected, heard);
}

export function readSpeechMatches(expected: string, heard: string): boolean {
  return approvedNumberSpeechMatches(expected, heard);
}
