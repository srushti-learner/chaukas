import { CmmsError } from "./maintainx.js";
import { scheduleDate, type CmmsQuery, type CmmsView } from "./cmmsOperations.js";
import { LANGUAGES, type Language } from "./language.js";
import { sha256Hex, spokenNumericText, spokenDigits, spokenQuantity, spokenEquipment } from "./readback.js";
import { cmmsFieldValue } from "./cmmsSpeech.js";
import { calendarNumberDate, DEFAULT_NUMBER_SPEECH, type NumberSpeech } from "./numberSpeech.js";

export const RECORD_ACTIONS = ["list", "details", "next", "previous", "issue", "notes", "status", "priority",
  "timestamps", "repeat", "continue", "refresh"] as const;
export type RecordAction = typeof RECORD_ACTIONS[number];
export interface RecordRequest { action: RecordAction; number?: number; id?: string; question?: string }
export interface RecordReply {
  kind: "record_read";
  text: string;
  view?: CmmsView;
  chunkToken?: string;
  machinePageToken?: string;
  recordId?: string;
  part?: number;
  parts?: number;
}
type Result = { status: "answer" | "clarify" | "error"; reply: RecordReply };
type Read = (query: CmmsQuery) => Promise<CmmsView>;
type Field = "list" | "details" | "issue" | "notes" | "status" | "priority" | "timestamps";
interface Context {
  scope: string;
  query: CmmsQuery;
  list: CmmsView;
  selected?: number;
  field: Field;
  snapshot?: string;
  part: number;
  token?: string;
  delivered: boolean;
  question?: string;
}

export const RECORD_CHUNK_CHARS = 540;
const words = {
  hint: ["Say first record, read the list, or read all details.",
    "पहला रिकॉर्ड, पूरी लिस्ट या पूरी जानकारी सुनाने को कहिए।",
    "पहिली नोंद, संपूर्ण यादी किंवा सर्व तपशील वाचायला सांगा.",
    "প্রথম রেকর্ড, পুরো তালিকা বা সব বিবরণ পড়তে বলুন।",
    "முதல் பதிவு, முழுப் பட்டியல் அல்லது முழு விவரங்களைக் கேளுங்கள்.",
    "మొదటి రికార్డు, పూర్తి జాబితా లేదా పూర్తి వివరాలు చదవమని చెప్పండి."],
  noContext: ["Which machine or ticket? There is no current record list. Please search again.",
    "किस मशीन या टिकट का रिकॉर्ड? पिछली लिस्ट अभी नहीं है। फिर खोजने को कहिए।",
    "कोणत्या मशीनची किंवा तिकिटाची नोंद? आधी पुन्हा शोधायला सांगा.",
    "কোন মেশিন বা টিকিট? আগের তালিকা নেই। আবার খুঁজতে বলুন।",
    "எந்த இயந்திரம் அல்லது பணியாணை? தற்போதைய பட்டியல் இல்லை. மீண்டும் தேடுங்கள்.",
    "ఏ యంత్రం లేదా టికెట్? ప్రస్తుత జాబితా లేదు. మళ్లీ వెతకమని చెప్పండి."],
  select: ["Which record in the last list? Say first, next, or its list position.",
    "पिछली लिस्ट का कौनसा रिकॉर्ड? पहला, अगला या लिस्ट का नंबर बताइए।",
    "मागील यादीतील कोणती नोंद? पहिली, पुढची किंवा यादीतील क्रमांक सांगा.",
    "আগের তালিকার কোন রেকর্ড? প্রথম, পরের বা তালিকার ক্রম বলুন।",
    "பட்டியலில் எந்தப் பதிவு? முதல், அடுத்த அல்லது வரிசை எண்ணைக் கூறுங்கள்.",
    "జాబితాలో ఏ రికార్డు? మొదటి, తదుపరి లేదా వరుస సంఖ్య చెప్పండి."],
  changed: ["This record or list changed since the last read. Say read the updated record to refresh; I have not switched records.",
    "पिछली बार के बाद रिकॉर्ड या सूची बदल गई है। ताज़ा रिकॉर्ड पढ़ने को कहिए। मैंने दूसरा रिकॉर्ड नहीं चुना है।",
    "मागील वाचनानंतर नोंद किंवा यादी बदलली आहे. अद्ययावत नोंद वाचायला सांगा.",
    "আগের পাঠের পরে রেকর্ড বা তালিকা বদলেছে। হালনাগাদ রেকর্ড পড়তে বলুন।",
    "முந்தைய வாசிப்புக்குப் பிறகு பதிவு அல்லது பட்டியல் மாறியுள்ளது. புதுப்பித்த பதிவைக் கேளுங்கள்.",
    "చివరి పఠనం తర్వాత రికార్డు లేదా జాబితా మారింది. తాజా రికార్డు చదవమని చెప్పండి."],
  missing: ["That record is no longer available. Please search again; I have not selected a replacement.",
    "वह रिकॉर्ड अब उपलब्ध नहीं है। फिर से खोजिए। मैंने उसकी जगह दूसरा रिकॉर्ड नहीं चुना है।",
    "ती नोंद आता उपलब्ध नाही. पुन्हा शोधा. दुसरी नोंद निवडलेली नाही.",
    "সেই রেকর্ড আর পাওয়া যাচ্ছে না। আবার খুঁজুন। অন্য রেকর্ড বাছিনি।",
    "அந்தப் பதிவு இப்போது இல்லை. மீண்டும் தேடுங்கள். வேறு பதிவைத் தேர்ந்தெடுக்கவில்லை.",
    "ఆ రికార్డు ఇప్పుడు అందుబాటులో లేదు. మళ్లీ వెతకండి. వేరే రికార్డును ఎంచుకోలేదు."],
  end: ["That is the end of this record list.", "इस सूची के सारे रिकॉर्ड हो गए हैं।",
    "या यादीतील सर्व नोंदी झाल्या.", "এই তালিকার সব রেকর্ড শেষ।", "இந்தப் பட்டியல் முடிந்தது.", "ఈ జాబితా పూర్తయింది."],
  more: ["Say continue for the remaining details.",   "बाकी जानकारी के लिए आगे पढ़ने को कहिए।",
    "उरलेले तपशील ऐकण्यासाठी पुढे वाचायला सांगा.", "বাকি বিবরণের জন্য আরও পড়তে বলুন।",
    "மீதமுள்ள விவரங்களுக்கு தொடரச் சொல்லுங்கள்.", "మిగిలిన వివరాల కోసం కొనసాగించమని చెప్పండి."],
  next: ["This section is complete. Say next record or ask for another field.",
    "यह हिस्सा पूरा हुआ। अगला रिकॉर्ड, या कोई और जानकारी पूछिए।",
    "हा भाग पूर्ण झाला. पुढची नोंद किंवा दुसरी माहिती विचारा.",
    "এই অংশ শেষ। পরের রেকর্ড বা অন্য তথ্য জানতে চান।",
    "இந்தப் பகுதி முடிந்தது. அடுத்த பதிவு அல்லது வேறு விவரத்தைக் கேளுங்கள்.",
    "ఈ భాగం పూర్తయింది. తదుపరి రికార్డు లేదా మరో వివరాన్ని అడగండి."],
  original: ["Recorded information", "दर्ज जानकारी", "नोंदवलेली माहिती", "নথিভুক্ত তথ্য", "பதிவான தகவல்", "నమోదైన సమాచారం"],
  record: ["Record", "रिकॉर्ड", "नोंद", "রেকর্ড", "பதிவு", "రికార్డు"],
  list: ["List", "लिस्ट", "यादी", "তালিকা", "பட்டியல்", "జాబితా"],
  section: ["Section", "हिस्सा", "भाग", "অংশ", "பகுதி", "భాగం"],
  none: ["Not recorded", "दर्ज नहीं है", "नोंद नाही", "নথিভুক্ত নেই", "பதிவாகவில்லை", "నమోదు కాలేదు"],
  notes: ["Recorded notes", "रिकॉर्ड के नोट", "नोंदवलेल्या टिप्पणी", "নথিভুক্ত মন্তব্য", "பதிவான குறிப்புகள்", "నమోదైన గమనికలు"],
  large: ["This search is too large for spoken navigation. Please narrow the search.",
    "यह लिस्ट बोलकर सुनाने के लिए बहुत बड़ी है। थोड़ा साफ़ बताइए कि क्या ढूँढना है।",
    "हा शोध आवाजात वाचण्यासाठी खूप मोठा आहे. शोध मर्यादित करा.",
    "এই অনুসন্ধানটি খুব বড়। অনুসন্ধান সীমিত করুন।", "இந்தத் தேடல் மிகப் பெரியது. தேடலைக் குறுக்குங்கள்.",
    "ఈ శోధన చాలా పెద్దది. శోధనను పరిమితం చేయండి."],
} satisfies Record<string, string[]>;
type Word = keyof typeof words;
const w = (key: Word, language: Language) => words[key][LANGUAGES.indexOf(language)];
export const recordHint = (language: Language) => w("hint", language);
const labels: Record<string, string[]> = {
  id: ["Ticket number", "टिकट नंबर", "तिकीट क्रमांक", "টিকিট নম্বর", "பணியாணை எண்", "టికెట్ సంఖ్య"],
  title: ["Reported title", "दर्ज शीर्षक", "नोंदवलेले शीर्षक", "নথিভুক্ত শিরোনাম", "பதிவான தலைப்பு", "నమోదైన శీర్షిక"],
  description: ["Reported issue", "दर्ज समस्या", "नोंदवलेली समस्या", "নথিভুক্ত সমস্যা", "பதிவான சிக்கல்", "నమోదైన సమస్య"],
  status: ["Recorded status", "रिकॉर्ड में status", "नोंदवलेली स्थिती", "নথিভুক্ত অবস্থা", "பதிவான நிலை", "నమోదైన స్థితి"],
  priority: ["Priority", "priority", "प्राधान्य", "অগ্রাধিকার", "முன்னுரிமை", "ప్రాధాన్యత"],
  assetId: ["Asset number", "एसेट नंबर", "मालमत्ता क्रमांक", "সম্পদ নম্বর", "சாதன எண்", "ఆస్తి సంఖ్య"],
  parts: ["Recorded attached parts", "दर्ज जुड़े पार्ट", "नोंदवलेले जोडलेले पार्ट", "নথিভুক্ত যুক্ত যন্ত্রাংশ", "பதிவான இணைந்த பாகங்கள்", "నమోదైన జత భాగాలు"],
  partStatus: ["Recorded parts stage", "दर्ज पार्ट स्थिति", "नोंदवलेला पार्ट टप्पा", "নথিভুক্ত যন্ত্রাংশের অবস্থা", "பதிவான பாகங்களின் நிலை", "నమోదైన భాగాల స్థితి"],
  type: ["Record type", "रिकॉर्ड का प्रकार", "नोंदीचा प्रकार", "রেকর্ডের ধরন", "பதிவின் வகை", "రికార్డు రకం"],
  createdAt: ["Created at", "बनने का समय", "निर्मितीची वेळ", "তৈরির সময়", "உருவாக்கிய நேரம்", "సృష్టించిన సమయం"],
  updatedAt: ["Updated at", "अपडेट का समय", "बदलाची वेळ", "হালনাগাদের সময়", "புதுப்பித்த நேரம்", "నవీకరించిన సమయం"],
  dueDate: ["Due date", "नियत तारीख", "नियत तारीख", "নির্ধারিত তারিখ", "நிலுவைத் தேதி", "గడువు తేదీ"],
  completedAt: ["Recorded completion time", "रिकॉर्ड में पूरा दर्ज होने का समय", "नोंदवलेली पूर्ण होण्याची वेळ", "নথিভুক্ত সমাপ্তির সময়", "பதிவான நிறைவு நேரம்", "నమోదైన పూర్తి సమయం"],
  name: ["Name", "नाम", "नाव", "নাম", "பெயர்", "పేరు"],
  assetDescription: ["Asset description", "मशीन की जानकारी", "मशीनचे वर्णन", "যন্ত্রের বিবরণ", "சாதன விவரம்", "యంత్ర వివరణ"],
  serialNumber: ["Serial number", "सीरियल नंबर", "अनुक्रमांक", "সিরিয়াল নম্বর", "வரிசை எண்", "సీరియల్ నంబర్"],
  locationId: ["Location ID", "स्थान आईडी", "ठिकाण आयडी", "অবস্থানের আইডি", "இட அடையாளம்", "స్థాన ఐడీ"],
  authority: ["Scope", "अधिकार सीमा", "अधिकार मर्यादा", "অনুমতির সীমা", "அதிகார வரம்பு", "అధికార పరిధి"],
  availableQuantity: ["Available quantity", "उपलब्ध मात्रा", "उपलब्ध प्रमाण", "উপলব্ধ পরিমাণ", "கிடைக்கும் அளவு", "అందుబాటులో పరిమాణం"],
  minimumQuantity: ["Minimum stock", "न्यूनतम स्टॉक", "किमान साठा", "ন্যূনতম মজুত", "குறைந்தபட்ச இருப்பு", "కనిష్ఠ నిల్వ"],
  maximumQuantity: ["Maximum stock", "अधिकतम स्टॉक", "कमाल साठा", "সর্বোচ্চ মজুত", "அதிகபட்ச இருப்பு", "గరిష్ఠ నిల్వ"],
  storage: ["Storage bin", "स्टोरेज बिन", "साठवण बिन", "স্টোরেজ বিন", "சேமிப்பு இடம்", "నిల్వ బిన్"],
};
const fieldLabel = (label: string, language: Language) => labels[label]?.[LANGUAGES.indexOf(language)] ?? label;
function fieldValue(label: string, value: string, language: Language, numbers: Readonly<NumberSpeech>): string {
  if (label === "id" || /Id$/.test(label)) return spokenDigits(value, numbers.identifierLanguage);
  if (/Quantity$/.test(label)) {
    if (!/^(?:0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new CmmsError("invalid_stock_quantity");
    return spokenQuantity(value, numbers.numberLanguage);
  }
  if (["createdAt", "updatedAt", "dueDate", "completedAt"].includes(label)) {
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
      const day = value.slice(0, 10), date = new Date(`${day}T00:00:00Z`);
      if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(day)) throw new CmmsError("invalid_record_date");
      return scheduleDate(value, true, numbers);
    }
    if (/^\d{4}-\d\d-\d\d$/.test(value)) return calendarNumberDate(value, numbers.numberLanguage);
    return spokenDigits(value.replace(/[-:]/g, separator => separator === "-" ? " dash " : " colon "), numbers.identifierLanguage);
  }
  if (label === "parts" && value !== "[]") {
    const parts: unknown = JSON.parse(value);
    if (!Array.isArray(parts)) throw new CmmsError("invalid_record_parts");
    return parts.map(part => {
      if (!part || typeof part !== "object" || Array.isArray(part)) throw new CmmsError("invalid_record_parts");
      return Object.entries(part).map(([key, value]) => `${key}: ${["quantity", "quantityUsed"].includes(key)
        ? spokenQuantity(String(value), numbers.numberLanguage)
        : /^(?:id|.*Id)$/.test(key) ? spokenDigits(String(value), numbers.identifierLanguage)
        : spokenNumericText(typeof value === "string" ? value : JSON.stringify(value), numbers)}`).join(", ");
    }).join("; ");
  }
  return spokenNumericText(cmmsFieldValue(label, value, language), numbers);
}

/** Split only presentation text; no source field is dropped to meet the speech bound. */
export function recordChunks(text: string): string[] {
  const characters = Array.from(text);
  const chunks: string[] = [];
  while (characters.length) {
    let end = Math.min(RECORD_CHUNK_CHARS, characters.length);
    if (end < characters.length) {
      const prefix = characters.slice(0, end).join("");
      const sentence = [...prefix.matchAll(/[.!?।]\s+/gu)].at(-1)?.index;
      const boundary = sentence !== undefined && sentence > 200 ? sentence + 1 : prefix.search(/\s+\S*$/u);
      if (boundary > 200) end = Array.from(characters.slice(0, end).join("").slice(0, boundary)).length;
    }
    chunks.push(characters.splice(0, end).join("").trim());
    while (characters[0] && /\s/u.test(characters[0])) characters.shift();
  }
  return chunks.length ? chunks : [""];
}
export function cmmsDetailsSpeech(view: CmmsView, language: Language, numbers: Readonly<NumberSpeech>, notes = false): string {
  const lines = view.fields.map(f => `${fieldLabel(f.label === "description" && view.title === "asset_details"
    ? "assetDescription" : f.label, language)}: "${fieldValue(f.label, f.value, language, numbers)}".`);
  if (notes) lines.push(content(view, "notes", language, numbers));
  return lines.join(" ");
}

/** Select source fields, never infer a fault, its cause or performed work. */
export function cmmsConversationalSpeech(view: CmmsView, question: string, language: Language,
  numbers: Readonly<NumberSpeech>, requestedFields?: readonly string[], requestedIds?: boolean): string | undefined {
  if (!question.trim() || !["ticket_details", "asset_details", "part_storage"].includes(view.title)) return undefined;
  const focuses: [string, RegExp][] = [
    ["status", /\bstatus\b|स्थिति|स्थिती|অবস্থা|நிலை|స్థితి/giu],
    ["priority", /\bpriority\b|प्राथमिकता|प्राधान्य|অগ্রাধিকার|முன்னுரிமை|ప్రాధాన్యత/giu],
    ["issue", /\b(?:issue|fault|problem|description)\b|समस्या|खराबी|वर्णन|সমস্যা|বিবরণ|சிக்கல்|விவரிப்பு|సమస్య|వివరణ/giu],
    ["notes", /\b(?:notes?|comments?)\b|नोट्स|टिप्पण|মন্তব্য|নোট|குறிப்ப|గమనిక|వ్యాఖ్య/giu],
    ["timestamps", /\b(?:dates?|timestamps?|created|updated|due|when)\b|तारीख|समय|कब|वेळ|কখন|তারিখ|எப்போது|தேதி|ఎప్పుడు|తేదీ/giu],
    ["availableQuantity", /\b(?:available|quantity|stock)\b|उपलब्ध|कितने|কত|উপলব্ধ|கிடைக்கும்|అందుబాటులో/giu],
    ["minimumQuantity", /\b(?:minimum|threshold)\b|न्यूनतम|किमान|ন্যূনতম|குறைந்தபட்ச|కనిష్ఠ/giu],
    ["storage", /\b(?:storage|bin)\b|स्टोरेज|बिन|সঞ্চয়|বিন|சேமிப்பு|నిల్వ బిన్/giu],
  ];
  const matches = requestedFields !== undefined ? requestedFields.map((field, at) => ({ field, at })) : focuses.flatMap(([field, pattern]) => {
    const match = [...question.matchAll(pattern)].find(match => {
      const before = question.slice(Math.max(0, match.index - 35), match.index);
      const after = question.slice(match.index + match[0].length, match.index + match[0].length + 16);
      return !/(?:\b(?:not|no|without|don't|do not)(?:\s+(?:read|say|include|speak|the|its)){0,2}|बिना)\s*$/iu.test(before)
        && !/^\s*(?:मत|नहीं|नको)/u.test(after);
    });
    return match ? [{ field, at: match.index }] : [];
  }).sort((a, b) => a.at - b.at);
  const all = requestedFields?.includes("details") ?? /\b(?:all|full|complete)\s+(?:the\s+)?(?:details?|record)\b|सारे विवरण|पूरी जानकारी|पूरा विवरण|संपूर्ण तपशील|সব বিবরণ|முழு விவர|పూర్తి వివర/iu.test(question);
  const details = all || requestedFields === undefined && !matches.length && /\bdetails?\b|विवरण|तपशील|বিবরণ|விவర|వివర/iu.test(question);
  const explain = requestedFields === undefined && /\b(?:explain|why)\b|समझा|क्यों|समजाव|ব্যাখ্যা|விளக்|వివరించ/iu.test(question);
  const includeIds = requestedIds ?? /\b(?:ids?|identifiers?|ticket number|record number|serial number)\b|आईडी|टिकट नंबर|सीरियल|শনাক্ত|அடையாள|ఐడీ/iu.test(question);
  const allowed = (field: string) => includeIds || !/^(?:id|.*Id|serialNumber)$/u.test(field);
  const focused = matches.filter(match => requestedFields !== undefined || match.field !== "availableQuantity"
    || !matches.some(match => match.field === "minimumQuantity")
    || /\b(?:available|quantity)\b|उपलब्ध|कितने|উপলব্ধ|கிடைக்கும்|అందుబాటులో/iu.test(question));
  let selected = details ? view.fields.map(field => field.label).filter(allowed)
    : focused.flatMap(({ field }) => field === "issue" ? ["title", "description"]
      : field === "timestamps" ? ["createdAt", "updatedAt", "dueDate", "completedAt"] : [field]);
  if (!selected.length) selected = view.title === "asset_details" ? ["name", "description"]
    : view.title === "part_storage" ? ["availableQuantity"]
    : explain ? ["description", "status", "priority"] : ["title", "status", "priority"];
  if (includeIds && !selected.includes("id")) selected.unshift("id");
  if (view.title === "part_storage" && !matches.length && !details && !includeIds) return undefined;
  const values = new Map(view.fields.map(field => [field.label, field.value]));
  const line = (label: string) => {
    if (label === "notes") return `${w("notes", language)}: ` + (view.rows.map(row =>
      `${includeIds ? `${spokenDigits(row.id, numbers.identifierLanguage)}: ` : ""}"${spokenNumericText(row.value, numbers)}".`).join(" ") || w("none", language));
    const value = values.get(label);
    if (label === "name" && value && view.title === "asset_details") return spokenEquipment(value, numbers.numberLanguage) + ".";
    if (label === "status" && value) return {
      en: `It's recorded as ${fieldValue(label, value, language, numbers)}.`,
      hi: `रिकॉर्ड में स्थिति ${fieldValue(label, value, language, numbers)} है।`,
      mr: `नोंदीतील स्थिती ${fieldValue(label, value, language, numbers)} आहे.`,
      bn: `নথিতে অবস্থা ${fieldValue(label, value, language, numbers)}।`,
      ta: `பதிவில் நிலை ${fieldValue(label, value, language, numbers)}.`,
      te: `రికార్డులో స్థితి ${fieldValue(label, value, language, numbers)}.`,
    }[language];
    return `${fieldLabel(label === "description" && view.title === "asset_details" ? "assetDescription" : label, language)}: "${value === undefined
      ? w("none", language) : fieldValue(label, value, language, numbers)}".`;
  };
  if (details && view.title === "ticket_details") selected.push("notes");
  return [...new Set(selected.filter(allowed))].map(line).join(" ");
}
function content(view: CmmsView, field: Field, language: Language, numbers: Readonly<NumberSpeech>): string {
  const values = new Map(view.fields.map(f => [f.label, f.value]));
  const line = (label: string) => `${fieldLabel(label, language)}: ${values.has(label)
    ? fieldValue(label, values.get(label)!, language, numbers) : w("none", language)}.`;
  if (field === "notes") return `${w("notes", language)}: ` + (view.rows.map((r, i) =>
    `${w("record", language)} ${spokenQuantity(String(i + 1), numbers.numberLanguage)}, ID ${spokenDigits(r.id, numbers.identifierLanguage)}${r.recordedAt ? `, ${fieldLabel("createdAt", language)} ${fieldValue("createdAt", r.recordedAt, language, numbers)}` : ""}: "${spokenNumericText(r.value, numbers)}".`).join(" ") || w("none", language));
  if (field === "issue") return `${line("title")} ${line("description")}`;
  if (field === "status" || field === "priority") return line(field);
  if (field === "timestamps") return ["createdAt", "updatedAt", "dueDate", "completedAt"].map(line).join(" ");
  return cmmsDetailsSpeech(view, language, numbers, true);
}

/** One instance belongs to one connection; this state is never a source of write IDs or authority. */
export class RecordConversation {
  private context?: Context;
  clear(): void { this.context = undefined; }
  resetPresentation(): void {
    if (this.context) Object.assign(this.context, { part: 0, token: undefined, delivered: false });
  }
  seed(view: CmmsView, query: CmmsQuery, scope: string): void {
    this.clear();
    if (!view.recordSource) return;
    this.context = { scope, query: { ...query }, list: view, field: "list", part: 0, delivered: false };
    if (query.operation === "ticket_details") this.context.selected = 0;
  }
  delivered(token: string): void {
    if (this.context?.token === token) this.context.delivered = true;
  }
  async read(request: RecordRequest, language: Language, scope: string, read: Read,
    current: () => void | Promise<void>, requireAudio: boolean, numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): Promise<Result> {
    const message = (key: Word, status: Result["status"] = "clarify"): Result =>
      ({ status, reply: { kind: "record_read", text: w(key, language) } });
    const c = this.context;
    if (!c || c.scope !== scope) { this.clear(); return message("noContext"); }
    const records = c.list.recordSource!.records;
    if (!records.length) return message("end", "answer");
    if (records.length > 100) return message("large");
    const source = c.list.recordSource!;
    let index = c.selected;
    if (request.number !== undefined) {
      if (!Number.isSafeInteger(request.number) || request.number < 1 || request.number > records.length) return message("select");
      index = request.number - 1;
    }
    if (request.id !== undefined) {
      const found = records.findIndex(r => r.id === request.id);
      if (found < 0 || request.number !== undefined && found !== index) return message("select");
      index = found;
    }
    const field: Field = ["repeat", "continue", "refresh"].includes(request.action) ? c.field
      : request.action === "next" || request.action === "previous" ? "details" : request.action as Field;
    if (field === "list") index = undefined;
    if (request.action === "next" || request.action === "previous") {
      if (index === undefined) return message("select");
      index += request.action === "next" ? 1 : -1;
      if (index < 0 || index >= records.length) return message("end", "answer");
    }
    if (field !== "list" && index === undefined) {
      if (records.length !== 1) return message("select");
      index = 0;
    }
    const question = ["repeat", "continue", "refresh"].includes(request.action) ? c.question : request.question;
    const same = c.field === field && c.selected === index && c.question === question;
    let view: CmmsView;
    try {
      view = await read(field === "list" ? c.query : { operation: "ticket_details",
        ticketId: Number(records[index!].id), machineId: source.machineId, includeRecordId: true });
      await current();
    } catch (error) {
      if (error instanceof CmmsError && (error.httpStatus === 404 || error.code === "ticket_asset_changed")) {
        this.clear(); return message("missing");
      }
      throw error;
    }
    const fresh = view.recordSource;
    if (!fresh || fresh.machineId !== source.machineId
      || field !== "list" && fresh.records[0]?.id !== records[index!].id) throw new CmmsError("record_source_mismatch");
    const revision = field === "list" ? JSON.stringify(fresh.records) : fresh.records[0].revision;
    const expected = field === "list" ? JSON.stringify(records) : records[index!].revision;
    const snapshot = sha256Hex(JSON.stringify([view.fields, view.rows]));
    if (request.action !== "refresh" && (revision !== expected || same && c.snapshot && c.snapshot !== snapshot)) {
      Object.assign(c, { selected: index, field, snapshot: undefined, part: 0, token: undefined, delivered: false });
      return message("changed");
    }
    if (request.action === "refresh" && field === "list") {
      // Refreshing a changed list is explicit and resets selection rather than silently remapping "first".
      this.seed(view, c.query, scope);
      return this.read({ action: "list" }, language, scope, read, current, requireAudio, numbers);
    }
    const conversational = field === "list" ? undefined
      : cmmsConversationalSpeech(view, field === "details" ? question ?? "" : field, language, numbers);
    let raw = conversational ?? (field === "list" && view.speech?.kind === "ticket"
      ? `${content(view, "issue", language, numbers)} ${content(view, "status", language, numbers)} ${content(view, "priority", language, numbers)}`
      : field === "list" ? view.rows.map((r, i) => {
      const data: unknown = JSON.parse(r.value);
      if (!data || typeof data !== "object" || !("status" in data) || !("priority" in data)) throw new CmmsError("invalid_record_list");
      return `${w("record", language)} ${spokenQuantity(String(i + 1), numbers.numberLanguage)}: "${spokenNumericText(r.label, numbers)}". ${fieldLabel("status", language)}: ${cmmsFieldValue("status", String(data.status), language)}. ${fieldLabel("priority", language)}: ${cmmsFieldValue("priority", String(data.priority), language)}.`;
    }).join(" ") : content(view, field, language, numbers));
    if (!raw) raw = w("end", language);
    if (raw.length > 60000) return message("large", "error");
    const chunks = recordChunks(raw);
    const part = request.action === "continue" && same ? c.part + (c.delivered ? 1 : 0)
      : request.action === "repeat" && same ? c.part : 0;
    if (part >= chunks.length) return message("next", "answer");
    const prefix = conversational ? "" : `${field === "list" ? w("list", language) : `${w("record", language)} ${spokenQuantity(String(index! + 1), numbers.numberLanguage)}`}, ${w("section", language)} ${spokenQuantity(String(part + 1), numbers.numberLanguage)}. ${w("original", language)}: `;
    const text = prefix + chunks[part] + (part + 1 < chunks.length ? " " + w("more", language)
      : conversational ? "" : " " + w("next", language));
    const token = sha256Hex(JSON.stringify([scope, revision, snapshot, index, field, part, language, numbers, question]));
    if (field !== "list") records[index!].revision = revision;
    Object.assign(c, { selected: index, field, part, snapshot, token, delivered: !requireAudio, question });
    return { status: "answer", reply: { kind: "record_read", text, view, chunkToken: token,
      recordId: index === undefined ? undefined : records[index].id, part: part + 1, parts: chunks.length } };
  }
}
