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
import { offerOnce, phrased, sessionReplyMemory, vary, type Phrase, type PhrasedLanguage, type ReplyMemory, type Variants } from "./replyPhrasing.js";
import { emergencyTicketNotice } from "./intentRecovery.js";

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
export type OperationalReply = (
  | SourcedRead
  | CmmsView
  | RecordReply
  | { kind: "greeting"; salutation?: "hello" | "morning" | "afternoon" | "evening" }
  | { kind: "voice_sample" }
  | { kind: "unsupported_operation"; operation: "delete_work_order" }
  | { kind: "request_preview"; machine: string; issue: string; priority?: string }
  | { kind: "assistant_help"; topic: "identity" }
  | { kind: "assistant_help"; topic: "machine_identity" }
  | { kind: "fault_help"; phase: FaultPhase; noise?: boolean; fragment?: boolean; acknowledged?: string;
      /** Smoke/fire/sparks: skip the routine interview; urgentAlert marks the turn that first gives safety guidance. */
      urgent?: boolean; urgentAlert?: boolean;
      /** The worker asked what to do: lead with safe first steps before the next question. */
      advice?: boolean;
      facts?: Pick<FaultDiscussion, "machine" | "description" | "onset" | "pattern">; noGuidance?: boolean; canReadHistory?: boolean;
      heardMachine?: string; machineChoices?: string[]; machineCandidate?: string; knownMachine?: string; acknowledgedObservation?: string;
      rejectedCandidate?: string;
      missingMachineCategory?: FaultDiscussion["missingMachineCategory"]; machineHelp?: FaultDiscussion["machineHelp"];
      machineGroup?: string;
      /** Approved troubleshooting guidance was just read out: ask the worker to try it before any request. */
      guided?: boolean;
      /** The document check could not be completed (timeout or service failure); the discussion still moves on. */
      lookupUnavailable?: boolean;
      /** Defaults to true. False suppresses any suggestion to raise a request, e.g. after the bridge already offered once. */
      offerRequest?: boolean }
  | { kind: "assistant_help"; topic: "capabilities"; documents: boolean; requests: boolean; internalRequests: boolean; cmmsWrites: boolean }
  | { kind: "clarification"; field: MissingField; choices: string[]; candidate?: string; match?: "missing" | "unknown" | "ambiguous"; exhausted?: boolean; mismatch?: boolean; heardIssue?: string; safety?: boolean; faultConflict?: boolean; identificationHelp?: boolean }
  | { kind: "stock"; label: string; quantity: number; recordId?: string; includeRecordId?: boolean }
  | { kind: "orders"; machine: string; orders: { id: number; issue: string | null; status?: string }[]; includeRecordId?: boolean }
  | { kind: "readback"; action: Action; step: number; challenge: Challenge | null; confirmWord: string; changed?: boolean }
  | { kind: "confirmation"; challenge: Challenge | null; confirmWord: string; denial?: "audio" | "source" | "verification" | "service"; expectedMachine?: string }
  | { kind: "cancelled"; confirmationLimit?: boolean; unknownMachine?: boolean }
  | { kind: "in_progress" | "nothing_pending" }
  | { kind: "unsupported"; reason: "parts" | "approval" | "writes_disabled" | "action" }
  | { kind: "cmms_error"; code: string; httpStatus?: number }
  | { kind: "outcome"; result: ExecResult; machine: string; partCount: number; effect?: CmmsEffect }
) & { incidentReport?: boolean };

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
  if (reply.topic === "machine_identity") return {
    en: "Use the equipment list here, a maintenance record, or ask your supervisor for the registered name or asset ID. Read a label only if it is already visible from a safe position; do not approach unsafe equipment.",
    hi: "यहाँ मशीनों की लिस्ट या मेंटेनेंस रिकॉर्ड में नाम और एसेट आईडी मिल सकती है। सुपरवाइज़र से भी पूछ सकते हैं। लेबल तभी पढ़िए जब सुरक्षित जगह से पहले से दिख रहा हो; खतरे वाली मशीन के पास मत जाइए।",
    mr: "इथल्या उपकरणांच्या यादीत किंवा देखभाल नोंदीत नाव आणि आयडी पाहा, किंवा सुपरवायझरला विचारा. सुरक्षित ठिकाणाहून आधीच दिसत असेल तरच लेबल वाचा; धोकादायक उपकरणाजवळ जाऊ नका.",
    bn: "এখানকার যন্ত্রের তালিকা বা রক্ষণাবেক্ষণের নথিতে নাম ও আইডি দেখুন, অথবা সুপারভাইজারকে জিজ্ঞেস করুন। নিরাপদ অবস্থান থেকে আগে থেকেই দেখা গেলেই লেবেল পড়ুন; বিপজ্জনক যন্ত্রের কাছে যাবেন না।",
    ta: "இங்குள்ள சாதனப் பட்டியல் அல்லது பராமரிப்புப் பதிவில் பெயர் மற்றும் அடையாளத்தைப் பார்க்கவும், அல்லது மேற்பார்வையாளரிடம் கேளுங்கள். பாதுகாப்பான இடத்திலிருந்து ஏற்கனவே தெரிந்தால் மட்டுமே லேபிளைப் படியுங்கள்; ஆபத்தான சாதனத்தை அணுகாதீர்கள்.",
    te: "ఇక్కడి పరికరాల జాబితా లేదా నిర్వహణ రికార్డులో పేరు, ఐడీ చూడండి లేదా సూపర్‌వైజర్‌ను అడగండి. సురక్షిత ప్రదేశం నుంచి ఇప్పటికే కనిపిస్తేనే లేబుల్ చదవండి; ప్రమాదకర పరికరానికి దగ్గరగా వెళ్లవద్దు.",
  }[language];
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

/*
 * Reviewed conversational scaffolding. Every variant carries the same meaning and safety boundary; only the wording
 * rotates so a listening worker does not hear the same sentence twice in a row. Facts are interpolated by callers
 * from records only. Questions about what the worker already noticed never invite them to approach equipment.
 */
const GREETINGS: Variants<Phrase> = [
  { en: GREETING.en, hi: GREETING.hi, mr: GREETING.mr },
  { en: "Hello! What can I do for you?", hi: "नमस्ते! बताइए, क्या देखना है?", mr: "नमस्कार! सांगा, काय पाहायचे आहे?" },
  { en: "Hi there! What do you need?", hi: "नमस्ते जी! बताइए, क्या मदद चाहिए?", mr: "नमस्कार! कशात मदत करू?" },
];
const DELETE_UNSUPPORTED: Variants<Phrase> = [
  { en: "I can't delete work orders in Chaukas. I can read their details.",
    hi: "चौकस में वर्क ऑर्डर डिलीट नहीं कर सकती। उसकी जानकारी पढ़ सकती हूँ।",
    mr: "चौकसमध्ये कार्य आदेश हटवता येत नाही. त्याचे तपशील वाचू शकते." },
  { en: "Deleting work orders isn't something I can do here, but I can read one out for you.",
    hi: "वर्क ऑर्डर डिलीट करना मेरे बस में नहीं है, पर उसकी जानकारी सुना सकती हूँ।",
    mr: "कार्य आदेश हटवणे मला जमत नाही, पण त्याचे तपशील वाचून दाखवू शकते." },
];
const FAULT_ACK: Variants<Phrase> = [
  { en: "Okay.", hi: "अच्छा।", mr: "बरं." },
  { en: "Got it.", hi: "ठीक है।", mr: "ठीक आहे." },
  { en: "I see.", hi: "समझ गई।", mr: "समजले." },
];
const FAULT_QUESTIONS: Record<Exclude<FaultPhase, "machine" | "history">, Variants<Phrase>> = {
  sound: [
    { en: "What did it sound like: rattling, grinding, or something else you already heard?",
      hi: "पहले सुनी आवाज़ कैसी थी: खड़खड़ाहट, घिसने जैसी, या कुछ और?",
      mr: "आधी ऐकलेला आवाज कसा होता: खडखड, घासल्यासारखा, की आणखी काही?" },
    { en: "What did the sound you heard sound like to you: a rattle, a grind, or something different?",
      hi: "आपने जो आवाज़ सुनी, वो किस तरह की थी: खड़खड़, घिसने जैसी, या कुछ और?",
      mr: "तुम्ही ऐकलेला आवाज कसा वाटला: खडखड, घासल्यासारखा, की वेगळा?" },
    { en: "Was the sound you noticed more of a rattle, a grind, or something else?",
      hi: "जो आवाज़ सुनाई दी थी, वो खड़खड़ जैसी थी, घिसने जैसी, या कुछ और?",
      mr: "जो आवाज ऐकला तो खडखडीसारखा होता, घासल्यासारखा, की आणखी काही?" },
  ],
  onset: [
    { en: "When did you first notice that sound?", hi: "यह आवाज़ पहली बार कब सुनी थी?", mr: "हा आवाज पहिल्यांदा कधी ऐकला?" },
    { en: "Since when has it been making that sound?", hi: "ये आवाज़ कब से आ रही है?", mr: "हा आवाज कधीपासून येत आहे?" },
    { en: "When did that sound first start?", hi: "पहली बार ये आवाज़ कब सुनाई दी?", mr: "हा आवाज पहिल्यांदा कधी जाणवला?" },
  ],
  pattern: [
    { en: "From what you already noticed, was it continuous or intermittent?",
      hi: "पहले जो महसूस हुआ था, वह लगातार था या रुक-रुककर?", mr: "आधी जाणवलेला आवाज सतत होता की मधूनमधून?" },
    { en: "From what you noticed, was it constant or on and off?",
      hi: "जितना आपने नोटिस किया, वो लगातार था या बीच-बीच में?", mr: "तुम्हाला जे जाणवले, ते सतत होते की मधूनमधून?" },
    { en: "As far as you noticed, did it keep going steadily or come and go?",
      hi: "आपने जितना देखा-सुना, वो लगातार चल रहा था या रुक-रुककर?", mr: "जितके लक्षात आले, ते सतत चालू होते की थांबून थांबून?" },
  ],
  report: [
    { en: "Sure. Tell me the machine and the full fault, and I'll read the request back before anything is sent.",
      hi: "ठीक है। मशीन का नाम और पूरी समस्या बताइए, भेजने से पहले मैं पूरी रिक्वेस्ट पढ़कर सुनाऊँगी।",
      mr: "ठीक आहे. मशीनचे नाव आणि संपूर्ण समस्या सांगा, पाठवण्यापूर्वी मी रिक्वेस्ट वाचून दाखवेन." },
    { en: "Okay. Which machine is it, and what's the full fault? Nothing is sent until you confirm.",
      hi: "ज़रूर। किस मशीन में, और क्या दिक्कत है? आपके confirm करने तक कुछ नहीं भेजा जाएगा।",
      mr: "नक्की. कोणती मशीन, आणि नेमकी काय समस्या आहे? तुमच्या पुष्टीशिवाय काहीही पाठवले जाणार नाही." },
  ],
  changed: [
    { en: "The conversation context changed. Could you describe the problem again?",
      hi: "इस बातचीत की जानकारी बदल गई है। दिक्कत फिर से बताइए?",
      mr: "संभाषणातील माहिती बदलली आहे. समस्या पुन्हा सांगाल का?" },
    { en: "The context changed, so could you tell me the problem once more?",
      hi: "बातचीत में कुछ बदल गया है। एक बार फिर बताइए, क्या दिक्कत है?",
      mr: "संभाषणात काही बदलले आहे. समस्या एकदा पुन्हा सांगाल का?" },
  ],
};
const QUIET_QUESTIONS: Record<"sound" | "onset", Variants<Phrase>> = {
  sound: [
    { en: "What have you already noticed about the problem?", hi: "समस्या के बारे में अब तक क्या देखा या सुना था?",
      mr: "समस्येबद्दल आतापर्यंत काय पाहिले किंवा ऐकले होते?" },
    { en: "Tell me what you've noticed so far.", hi: "अब तक क्या-क्या नोटिस किया, बताइए?",
      mr: "आतापर्यंत काय लक्षात आले ते सांगा." },
  ],
  onset: [
    { en: "When did you first notice it?", hi: "यह पहली बार कब महसूस हुआ था?", mr: "हे पहिल्यांदा कधी जाणवले?" },
    { en: "Since when has this been happening?", hi: "ये दिक्कत कब से है?", mr: "ही अडचण कधीपासून आहे?" },
    { en: "When did this first start?", hi: "पहली बार ये कब नोटिस किया?", mr: "हे पहिल्यांदा कधी लक्षात आले?" },
  ],
};
const HISTORY: Record<"read" | "share", Variants<Phrase>> = {
  read: [
    { en: "Thanks, that's a clear picture, and worth passing on to an engineer. Want me to check this machine's recorded history?",
      hi: "ठीक है, बात समझ आ गई। ये बातें इंजीनियर को भी बता दीजिए। मशीन की रिकॉर्ड हुई history सुनाऊँ?",
      mr: "ठीक आहे, चित्र स्पष्ट झाले. ही निरीक्षणे अभियंत्यालाही सांगा. मशीनचा नोंदवलेला इतिहास ऐकायचा आहे का?" },
    { en: "That helps, and an engineer should hear it too. Should I look up this machine's recorded history?",
      hi: "अच्छा, ये काम की जानकारी है, इंजीनियर को ज़रूर बताइए। इस मशीन की पिछली history देखूँ?",
      mr: "ही माहिती उपयोगी आहे, अभियंत्याला नक्की सांगा. या मशीनचा नोंदवलेला इतिहास पाहू का?" },
    { en: "Okay, I have the details; do share them with an engineer. Would you like this machine's recorded history?",
      hi: "समझ गई। इंजीनियर को ये सब बता दीजिएगा। चाहें तो मशीन का पुराना रिकॉर्ड सुना दूँ?",
      mr: "समजले. हे सगळे अभियंत्याला सांगा. हवे असल्यास मशीनच्या जुन्या नोंदी वाचू का?" },
  ],
  share: [
    { en: "Thanks, that's a clear picture. You can share these observations with an engineer.",
      hi: "ठीक है, बात समझ आ गई। ये बातें इंजीनियर को बता सकते हैं।",
      mr: "ठीक आहे, चित्र स्पष्ट झाले. ही निरीक्षणे अभियंत्याला सांगू शकता." },
    { en: "That helps. These observations are worth passing on to an engineer.",
      hi: "अच्छा, ये काम की जानकारी है। इंजीनियर को ज़रूर बताइए।",
      mr: "ही माहिती उपयोगी आहे. ती अभियंत्याला नक्की सांगा." },
  ],
};
/** After cited troubleshooting guidance: try the checks first; a request is the fallback, not the default. */
const GUIDED: Record<"offer" | "plain" | "history", Phrase> = {
  offer: { en: "Try these checks first. If they don't fix it, tell me and I'll raise a maintenance request.",
    hi: "पहले ये जाँच करके देखिए। इनसे ठीक न हो तो बताइए, मैं मेंटेनेंस रिक्वेस्ट बना दूँगी।",
    mr: "आधी या तपासण्या करून पाहा. यानेही ठीक झाले नाही तर सांगा, मी देखभाल विनंती तयार करेन." },
  plain: { en: "Try these checks first, and tell me how it goes.",
    hi: "पहले ये जाँच करके देखिए, फिर बताइए क्या हुआ।",
    mr: "आधी या तपासण्या करून पाहा, मग काय झाले ते सांगा." },
  history: { en: "I can also read this machine's recorded history.",
    hi: "चाहें तो मशीन की पिछली history भी सुना सकती हूँ।",
    mr: "हवे असल्यास मशीनचा नोंदवलेला इतिहासही वाचू शकते." },
};
/** The single soft request offer of a read-only discussion; never repeated within a session or when the caller opts out. */
const REQUEST_OFFER: Phrase = {
  en: "If you'd like it logged as a request, just say so.",
  hi: "रिक्वेस्ट बनवानी हो तो बस बता दीजिए।",
  mr: "रिक्वेस्ट नोंदवायची असेल तर फक्त सांगा.",
};
const FAULT_ECHO: Variants<Phrase> = [
  { en: "Okay, {said}.", hi: "अच्छा, {said}।", mr: "बरं, {said}." },
  { en: "Got it, {said}.", hi: "ठीक है, {said}।", mr: "ठीक आहे, {said}." },
  { en: "I see, {said}.", hi: "समझ गई, {said}।", mr: "समजले, {said}." },
];
const FRAGMENT: Phrase = { en: "Sorry, I didn't quite get that.", hi: "माफ़ कीजिए, बात साफ़ नहीं हुई।", mr: "माफ करा, नीट समजले नाही." };
const KNOWN_MACHINE: Phrase = { en: 'This is about "{machine}".', hi: 'हम "{machine}" की बात कर रहे हैं।', mr: 'आपण "{machine}" बद्दल बोलत आहोत.' };
const NO_GUIDANCE: Phrase = {
  en: "I didn't find approved guidance for this in the plant docs.",
  hi: "approve हुए docs में इन बातों के लिए जाँच के निर्देश नहीं मिले।",
  mr: "या निरीक्षणांसाठी मंजूर दस्तऐवजांत तपासणीचे निर्देश सापडले नाहीत.",
};
const LOOKUP_UNAVAILABLE: Phrase = {
  en: "I couldn't check the plant docs just now.",
  hi: "अभी plant docs चेक नहीं हो पाए।",
  mr: "आत्ता plant docs तपासता आले नाहीत.",
};
const URGENT_SAFETY: Phrase = {
  en: "Stay at a safe distance and alert your supervisor or site emergency team immediately. Don't approach the machine to inspect it.",
  hi: "सुरक्षित दूरी पर रहिए और तुरंत सुपरवाइज़र या प्लांट की आपातकालीन टीम को बताइए। जाँच के लिए मशीन के पास मत जाइए।",
  mr: "सुरक्षित अंतरावर राहा आणि लगेच पर्यवेक्षक किंवा प्लांटच्या आपत्कालीन पथकाला कळवा. तपासणीसाठी मशीनजवळ जाऊ नका.",
};
const URGENT_HISTORY: Phrase = {
  en: "These observations need urgent attention from your supervisor or site emergency team. A recorded history or maintenance request does not replace that help.",
  hi: "आपने जो बताया है, उसके लिए तुरंत सुपरवाइज़र या प्लांट की आपातकालीन टीम की मदद ज़रूरी है। पुराना रिकॉर्ड या रिक्वेस्ट उस मदद की जगह नहीं ले सकता।",
  mr: "या निरीक्षणांसाठी लगेच पर्यवेक्षक किंवा प्लांटच्या आपत्कालीन पथकाची मदत आवश्यक आहे. जुना इतिहास किंवा विनंती त्या मदतीची जागा घेऊ शकत नाही.",
};
const FAULT_ADVICE: Phrase = {
  en: "First, keep clear of moving parts. If it is safe and you are allowed to, stop the machine the normal way and tell your supervisor.",
  hi: "पहले चलते हिस्सों से दूर रहिए। सुरक्षित हो और आपको अनुमति हो तो मशीन को सामान्य तरीके से बंद कीजिए और सुपरवाइज़र को बताइए।",
  mr: "आधी फिरणाऱ्या भागांपासून दूर राहा. सुरक्षित असेल आणि परवानगी असेल तर मशीन नेहमीच्या पद्धतीने बंद करा आणि पर्यवेक्षकांना कळवा.",
};
const URGENT_REMINDER: Phrase = {
  en: "Please alert your supervisor or site emergency team immediately.",
  hi: "कृपया तुरंत सुपरवाइज़र या प्लांट की आपातकालीन टीम को बताइए।",
  mr: "कृपया लगेच पर्यवेक्षक किंवा प्लांटच्या आपत्कालीन पथकाला कळवा.",
};
const SUMMARY_LABELS: Readonly<Record<PhrasedLanguage, readonly [string, string, string, string]>> = {
  en: ["Machine", "You described", "First noticed", "Pattern"],
  hi: ["मशीन", "आपने बताया", "कब से", "पैटर्न"],
  mr: ["मशीन", "तुम्ही सांगितले", "वेळ", "स्वरूप"],
};
// Machine prompts stay stable for identical facts: the live bridge escalates list -> supervisor -> paused when one repeats.
const MACHINE_PROMPT: Phrase = {
  en: "Which machine is it? If you're not sure of the name or ID, I can read out the registered machines.",
  hi: "कौन सी मशीन है? नाम या आईडी याद नहीं तो दर्ज मशीनों की लिस्ट सुना सकती हूँ।",
  mr: "कोणती मशीन आहे? नाव किंवा आयडी आठवत नसेल तर नोंदणीकृत नावांची यादी वाचू शकते.",
};
const MACHINE_HELP: Record<NonNullable<FaultDiscussion["machineHelp"]>, Phrase> = {
  list: {
    en: "No problem. I can read out the registered names. Or is a name or label already safely visible?",
    hi: "कोई बात नहीं। दर्ज नामों की लिस्ट सुना सकती हूँ। या कोई नाम या लेबल पहले से सुरक्षित जगह से दिख रहा है?",
    mr: "काही हरकत नाही. नोंदवलेली नावे वाचू शकते. किंवा नाव किंवा लेबल आधीच सुरक्षित जागेवरून दिसत आहे का?",
  },
  supervisor: {
    en: "That's okay. A supervisor or engineer will know the registered name, could you check with them? No machine is selected yet.",
    hi: "कोई बात नहीं। मशीन का दर्ज नाम सुपरवाइज़र या इंजीनियर से पूछ लीजिए। अभी कोई मशीन नहीं चुनी है।",
    mr: "हरकत नाही. नोंदवलेले नाव पर्यवेक्षक किंवा अभियंत्याला विचारा. अजून कोणतीही मशीन निवडलेली नाही.",
  },
  paused: {
    en: "Let's pause on the machine for now; I can't pick one without its registered name. Just tell me once you have it.",
    hi: "चलिए, नाम मिलने तक मशीन की बात यहीं रोकते हैं। दर्ज नाम के बिना मशीन तय नहीं कर सकती। नाम मिले तो बता दीजिए।",
    mr: "नाव मिळेपर्यंत मशीनचा विषय इथेच थांबवू. नोंदवलेल्या नावाशिवाय मशीन ओळखता येत नाही. नाव समजल्यावर सांगा.",
  },
};
const CANDIDATE: Variants<Phrase> = [
  { en: "Do you mean {name}?", hi: "क्या {name} की बात कर रहे हैं?", mr: "{name} म्हणायचे आहे का?" },
  { en: "Did you mean {name}?", hi: "आप {name} की बात कर रहे हैं?", mr: "तुम्हाला {name} म्हणायचे आहे का?" },
  { en: "Just to check, is it {name}?", hi: "एक बार पक्का कर लूँ, {name}?", mr: "खात्री करते, {name} का?" },
];
// The quantity clause stays identical across variants; only the lead-in rotates.
const STOCK: Variants<Phrase> = [
  { en: "There are {quantity} pieces of {label} available.", hi: "{label} के {quantity} पीस स्टॉक में हैं।", mr: "{label} चे {quantity} नग उपलब्ध आहेत." },
  { en: "Right now, there are {quantity} pieces of {label} available.", hi: "अभी {label} के {quantity} पीस स्टॉक में हैं।",
    mr: "सध्या {label} चे {quantity} नग उपलब्ध आहेत." },
  { en: "As per the record, there are {quantity} pieces of {label} available.", hi: "रिकॉर्ड के हिसाब से {label} के {quantity} पीस स्टॉक में हैं।",
    mr: "नोंदीनुसार {label} चे {quantity} नग उपलब्ध आहेत." },
];
const NO_ORDERS: Variants<Readonly<Record<"hi" | "mr", string>>> = [
  { hi: "{machine} के लिए कोई खुला वर्क ऑर्डर नहीं है।", mr: "{machine} साठी कोणताही उघडा कार्य आदेश नाही." },
  { hi: "{machine} पर अभी कोई खुला वर्क ऑर्डर नहीं है।", mr: "{machine} साठी सध्या एकही उघडा कार्य आदेश नाही." },
];
const ORDER_COUNT: Variants<Readonly<Record<"hi" | "mr", string>>> = [
  { hi: "{machine} के {count} खुले वर्क ऑर्डर हैं।", mr: "{machine} साठी {count} कार्य आदेश आहेत." },
  { hi: "{machine} पर {count} वर्क ऑर्डर खुले हैं।", mr: "{machine} च्या नोंदीत {count} कार्य आदेश आहेत." },
];

/** Fills `{name}` holes with already-spoken facts; a missing fact is a programming error, never a silent gap. */
function fill(template: string, facts: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = facts[key];
    if (value === undefined) throw new Error(`Missing reply fact: ${key}`);
    return value;
  });
}

function marathiConfirm(challenge: Challenge | null, word: string): string | null {
  if (!challenge) return ["haan", "हाँ", "हां", "ho", "hoy", "हो", "होय"].includes(word)
    ? "योग्य असल्यास होय म्हणा, नाहीतर नाही म्हणा." : null;
  return challenge.kind === "record" ? "पुष्टीसाठी टिकट आयडीचे सर्व अंक वेगवेगळे सांगा."
    : challenge.kind === "quantity" ? "पुष्टीसाठी प्रमाण सांगा."
    : challenge.kind === "machine" ? "पुष्टीसाठी मशीनचे पूर्ण नाव किंवा अंक वेगवेगळे सांगा."
    : "पुष्टीसाठी पार्टचा क्रमांक किंवा पूर्ण नाव सांगा.";
}

function renderMarathiReply(reply: OperationalReply, numbers: Readonly<NumberSpeech>, memory: ReplyMemory | undefined): string | null {
  const digits = (text: string) => spokenDigits(text, numbers.identifierLanguage);
  const quantity = (value: number, safety = false) => spokenQuantity(String(value), numbers.numberLanguage, safety);
  const machine = (label: string, safety = false) => spokenEquipment(label, "mr", safety, numbers);
  const fault = (text: string) => hasLanguageScript(text, "mr")
    ? `समस्या: ${spokenNumericText(text.trim(), numbers)}.` : `समस्या मूळ शब्दांत: "${spokenNumericText(text.trim(), numbers)}".`;
  switch (reply.kind) {
    case "fault_help": case "unsupported_operation": case "request_preview": return null;
    case "assistant_help": return assistantHelp(reply, "mr");
    case "greeting": return vary(memory, reply, "greeting", GREETINGS).mr;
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
    case "stock": return stockReply(reply, "mr", numbers, memory);
    case "orders":
      if (!reply.orders.length) return fill(vary(memory, reply, "orders", NO_ORDERS).mr, { machine: machine(reply.machine) });
      return fill(vary(memory, reply, "orders", ORDER_COUNT).mr, { machine: machine(reply.machine), count: quantity(reply.orders.length) }) + " "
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
      : reply.unknownMachine ? "ठीक आहे. कोणतीही विनंती पाठवलेली नाही. मशीनचे नाव किंवा अॅसेट लेबल मिळाल्यावर पुन्हा सांगा, मग पुढे जाऊ."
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
    : challenge.kind === "machine" ? "पक्का करने के लिए हाँ की जगह मशीन का नाम या नंबर दोबारा बोलिए।"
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

type FaultHelp = Extract<OperationalReply, { kind: "fault_help" }>;

/** Spoken words only: trailing punctuation would double up once the echo adds its own. */
function echoText(text: string, numbers: Readonly<NumberSpeech>): string {
  return spokenNumericText(text, numbers).trim().replace(/[\s.!?।,;:]+$/u, "");
}

/**
 * One read-only symptom turn: recap facts, acknowledge what the worker just said, then ask a single question.
 * Never proposes or submits a request; at most one soft offer per session when requests are available.
 */
function faultHelp(reply: FaultHelp, language: PhrasedLanguage, numbers: Readonly<NumberSpeech>, memory: ReplyMemory | undefined): string {
  // Machine prompts must stay identical for identical facts so the bridge can detect a repeat and escalate the help.
  const turn = reply.phase === "machine" ? undefined : memory;
  const pick = (slot: string, variants: Variants<Phrase>) => vary(turn, reply, slot, variants)[language];
  const equipment = (label: string) => spokenEquipment(label, numbers.numberLanguage, false, numbers);
  let prompt: string;
  if (reply.phase === "machine") prompt = machinePrompt(reply, language, numbers);
  else if (reply.phase === "history" && reply.urgent) {
    prompt = !reply.urgentAlert && offerOnce(memory, reply, "urgent_history") ? URGENT_HISTORY[language] : "";
    if (!reply.urgentAlert && reply.offerRequest !== false && offerOnce(memory, reply, "request_offer"))
      prompt = [prompt, REQUEST_OFFER[language]].filter(Boolean).join(" ");
  } else if (reply.phase === "history" && reply.guided) {
    prompt = GUIDED[reply.offerRequest !== false && offerOnce(memory, reply, "request_offer") ? "offer" : "plain"][language];
    if (reply.canReadHistory !== false) prompt += ` ${GUIDED.history[language]}`;
  } else if (reply.phase === "history") {
    prompt = pick("fault_history", HISTORY[reply.canReadHistory === false ? "share" : "read"]);
    if (reply.offerRequest !== false && offerOnce(memory, reply, "request_offer")) prompt += ` ${REQUEST_OFFER[language]}`;
  } else if (reply.noise === false && (reply.phase === "sound" || reply.phase === "onset"))
    prompt = pick(`fault_quiet_${reply.phase}`, QUIET_QUESTIONS[reply.phase]);
  else prompt = pick(`fault_${reply.phase}`, FAULT_QUESTIONS[reply.phase]);

  const leads: string[] = [];
  if (reply.urgent && reply.urgentAlert) leads.push(URGENT_SAFETY[language]);
  else if (reply.advice && !reply.urgent) leads.push(FAULT_ADVICE[language]);
  if (reply.knownMachine) leads.push(fill(KNOWN_MACHINE[language], { machine: equipment(reply.knownMachine) }));
  if (reply.rejectedCandidate) {
    const name = equipment(reply.rejectedCandidate);
    leads.push(language === "mr" ? `ठीक आहे, ${name} नाही.` : language === "hi" ? `ठीक है, ${name} नहीं।` : `Okay, not ${name}.`);
  }
  const said = [reply.acknowledgedObservation, reply.acknowledged]
    .flatMap(text => text ? [echoText(text, numbers)] : []).filter(Boolean);
  if (said.length) leads.push(fill(pick("fault_ack", FAULT_ECHO), { said: said.join(", ") }));
  if (reply.fragment) leads.push(FRAGMENT[language]);

  const labels = SUMMARY_LABELS[language], facts = reply.facts;
  const values = facts ? [facts.machine, facts.description, facts.onset, facts.pattern] : [];
  const summary = values.flatMap((value, index) => !value || values.indexOf(value) !== index ? []
    : [`${labels[index]}: "${index === 0 ? equipment(value) : spokenNumericText(value, numbers)}"`]).join(language === "hi" ? "। " : ". ");
  const guidance = reply.noGuidance ? NO_GUIDANCE[language] : reply.lookupUnavailable ? LOOKUP_UNAVAILABLE[language] : "";
  if (!leads.length && !summary && !guidance && (reply.phase === "sound" || reply.phase === "onset" || reply.phase === "pattern"))
    leads.push(pick("fault_ack", FAULT_ACK));
  if (reply.urgent && !prompt && !leads.length && !summary && !guidance) prompt = URGENT_REMINDER[language];
  return [summary && `${summary}${language === "hi" ? "।" : "."}`, guidance, ...leads, prompt].filter(Boolean).join(" ");
}

function machinePrompt(reply: FaultHelp, language: PhrasedLanguage, numbers: Readonly<NumberSpeech>): string {
  if (reply.machineHelp) return MACHINE_HELP[reply.machineHelp][language];
  if (!reply.heardMachine && !reply.machineCandidate) return MACHINE_PROMPT[language];
  const name = (label: string) => spokenEquipment(label, numbers.numberLanguage, false, numbers);
  if (reply.machineCandidate) return fill(CANDIDATE[0][language], { name: name(reply.machineCandidate) });
  const heard = name(reply.heardMachine ?? ""), names = reply.machineChoices?.map(name).join("; ");
  const mr = language === "mr", hi = language === "hi";
  // A registered group was named: it exists, so ask which of its members rather than saying it was not found.
  if (reply.machineGroup && reply.machineChoices && reply.machineChoices.length > 1) {
    const members = reply.machineChoices.map(name), or = mr ? " किंवा " : hi ? " या " : " or ";
    const options = `${members.slice(0, -1).join(", ")}${or}${members.at(-1)}`;
    return mr ? `${options} — ${reply.noise ? "कोणत्या मशीनमधून आवाज येत आहे?" : "कोणती मशीन?"} पूर्ण नाव सांगा.`
      : hi ? `${options} — ${reply.noise ? "किसमें आवाज आ रही है?" : "कौन सी मशीन है?"} पूरा नाम बताइए।`
      : `${options} — ${reply.noise ? "which one is making the noise?" : "which one is it?"} Say the full name.`;
  }
  const category = reply.missingMachineCategory === "motor" && registryCategoryName(reply.missingMachineCategory, language);
  // A motor is usually part of a machine: ask for the machine it belongs to.
  const component = reply.missingMachineCategory === "motor";
  const list = mr ? `${category ? `${category} चे नोंदवलेले नाव सापडले नाही. ` : ""}${component
    ? "ही मोटर कोणत्या मशीनमध्ये आहे? त्या मशीनचे नोंदवलेले नाव सांगा, किंवा " : ""}नोंदवलेल्या मशीनची यादी वाचू शकते.`
    : hi ? `${category ? `${category} का कोई दर्ज नाम नहीं मिला। ` : ""}${component
    ? "यह मोटर किस मशीन में लगी है? उस मशीन का दर्ज नाम बताइए, या " : ""}दर्ज मशीनों की लिस्ट सुना सकती हूँ।`
    : `${category ? `No registered ${category} names were found. ` : ""}${component
    ? "Which machine is this motor part of? Say that machine's registered name, or " : ""}I can read the registered machine names.`;
  return mr ? `"${heard}" हे नाव नोंदीत सापडले नाही. ${names ? `इतर नोंदणीकृत नावे: ${names}. यापैकी कोणते असल्यास पूर्ण नाव सांगा.` : list}`
    : hi ? `"${heard}" नाम रिकॉर्ड में नहीं मिला। ${names ? `दूसरे दर्ज नाम: ${names}। इनमें से कोई है तो पूरा नाम बताइए।` : list}`
    : `I couldn't find "${heard}" in the records. ${names ? `Other registered names: ${names}. Say the full name if it's one of these.` : list}`;
}

function stockReply(reply: Extract<OperationalReply, { kind: "stock" }>, language: Language, numbers: Readonly<NumberSpeech>,
  memory: ReplyMemory | undefined): string {
  const label = spokenDigits(reply.label, numbers.identifierLanguage), quantity = spokenQuantity(String(reply.quantity), numbers.numberLanguage);
  const summary = phrased(language) ? fill(vary(memory, reply, "stock", STOCK)[language], { label, quantity }) : {
    bn: `${label}-এর ${quantity}টি পাওয়া যায়।`,
    ta: `${label}: ${quantity} பாகங்கள் கிடைக்கின்றன.`, te: `${label}: ${quantity} భాగాలు అందుబాటులో ఉన్నాయి.`,
  }[language];
  if (!reply.includeRecordId || !reply.recordId) return summary;
  const id = spokenDigits(reply.recordId, numbers.identifierLanguage);
  const suffix: Record<Language, string> = {
    en: `CMMS part ID: ${id}.`, hi: `सीएमएमएस पार्ट आईडी ${id} है।`, mr: `सीएमएमएस पार्ट आयडी ${id}.`,
    bn: `সিএমএমএস পার্ট আইডি ${id}।`, ta: `சிஎம்எம்எஸ் பாக அடையாளம் ${id}.`, te: `సిఎంఎంఎస్ భాగం ఐడీ ${id}.`,
  };
  return `${summary} ${suffix[language]}`;
}

/** Only reviewed scaffolding is localised; verified number speech never changes the underlying identities. */
export function renderOperationalReply(reply: OperationalReply | undefined, language: Language,
  numbers: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH, memory: ReplyMemory | undefined = sessionReplyMemory(numbers)): string | null {
  if (!reply) return null;
  if (reply.incidentReport) {
    const text = renderOperationalReply({ ...reply, incidentReport: false }, language, numbers, memory);
    return text === null ? null : `${emergencyTicketNotice(language)} ${text}`;
  }
  if (reply.kind === "request_preview") {
    const prefix = { en: "Unsubmitted preview only; not confirmable.", hi: "सिर्फ मसौदा है; भेजा नहीं गया और पुष्टि से नहीं भेजा जा सकता।",
      mr: "फक्त मसुदा; पाठवलेला नाही आणि पुष्टी करून पाठवता येत नाही.", bn: "শুধু খসড়া; পাঠানো হয়নি, নিশ্চিত করে পাঠানো যাবে না।",
      ta: "வரைவு மட்டும்; அனுப்பப்படவில்லை, உறுதிப்படுத்தி அனுப்ப முடியாது.", te: "ముసాయిదా మాత్రమే; పంపలేదు, నిర్ధారణతో పంపలేరు." }[language];
    return `${prefix} ${spokenEquipment(reply.machine, language, false, numbers)}: "${reply.issue}".${reply.priority ? ` ${reply.priority}.` : ""}`;
  }
  if (reply.kind === "clarification" && reply.candidate) {
    const name = spokenEquipment(reply.candidate, numbers.numberLanguage, false, numbers);
    if (phrased(language)) return fill(vary(memory, reply, "candidate", CANDIDATE)[language], { name });
    return {
      bn: `আপনি কি ${name} বোঝাচ্ছেন?`, ta: `${name} என்பதைத்தான் சொல்கிறீர்களா?`, te: `${name} గురించే చెబుతున్నారా?` }[language];
  }
  if (reply.kind === "unsupported_operation") return phrased(language) ? vary(memory, reply, "delete", DELETE_UNSUPPORTED)[language] : {
    bn: "চৌকসে কাজের আদেশ মুছতে পারি না। তার বিবরণ পড়তে পারি।",
    ta: "சௌகஸில் வேலை ஆணைகளை நீக்க முடியாது. அவற்றின் விவரங்களைப் படிக்கலாம்.",
    te: "చౌకస్‌లో పని ఆదేశాలను తొలగించలేను. వాటి వివరాలను చదవగలను.",
  }[language];
  if (reply.kind === "greeting" && reply.salutation && reply.salutation !== "hello")
    return SALUTATIONS[reply.salutation][language];
  if (reply.kind === "fault_help") return phrased(language) ? faultHelp(reply, language, numbers, memory) : null;
  if (reply.kind === "record_read" || reply.kind === "sourced_answer") return reply.text;
  if (reply.kind === "clarification" && reply.faultConflict && language === "en")
    return "The fault details didn't match. Please say the full fault again.";
  if (reply.kind === "clarification" && reply.field === "machine" && reply.identificationHelp) {
    const nearest = reply.choices.map(name => spokenEquipment(name, language, reply.safety, numbers)).join(" / ");
    const offer = !nearest ? "" : {
      en: `The nearest registered machines: ${nearest}. If it is one of these, say its name. `,
      hi: `सबसे मिलती-जुलती दर्ज मशीनें: ${nearest}। इनमें से कोई है तो उसका नाम बोलिए। `,
      mr: `सर्वात जवळची नोंदणीकृत मशीन: ${nearest}. यापैकी असेल तर त्याचे नाव सांगा. `,
      bn: `সবচেয়ে কাছের নথিভুক্ত মেশিন: ${nearest}। এর মধ্যে হলে নামটি বলুন। `,
      ta: `அருகிலுள்ள பதிவு இயந்திரங்கள்: ${nearest}. இவற்றில் ஒன்று என்றால் அதன் பெயரைச் சொல்லுங்கள். `,
      te: `దగ్గరగా ఉన్న నమోదిత యంత్రాలు: ${nearest}. వీటిలో ఒకటైతే దాని పేరు చెప్పండి. `,
    }[language];
    return offer + {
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
  if (reply.kind === "greeting") return phrased(language) ? vary(memory, reply, "greeting", GREETINGS)[language] : GREETING[language];
  if (reply.kind === "voice_sample") return SAMPLE[language];
  if (reply.kind === "stock") return stockReply(reply, language, numbers, memory);
  if (reply.kind === "cmms") {
    return renderCmmsRead(reply, language, numbers, memory);
  }
  if (language === "mr") return renderMarathiReply(reply, numbers, memory);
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
      if (!reply.orders.length) return fill(vary(memory, reply, "orders", NO_ORDERS).hi, { machine: machine(reply.machine) });
      if (reply.orders.some(order => !order.status || !STATUS[order.status])) return null;
      return fill(vary(memory, reply, "orders", ORDER_COUNT).hi, { machine: machine(reply.machine), count: quantity(reply.orders.length) }) + " "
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
        text = reply.step === 0 ? `${equipment}। समस्या: ${spokenNumericText(a.issue.trim(), numbers)}।${line ? ` ${line}।` : ""} इससे मेंटेनेंस रिक्वेस्ट बनेगी।` : `${line}।`;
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
      : reply.unknownMachine ? "ठीक है। कोई रिक्वेस्ट नहीं भेजी गई। मशीन का नाम या एसेट लेबल मिलने पर फिर बताइए, तब आगे बढ़ेंगे।"
      : "ठीक है, रिक्वेस्ट रद्द कर दी।";
    case "in_progress": return "रिक्वेस्ट भेजी जा रही है। नतीजा आने तक इसे दोबारा न भेजें।";
    case "nothing_pending": return "अभी confirm करने के लिए कोई रिक्वेस्ट बाकी नहीं है।";
    case "unsupported":
      return reply.reason === "parts" ? "MaintainX में पार्ट रिक्वेस्ट अभी जुड़ी नहीं है। कोई रिक्वेस्ट नहीं भेजी गई। पार्ट के लिए मंज़ूर CMMS तरीका इस्तेमाल करें।"
        : reply.reason === "approval" ? "इंजीनियर की मंजूरी वाला तरीका अभी जुड़ा नहीं है। यह रिक्वेस्ट नहीं भेजी गई।"
        : reply.reason === "writes_disabled" ? "इस कनेक्शन से MaintainX पर टिकट भेजना बंद है। नया टिकट नहीं बना है।"
        : "यह काम अभी यहाँ नहीं हो सकता। कोई रिक्वेस्ट नहीं भेजी गई।";
    case "cmms_error":
      if (reply.code === "read_only") return "यह कनेक्शन केवल जानकारी देखने के लिए है। कोई बदलाव नहीं किया गया।";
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
