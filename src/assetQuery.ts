import { hasLanguageScript, type Language } from "./language.js";
import { DEFAULT_NUMBER_SPEECH, type NumberSpeech } from "./numberSpeech.js";
import { spokenEquipment } from "./readback.js";
import { VoiceIntentError } from "./voiceIntent.js";

const categories = {
  motor: ["motor", "motors", "मोटर", "मोटर्स", "মোটর", "மோட்டார்", "మోటార్", "మోటార్లు"],
  pump: ["pump", "pumps", "पंप", "पम्प", "পাম্প", "பம்ப்", "పంపు", "పంపులు"],
  compressor: ["compressor", "compressors", "कंप्रेसर", "कम्प्रेसर", "কম্প্রেসর", "கம்ப்ரசர்", "కంప్రెసర్"],
  conveyor: ["conveyor", "conveyors", "कन्वेयर", "কনভেয়র", "கன்வேயர்", "కన్వేయర్"],
  fan: ["fan", "fans", "पंखे", "पंखा", "ফ্যান", "விசிறி", "ఫ్యాన్"],
  press: ["press", "presses", "प्रेस"],
  furnace: ["furnace", "furnaces", "भट्टी"],
} as const;
export type AssetCategory = keyof typeof categories;
export type AssetFocus = { kind: "category"; category?: AssetCategory }
  | { kind: "all"; count: boolean } | { kind: "categories"; exclude?: AssetCategory[] } | { kind: "lookup"; name: string };
const words = (value: string) => value.toLocaleLowerCase().replace(/[?.!।,]/gu, "").trim().split(/\s+/u);
const generic = /^(?:machines?|assets?|equipment|मशीन(?:ें|े|ों)?|एसेट(?:्स)?|असेट(?:्स)?|यंत्र|यंत्रे|उपकरण|उपकरणं|उपकरणे|মেশিন|இயந்திரங்கள்|యంత్రాలు)$/iu;
const missingId = /^(?:(?:मुझे\s+)?(?:आईडी|नाम|मशीन का नाम)(?:\s+या\s+(?:आईडी|नाम))?\s+(?:(?:याद|पता)\s+नहीं|नहीं\s+(?:पता|याद))(?:\s+है)?|(?:I\s+)?(?:don['’]t|do not)\s+(?:know|remember)\s+(?:(?:the|its|machine|asset)\s+)*(?:name|ID)(?:\s+or\s+(?:name|ID))?|(?:mujhe\s+)?(?:id|naam)\s+(?:(?:yaad|pata)\s+nahi|nahi\s+(?:pata|yaad))(?:\s+hai)?)[।.!?]*$/iu;

export function missingAssetId(text: string): boolean {
  return missingId.test(text.trim());
}

export function uncertainAssetIdentity(text: string): boolean {
  return missingAssetId(text) || /^(?:(?:uh|um|ah|अह|उह)[,\s]*)?(?:(?:मुझे\s+)?(?:आईडिया|आइडिया|पता|मालूम)\s+नहीं(?:\s+है)?|(?:I\s+)?(?:have\s+)?no idea|I don['’]t know)[।.!?]*$/iu.test(text.trim());
}

export function assetIdsRequested(text: string): boolean {
  if (/\bwithout\s+(?:asset\s+|machine\s+)?ids?\b|आईडी\s+के बिना/iu.test(text)) return false;
  return /\b(?:with|including|and)\s+(?:their\s+)?(?:asset\s+|machine\s+)?ids?\b|\b(?:list|read|say|show|tell)\s+(?:(?:me|the|all|their|asset|machine)\s+)*ids?\b|आईडी\s*(?:के साथ|सहित|भी|बताइए|बताएं|बताओ|सुनाइए)|नाम\s+और\s+आईडी/iu.test(text);
}

export function assetNameCategory(name: string): AssetCategory | undefined {
  const found = (Object.keys(categories) as AssetCategory[]).filter(category => categoryNameMatches(category, name));
  return found.length === 1 ? found[0] : undefined;
}

export function assetQueryFocus(question: string, args: Record<string, unknown>, equipmentContext = true): AssetFocus | undefined {
  if (args.intent === undefined) {
    if (args.turn !== undefined) throw new VoiceIntentError("Specify list, count, groups or lookup for asset discovery.");
    return assetFocus(question, equipmentContext);
  }
  if (typeof args.intent !== "string" || !["list", "count", "groups", "lookup"].includes(args.intent))
    throw new VoiceIntentError("Unsupported equipment read intent.");
  if (!question.trim()) throw new VoiceIntentError("A current equipment question is required.");
  for (const key of ["group", "name"]) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "string" || value.length > 160))
      throw new VoiceIntentError("Invalid equipment read subject.");
  }
  const group = typeof args.group === "string" ? args.group.trim() : "";
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const category = (value: string) => (Object.keys(categories) as AssetCategory[])
    .find(key => categories[key].some(alias => alias === value.toLocaleLowerCase()));
  const excluded = args.exclude_groups;
  if (excluded !== undefined && (!Array.isArray(excluded) || excluded.length > 7
    || !excluded.every(value => typeof value === "string" && value.trim().length > 0 && value.length <= 160)))
    throw new VoiceIntentError("Invalid excluded equipment groups.");
  if (args.intent === "groups") {
    if (group || name) throw new VoiceIntentError("Group discovery cannot select equipment.");
    const exclude: AssetCategory[] = [];
    for (const value of excluded ?? []) {
      const key = category(value.trim());
      if (!key) return { kind: "category" };
      if (!exclude.includes(key)) exclude.push(key);
    }
    return { kind: "categories", ...(exclude.length ? { exclude } : {}) };
  }
  if (excluded?.length) throw new VoiceIntentError("Only group discovery can exclude groups.");
  if (args.intent === "lookup") {
    if (!name || group) throw new VoiceIntentError("An equipment lookup needs one exact name or ID.");
    return { kind: "lookup", name };
  }
  if (name) throw new VoiceIntentError("Use an exact lookup to select named equipment.");
  return group ? { kind: "category", category: category(group) } : { kind: "all", count: args.intent === "count" };
}

export function assetFocus(question: string, equipmentContext = false): AssetFocus | undefined {
  let text = question.trim().replace(/\s+(?:with|without|including|and)\s+(?:their\s+)?(?:asset\s+|machine\s+)?ids?[.!?]*$/iu, "")
    .replace(/\s+आईडी\s+(?:के साथ|सहित)/u, "");
  const misheardId = text.match(/^((?:(?:दर्ज|पंजीकृत|सभी)\s+)?मशीनों की सूची(?:\s+(?:बताएं|बताइए|बताओ|दिखाएं))?)[।.!?]\s*मुझे ऑर्डर याद नहीं[।.!?]*$/u);
  if (misheardId) text = misheardId[1];
  const aside = text.match(/^(.*?)(?:[,;]\s*|\s+)((?:मुझे|आईडी|नाम|मशीन का नाम|I |mujhe |id |naam ).*)$/iu);
  if (aside && missingAssetId(aside[2])) text = aside[1].trim();
  if (equipmentContext && /^(?:(?:what|which) (?:equipment |machine |registered )?(?:categories|groups|types)(?: (?:are (?:there|available)|do you have))?|(?:मशीनों की )?(?:कौन\s*सी(?:[-\s]+कौन\s*सी)?|कौन[-\s]+कौन\s*सी|क्या(?: क्या)?) (?:श्रेणी|श्रेणियाँ|श्रेणियां|समूह)(?: (?:है|हैं|उपलब्ध हैं))?|(?:कोणत्या|कुठल्या) (?:श्रेणी|गट|प्रकार)(?: आहेत)?)[?।.!]*$/iu.test(text))
    return { kind: "categories" };
  if (!text || /\b(?:what is|what are|define|definition|explain|how.*work|used|required|needed)\b|क्या है|म्हणजे काय|কী|என்றால்|అంటే/u.test(text.toLowerCase())) return;
  if (/\b(?:tickets?|work orders?|parts?|bearings?|stock|inventory|repair|fault|breakdown)\b|कार्य आदेश|टिकट|बेयरिंग|स्टॉक/iu.test(text)) return;
  const marathiList = text.match(/^(?:(?:प्लांटमध्ये|कारखान्यात)\s+)?(?:आता\s+)?(?:कुठली|कोणती)\s+(.+?)\s+आहेत[।?]*$/u);
  const hindiList = text.match(/^(?:(?:हमारे|इस)\s+)?(?:(?:प्लांट|कारखाने|साइट)\s+में\s+)?(?:कौन(?:[-\s]+कौन)?\s*(?:से|सी)|क्या\s+क्या)\s+(.+?)\s+(?:हैं|है)[।?!]*$/u);
  const hinglishList = text.match(/^(?:(?:(?:hamare|humare|is|iss)\s+)?(?:plant|factory|site)\s+(?:me|mein)\s+)?(?:(?:kaun|kon|koun)\s*(?:se|si)?(?:[-\s]+(?:kaun|kon|koun|kopn)\s*(?:se|si)?)?|kya(?:\s+kya)?)\s+(.+?)\s+(?:hai|hain|he)[।?!]*$/iu);
  const collection = !!(marathiList || hindiList || hinglishList) || /\b(?:how many|count|list|show|kitne|kitni|kitna|kiti)\b|कितन|किती|सूची|लिस्ट|কত|তালিকা|எத்தனை|பட்டியல்|ఎన్ని|జాబితా/iu.test(text);
  const count = /\b(?:how many|count|kitne|kitni|kitna|kiti)\b|कितन|किती|কত|எத்தனை|ఎన్ని/iu.test(text);
  const plant = /\b(?:plant|factory|site|registered|machines?|assets?|equipment)\b|प्लांट|कारखान|मशीन|नोंदणीकृत|उपकरणं|उपकरणे|यंत्रे|কারখানা|மெஷின்|ஆலை|ప్లాంట్/iu.test(text);
  if (!plant && (/\b(?:types?|kinds?) of\b.*\b(?:exist|are there)\b/iu.test(text)
    || /\b(?:in|inside|for) an?\s+\p{L}/iu.test(text)
    || /\b(?:in|inside|for) the (?:car|motor|pump|engine|robot)\b/iu.test(text)
    || /\b(?:does|do) (?:an?|the)\s+.+\b(?:use|have|need|contain)\b/iu.test(text)
    || /(?:कार|गाड़ी|रोबोट|इंजन|पंप)\s+में/u.test(text))) return;
  const tokenSet = new Set(words(text));
  const matching = (Object.keys(categories) as AssetCategory[]).filter(key => categories[key].some(alias => tokenSet.has(alias)));
  if (collection) {
    if ((plant || matching.length) && /\b(?:not|except|excluding|running|working|broken|active|inactive|operational|electric|hydraulic)\b|इलेक्ट्रिक|विद्युत|हाइड्रोलिक|चालू|बंद|बन्द|खराब|छोड़कर|वगळून|চালু|নষ্ট|இயங்கும்|பழுதான|నడుస్తున్న|పాడైన/iu.test(text))
      return { kind: "category" };
    let subject = text.match(/\b(?:how many|kitne|kitni|kitna|kiti)\s+(.+?)(?:\s+(?:are|is|do|does|in|at|hai|hain|aahet|ahet|available|present|registered)\b|[?.!]|$)/iu)?.[1]
      ?? text.match(/\b(?:list|show|count)(?:\s+(?:me|all|the|registered|available|our))*\s+(.+?)(?:\s+(?:in|at|from|registered|available)\b|[?.!]|$)/iu)?.[1]
      ?? text.match(/कितन[ेीा]\s+(.+?)(?:\s+(?:हैं|है|आहेत|मौजूद|उपलब्ध)|[?।]|$)/u)?.[1]
      ?? text.match(/^(?:(?:प्लांट|कारखाने)\s+में\s+)?(?:(?:पंजीकृत|दर्ज|सभी|कुल|उपलब्ध)\s+)*(.+?)\s+की\s+(?:सूची|लिस्ट)(?:\s+(?:बताओ|बताएं|बताइए|दिखाओ|दिखाएं|दिखाइए|सुनाओ|सुनाएं|सुनाइए))?[।?]*$/u)?.[1]
      ?? marathiList?.[1] ?? hindiList?.[1] ?? hinglishList?.[1];
    if (subject) subject = subject.replace(/^(?:(?:all|the|registered|available|our)\s+)+/iu, "").trim();
    if (subject && /\p{N}/u.test(subject)) return { kind: "lookup", name: subject };
    if (subject && generic.test(subject)) return { kind: "all", count };
    if (matching.length === 1) {
      if ((!subject && /सूची|लिस्ट/u.test(text)) || subject && !categories[matching[0]].some(alias => alias === subject!.toLowerCase())) return { kind: "category" };
      return { kind: "category", category: matching[0] };
    }
    if (plant) return { kind: "category" };
  }
  if (equipmentContext && matching.length === 1 && tokenSet.size === 1) return { kind: "category", category: matching[0] };
  const lookup = text.match(/^(?:please\s+)?(?:tell me about|find|look up|show(?: me)?(?: details (?:of|for))?|where is|is there|do we have)\s+(.+?)(?:\s+(?:in|at) (?:the |our )?(?:plant|factory|site))?[?.!]*$/iu)?.[1]
    ?? text.match(/(?:मशीन|एसेट)\s+(.+?)\s*(?:की जानकारी|कहाँ है|कहां है|है क्या|मौजूद है)[?।]*$/u)?.[1];
  if (lookup && (equipmentContext || plant || matching.length || /\p{N}/u.test(lookup))) {
    return { kind: "lookup", name: lookup.replace(/^(?:an?|the)\s+/iu, "").trim() };
  }
  return;
}

export function categoryNameMatches(category: AssetCategory, label: string): boolean {
  return words(label).some(word => categories[category].some(alias => alias === word));
}

export function registryGroupSpeech(labels: readonly string[], language: Language, exclude: readonly AssetCategory[] = [],
  numberSpeech: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const keys = Object.keys(categories) as AssetCategory[];
  const groups = keys
    .filter(category => !exclude.includes(category) && labels.some(label => categoryNameMatches(category, label)))
    .map(category => categories[category].find(alias => hasLanguageScript(alias, language)) ?? category);
  const names = groups.join(", ");
  const other = labels.filter(label => !keys.some(category => categoryNameMatches(category, label)))
    .slice(0, 3).map(label => spokenEquipment(label, language, false, numberSpeech)).join(", ");
  return {
    en: `${names ? `Accessible name-based groups: ${names}.` : `No ${exclude.length ? "other " : ""}supported name-based groups matched the accessible registered names.`}${other ? ` Other registered names without a verified group include: ${other}.` : ""} These are registered-name groups, not verified CMMS categories or a complete plant inventory. Ask for a group's list, or all registered machines.`,
    hi: `${names ? `नामों से बने ग्रुप: ${names}।` : `दर्ज नामों से कोई ${exclude.length ? "दूसरा " : ""}जाना हुआ ग्रुप नहीं मिला।`}${other ? ` कुछ और दर्ज मशीनों के नाम हैं: ${other}। इनका ग्रुप पक्का नहीं है।` : ""} ये CMMS में जाँचकर तय किए गए ग्रुप या पूरे प्लांट की लिस्ट नहीं हैं। किसी ग्रुप या सभी दर्ज मशीनों की लिस्ट पूछ सकते हैं।`,
    mr: `${names ? `उपलब्ध नावांवर आधारित गट: ${names}.` : `उपलब्ध नोंदणीकृत नावांत ${exclude.length ? "इतर " : ""}ओळखीचे गट सापडले नाहीत.`}${other ? ` गट पडताळलेला नसलेली इतर काही नोंदणीकृत नावे: ${other}.` : ""} हे नावांचे गट आहेत, पडताळलेल्या सीएमएमएस श्रेणी किंवा संपूर्ण प्लांटची यादी नाही. गटाची किंवा सर्व नोंदणीकृत मशीनची यादी विचारा.`,
    bn: `${names ? `অনুমোদিত নামভিত্তিক গোষ্ঠী: ${names}।` : `অনুমোদিত নথিভুক্ত নামে ${exclude.length ? "অন্য " : ""}পরিচিত গোষ্ঠী মেলেনি।`}${other ? ` যাচাইকৃত গোষ্ঠী ছাড়া অন্য কিছু নথিভুক্ত নাম: ${other}।` : ""} এগুলি নামের গোষ্ঠী, যাচাইকৃত সিএমএমএস শ্রেণি বা পুরো প্ল্যান্টের তালিকা নয়। কোনো গোষ্ঠীর বা সব নথিভুক্ত মেশিনের তালিকা চান।`,
    ta: `${names ? `அனுமதிக்கப்பட்ட பெயர் அடிப்படைக் குழுக்கள்: ${names}.` : `அனுமதிக்கப்பட்ட பதிவுப் பெயர்களில் ${exclude.length ? "வேறு " : ""}அறிந்த குழுக்கள் பொருந்தவில்லை.`}${other ? ` சரிபார்த்த குழு இல்லாத வேறு சில பதிவுப் பெயர்கள்: ${other}.` : ""} இவை பெயர் குழுக்கள்; சரிபார்த்த சிஎம்எம்எஸ் வகைகளோ முழு ஆலைப் பட்டியலோ அல்ல. குழுவின் பட்டியல் அல்லது அனைத்துப் பதிவு இயந்திரங்களையும் கேளுங்கள்.`,
    te: `${names ? `అందుబాటులోని పేర్ల ఆధారిత సమూహాలు: ${names}.` : `అందుబాటులోని నమోదిత పేర్లలో ${exclude.length ? "ఇతర " : ""}తెలిసిన సమూహాలు లేవు.`}${other ? ` ధృవీకరించిన సమూహం లేని మరికొన్ని నమోదిత పేర్లు: ${other}.` : ""} ఇవి పేర్ల సమూహాలు, ధృవీకరించిన సీఎంఎంఎస్ వర్గాలు లేదా మొత్తం ప్లాంట్ జాబితా కావు. ఒక సమూహం లేదా అన్ని నమోదిత యంత్రాల జాబితా అడగండి.`,
  }[language];
}

export function assetNotice(kind: "unknown" | "ambiguous" | "unsupported" | "registry", language: Language): string {
  return {
    registry: {
      en: "That needs the accessible registered equipment records, not general knowledge. I have not guessed a plant count.",
      hi: "इसके लिए आपकी लिस्ट के मशीन रिकॉर्ड चाहिए। मैंने प्लांट की गिनती का अंदाज़ा नहीं लगाया है।",
      mr: "यासाठी उपलब्ध नोंदणीकृत मशीनच्या नोंदी हव्यात, सामान्य ज्ञान नाही. प्लांटच्या संख्येचा अंदाज लावलेला नाही.",
      bn: "এর জন্য অনুমতিপ্রাপ্ত যন্ত্রের রেকর্ড দরকার, সাধারণ জ্ঞান নয়। প্ল্যান্টের সংখ্যা অনুমান করিনি।",
      ta: "இதற்கு அணுக அனுமதித்த சாதனப் பதிவுகள் தேவை, பொது அறிவு அல்ல. ஆலை எண்ணிக்கையை ஊகிக்கவில்லை.",
      te: "దీనికి అందుబాటులోని నమోదిత యంత్ర రికార్డులు అవసరం, సాధారణ జ్ఞానం కాదు. ప్లాంట్ సంఖ్యను ఊహించలేదు.",
    },
    unknown: {
      en: "No matching equipment record was found in the accessible registered plant records. Give its full registered name, model or exact asset ID; this does not mean the machine is physically absent.",
      hi: "आपकी लिस्ट में यह मशीन नहीं मिली। पूरा नाम, मॉडल या एसेट आईडी बताइए। इसका मतलब यह नहीं कि मशीन प्लांट में है ही नहीं।",
      mr: "उपलब्ध नोंदणीकृत प्लांट नोंदीत ही मशीन सापडली नाही. पूर्ण नोंदणीकृत नाव, मॉडेल किंवा अचूक आयडी सांगा. याचा अर्थ मशीन प्रत्यक्षात नाही असा नाही.",
      bn: "অনুমতিপ্রাপ্ত নথিভুক্ত প্ল্যান্ট রেকর্ডে মেলানো যন্ত্র পাইনি। পুরো নাম, মডেল বা সঠিক অ্যাসেট আইডি বলুন। এর অর্থ যন্ত্রটি বাস্তবে নেই নয়।",
      ta: "அணுக அனுமதித்த ஆலைப் பதிவுகளில் பொருந்தும் சாதனம் இல்லை. முழுப் பதிவு பெயர், மாடல் அல்லது சரியான அடையாளத்தைக் கூறுங்கள். சாதனம் உண்மையில் இல்லை என்று இதன் பொருள் அல்ல.",
      te: "అందుబాటులోని నమోదిత ప్లాంట్ రికార్డుల్లో సరిపోలే యంత్రం దొరకలేదు. పూర్తి పేరు, మోడల్ లేదా ఖచ్చితమైన ఆస్తి ఐడీ చెప్పండి. యంత్రం భౌతికంగా లేదని దీని అర్థం కాదు.",
    },
    ambiguous: {
      en: "More than one registered record matches. Which full registered name or exact asset ID do you mean?",
      hi: "एक से ज़्यादा दर्ज रिकॉर्ड मिले। किस पूरे दर्ज नाम या एसेट की पूरी आईडी की बात है?",
      mr: "एकापेक्षा जास्त नोंदी जुळतात. पूर्ण नोंदणीकृत नाव किंवा अचूक आयडी सांगा.",
      bn: "একাধিক নথিভুক্ত রেকর্ড মিলছে। পুরো নাম বা সঠিক অ্যাসেট আইডি বলুন।",
      ta: "ஒன்றுக்கு மேற்பட்ட பதிவுகள் பொருந்துகின்றன. முழுப் பெயர் அல்லது சரியான அடையாளத்தைக் கூறுங்கள்.",
      te: "ఒకటి కంటే ఎక్కువ నమోదిత రికార్డులు సరిపోతున్నాయి. పూర్తి పేరు లేదా ఖచ్చితమైన ఐడీ చెప్పండి.",
    },
    unsupported: {
      en: "I cannot verify that equipment category from these registered names. Give a supported category such as motors, or an exact registered name or asset ID. I have not substituted other machines.",
      hi: "इन नामों से इस तरह की मशीन का रिकॉर्ड पक्का नहीं हो रहा। मोटर जैसा ग्रुप, पूरा दर्ज नाम या एसेट आईडी बताइए। मैंने दूसरी मशीनें नहीं चुनी हैं।",
      mr: "या नोंदणीकृत नावांवरून ती मशीन श्रेणी पडताळता येत नाही. मोटरसारखी स्पष्ट श्रेणी, पूर्ण नाव किंवा आयडी सांगा. दुसरी मशीन निवडलेली नाही.",
      bn: "এই নথিভুক্ত নাম থেকে ওই যন্ত্রশ্রেণি যাচাই করতে পারছি না। মোটরের মতো স্পষ্ট শ্রেণি, পুরো নাম বা আইডি বলুন। অন্য যন্ত্র বেছে নিইনি।",
      ta: "இந்தப் பதிவு பெயர்களிலிருந்து அந்தச் சாதன வகையை உறுதிப்படுத்த முடியவில்லை. மோட்டார் போன்ற தெளிவான வகை, முழுப் பெயர் அல்லது அடையாளத்தைக் கூறுங்கள். வேறு சாதனத்தைத் தேர்ந்தெடுக்கவில்லை.",
      te: "ఈ నమోదిత పేర్ల నుండి ఆ యంత్ర వర్గాన్ని నిర్ధారించలేను. మోటార్ వంటి స్పష్టమైన వర్గం, పూర్తి పేరు లేదా ఐడీ చెప్పండి. వేరే యంత్రాన్ని ఎంచుకోలేదు.",
    },
  }[kind][language];
}

export function categoryRegistrySpeech(language: Language, count: string, names: string): string {
  return {
    en: `${count} registered names match that category. ${names} This is a name-based registry result, not a complete physical plant inventory.`,
    hi: `उस ग्रुप के ${count} दर्ज नाम मिले। ${names} यह दर्ज नामों से मिली जानकारी है। पूरे प्लांट की असली गिनती नहीं।`,
    mr: `त्या श्रेणीची ${count} नोंदणीकृत नावे जुळली. ${names} हे नावांवर आधारित नोंदीचे उत्तर आहे, प्रत्यक्ष संपूर्ण प्लांटची मोजणी नाही.`,
    bn: `ওই শ্রেণিতে ${count} নথিভুক্ত নাম মিলেছে। ${names} এটি নামভিত্তিক রেজিস্ট্রির ফল, পুরো প্ল্যান্টের বাস্তব গণনা নয়।`,
    ta: `அந்த வகையில் ${count} பதிவு பெயர்கள் பொருந்துகின்றன. ${names} இது பெயர் அடிப்படையிலான பதிவின் முடிவு, முழு ஆலையின் உண்மையான கணக்கெடுப்பு அல்ல.`,
    te: `ఆ వర్గంలో ${count} నమోదిత పేర్లు సరిపోలాయి. ${names} ఇది పేర్ల ఆధారిత రిజిస్ట్రీ ఫలితం, మొత్తం ప్లాంట్ భౌతిక లెక్క కాదు.`,
  }[language];
}
