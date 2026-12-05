import { hasLanguageScript, type Language } from "./language.js";
import { normalize } from "./normalize.js";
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
export type AssetFocus = { kind: "category"; category?: AssetCategory; count?: boolean; ask?: string }
  | { kind: "all"; count: boolean } | { kind: "categories"; exclude?: string[]; ask?: string } | { kind: "lookup"; name: string };
export type RegistryRecord = { label: string; type?: string | null };
export type RegistryGroup = { name: string; type?: string; labels: string[] };
// Spoken forms of stock-part families; used only to match a spoken word to actual part record names.
const partFamilies = { bearing: ["bearing", "bearings", "बेयरिंग", "बेअरिंग", "बेरिंग", "बियरिंग", "বিয়ারিং", "பேரிங்", "బేరింగ్"] } as const;
const words = (value: string) => value.toLocaleLowerCase().replace(/[?.!।,]/gu, "").trim().split(/\s+/u);
const generic = /^(?:machines?|assets?|equipment|मशीन(?:ें|े|ों)?|एसेट(?:्स)?|असेट(?:्स)?|यंत्र|यंत्रे|उपकरण|उपकरणं|उपकरणे|মেশিন|இயந்திரங்கள்|యంత్రాలు)$/iu;
const missingId = /^(?:(?:मुझे\s+)?(?:आईडी|नाम|मशीन का नाम)(?:\s+या\s+(?:आईडी|नाम))?\s+(?:(?:याद|पता)\s+नहीं|नहीं\s+(?:पता|याद))(?:\s+है)?|(?:I\s+)?(?:don['’]t|do not)\s+(?:know|remember)\s+(?:(?:the|its|machine|asset)\s+)*(?:name|ID)(?:\s+or\s+(?:name|ID))?|(?:mujhe\s+)?(?:id|naam)\s+(?:(?:yaad|pata)\s+nahi|nahi\s+(?:pata|yaad))(?:\s+hai)?)[।.!?]*$/iu;

export function missingAssetId(text: string): boolean {
  return missingId.test(text.trim());
}

export function uncertainAssetIdentity(text: string): boolean {
  return missingAssetId(text) || /^(?:(?:uh|um|ah|अह|उह)[,\s]*)?(?:(?:मुझे\s+)?(?:आईडिया|आइडिया|पता|मालूम)\s+नहीं(?:\s+है)?|नहीं\s+(?:पता|मालूम)(?:\s+मुझे)?|(?:मला\s+)?माहित\s+नाही|(?:I\s+)?(?:have\s+)?no idea|(?:I\s+)?don['’]t know)[।.!?]*$/iu.test(text.trim());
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
  if (args.intent === "count" && args.turn !== undefined) {
    if (args.count_scope !== "all_assets" && args.count_scope !== "group")
      throw new VoiceIntentError("A count must explicitly select all_assets or group scope.");
    if (args.count_scope === "group" && !group || args.count_scope === "all_assets" && group)
      throw new VoiceIntentError("Group counts require a nonempty preserved group; all-assets counts must not select a group.");
  }
  const category = (value: string) => (Object.keys(categories) as AssetCategory[])
    .find(key => categories[key].some(alias => alias === value.toLocaleLowerCase()));
  const excluded = args.exclude_groups;
  if (excluded !== undefined && (!Array.isArray(excluded) || excluded.length > 7
    || !excluded.every(value => typeof value === "string" && value.trim().length > 0 && value.length <= 160)))
    throw new VoiceIntentError("Invalid excluded equipment groups.");
  if (args.intent === "groups") {
    if (name) throw new VoiceIntentError("Group discovery cannot select equipment.");
    const exclude: string[] = [];
    for (const value of excluded ?? []) if (!exclude.includes(value.trim())) exclude.push(value.trim());
    return { kind: "categories", ...(exclude.length ? { exclude } : {}), ...(group ? { ask: group } : {}) };
  }
  if (excluded?.length) throw new VoiceIntentError("Only group discovery can exclude groups.");
  if (args.intent === "lookup") {
    if (!name || group) throw new VoiceIntentError("An equipment lookup needs one exact name or ID.");
    return { kind: "lookup", name };
  }
  if (name) throw new VoiceIntentError("Use an exact lookup to select named equipment.");
  const known = group ? category(group) : undefined;
  return group ? { kind: "category", category: known, ...(known ? {} : { ask: group }), ...(args.intent === "count" ? { count: true } : {}) }
    : { kind: "all", count: args.intent === "count" };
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

export function registryCategoryName(category: AssetCategory, language: Language): string {
  return categories[category].find(alias => hasLanguageScript(alias, language)) ?? category;
}

const fold = (value: string) => value.normalize("NFC").toLocaleLowerCase().replace(/[?.!।,;:"“”]/gu, " ").trim().replace(/\s+/gu, " ");
const nameStem = (label: string) => label.trim().replace(/\s+(?:\S*\p{N}\S*|\p{L})$/u, "").trim() || label.trim();

// Groups come from the records: the CMMS record type when present, otherwise the registered name minus its ID suffix.
export function registryGroups(records: readonly (string | RegistryRecord)[]): RegistryGroup[] {
  const groups = new Map<string, { type?: string; stems: string[][]; labels: string[] }>();
  for (const record of records) {
    const { label, type } = typeof record === "string" ? { label: record, type: undefined } : record;
    const stem = nameStem(label), kind = type?.trim() || undefined;
    const key = kind ? `type:${fold(kind)}` : `name:${fold(stem)}`;
    const group = groups.get(key) ?? { type: kind, stems: [], labels: [] };
    group.stems.push(stem.split(/\s+/u));
    group.labels.push(label);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => {
    const common = group.stems.reduce((shared, words) => {
      let i = 0;
      while (i < shared.length && i < words.length && fold(shared[i]) === fold(words[i])) i++;
      return shared.slice(0, i);
    });
    return { name: common.join(" ") || group.type || group.stems[0].join(" "), ...(group.type ? { type: group.type } : {}), labels: group.labels };
  });
}

export function registryGroupMatches(group: RegistryGroup, asked: string): boolean {
  const value = fold(asked);
  if (!value) return false;
  // Spoken Devanagari/other-script forms ("हाइड्रोलिक प्रेस") are compared through their Latin registry terms.
  const latin = fold(normalize(asked));
  const forms = new Set([value, value.replace(/s$/u, ""), value.replace(/es$/u, ""), latin, latin.replace(/s$/u, ""), latin.replace(/es$/u, "")]);
  const phrases = [fold(group.name), group.type ? fold(group.type) : ""].filter(Boolean);
  if (phrases.some(phrase => forms.has(phrase))) return true;
  const words = new Set(phrases.flatMap(phrase => phrase.split(" ")));
  const category = (Object.keys(categories) as AssetCategory[]).find(key => categories[key].some(alias => alias === value));
  if (category && categories[category].some(alias => words.has(alias))) return true;
  return !value.includes(" ") && [...forms].some(form => !form.includes(" ") && words.has(form));
}

// The registered group a worker's own words name ("Hydraulic Press की कितनी…"), if exactly one; used to reject an all-assets count scope.
export function registryGroupNamed(records: readonly (string | RegistryRecord)[], text: string): RegistryGroup | undefined {
  const spoken = [fold(text), fold(normalize(text))].map(value => ` ${value} `);
  const named = registryGroups(records).filter(group => {
    const name = fold(group.name);
    return name.length > 2 && spoken.some(value => [name, `${name}s`, `${name}es`].some(form => value.includes(` ${form} `)));
  });
  return named.length === 1 ? named[0] : undefined;
}

export function partFamilyLabels(asked: string, labels: readonly string[]): string[] {
  const value = fold(asked);
  const family = (Object.keys(partFamilies) as (keyof typeof partFamilies)[])
    .find(key => (partFamilies[key] as readonly string[]).includes(value)) ?? value.replace(/s$/u, "");
  if (!family || family.includes(" ")) return [];
  return labels.filter(label => fold(label).split(/[\s-]+/u).includes(family));
}

export function partsNotMachinesSpeech(asked: string, count: string, language: Language): string {
  const subject = asked.trim().replace(/[?.!।,]+$/u, "");
  return {
    en: `${subject} items are stock parts, not registered machines. The parts records have ${count} matching items.`,
    hi: `${subject} स्टॉक के पार्ट हैं, दर्ज मशीनें नहीं। पार्ट रिकॉर्ड में ऐसे ${count} आइटम हैं।`,
    mr: `${subject} हे स्टॉकमधील पार्ट आहेत, नोंदणीकृत मशीन नाहीत. पार्टच्या नोंदीत असे ${count} आयटम आहेत.`,
    bn: `${subject} মজুতের যন্ত্রাংশ, নথিভুক্ত মেশিন নয়। যন্ত্রাংশের রেকর্ডে এমন ${count}টি আইটেম আছে।`,
    ta: `${subject} இருப்பில் உள்ள பாகங்கள், பதிவான இயந்திரங்கள் அல்ல. பாகப் பதிவுகளில் இத்தகைய ${count} உருப்படிகள் உள்ளன.`,
    te: `${subject} నిల్వలోని భాగాలు, నమోదైన యంత్రాలు కావు. భాగాల రికార్డుల్లో ఇలాంటివి ${count} ఉన్నాయి.`,
  }[language];
}

export function registryGroupSpeech(records: readonly (string | RegistryRecord)[], language: Language, exclude: readonly string[] = [],
  _numberSpeech: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const groups = registryGroups(records).filter(group => !exclude.some(value => registryGroupMatches(group, value)));
  const names = groups.map(group => group.name).join(", ");
  return {
    en: names ? `Registered types: ${names}.` : `No ${exclude.length ? "other " : ""}known equipment groups were found in the records.`,
    hi: names ? `दर्ज मशीनों के ग्रुप: ${names}।` : `दर्ज नामों से कोई ${exclude.length ? "दूसरा " : ""}जाना हुआ ग्रुप नहीं मिला।`,
    mr: names ? `नोंदवलेले गट: ${names}.` : `नोंदीत ${exclude.length ? "इतर " : ""}ओळखीचे गट सापडले नाहीत.`,
    bn: names ? `নথিভুক্ত গোষ্ঠী: ${names}।` : `নথিতে ${exclude.length ? "অন্য " : ""}পরিচিত গোষ্ঠী মেলেনি।`,
    ta: names ? `பதிவான குழுக்கள்: ${names}.` : `பதிவில் ${exclude.length ? "வேறு " : ""}அறிந்த குழுக்கள் இல்லை.`,
    te: names ? `నమోదైన సమూహాలు: ${names}.` : `రికార్డులో ${exclude.length ? "ఇతర " : ""}తెలిసిన సమూహాలు లేవు.`,
  }[language];
}

// Answers "is <type> registered?" from the records: lists matching assets, or says honestly that none are recorded.
export function registryTypeSpeech(records: readonly (string | RegistryRecord)[], asked: string, language: Language,
  numberSpeech: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const groups = registryGroups(records);
  const labels = groups.filter(group => registryGroupMatches(group, asked)).flatMap(group => group.labels);
  const subject = asked.trim().replace(/[?.!।,]+$/u, "");
  if (labels.length) {
    const names = labels.slice(0, 10).map(label => spokenEquipment(label, "en", false, numberSpeech)).join(", ")
      + (labels.length > 10 ? ", …" : "");
    return {
      en: `Yes. ${subject} equipment in the accessible records: ${names}.`,
      hi: `हाँ, उपलब्ध रिकॉर्ड में ${subject} वाली मशीनें: ${names}।`,
      mr: `हो, उपलब्ध नोंदीत ${subject} प्रकारच्या मशीन: ${names}.`,
      bn: `হ্যাঁ, অনুমতিপ্রাপ্ত রেকর্ডে ${subject} যন্ত্র: ${names}।`,
      ta: `ஆம், அணுகக்கூடிய பதிவுகளில் ${subject} சாதனங்கள்: ${names}.`,
      te: `అవును, అందుబాటులోని రికార్డుల్లో ${subject} యంత్రాలు: ${names}.`,
    }[language];
  }
  const names = groups.map(group => group.name).join(", ");
  return {
    en: `No ${subject}-type equipment is in the accessible records.${names ? ` Registered types: ${names}.` : ""}`,
    hi: `उपलब्ध रिकॉर्ड में ${subject} प्रकार की कोई मशीन दर्ज नहीं है।${names ? ` दर्ज मशीनों के ग्रुप: ${names}।` : ""}`,
    mr: `उपलब्ध नोंदीत ${subject} प्रकारची कोणतीही मशीन नोंदलेली नाही.${names ? ` नोंदवलेले गट: ${names}.` : ""}`,
    bn: `অনুমতিপ্রাপ্ত রেকর্ডে ${subject} ধরনের কোনো যন্ত্র নেই।${names ? ` নথিভুক্ত গোষ্ঠী: ${names}।` : ""}`,
    ta: `அணுகக்கூடிய பதிவுகளில் ${subject} வகை சாதனம் இல்லை.${names ? ` பதிவான குழுக்கள்: ${names}.` : ""}`,
    te: `అందుబాటులోని రికార్డుల్లో ${subject} రకం యంత్రం లేదు.${names ? ` నమోదైన సమూహాలు: ${names}.` : ""}`,
  }[language];
}

// Counts or lists a spoken group against record-derived groups; falls back to the honest "no such type" reply.
export function registryGroupCountSpeech(records: readonly (string | RegistryRecord)[], asked: string, language: Language,
  count: string, numberSpeech: Readonly<NumberSpeech> = DEFAULT_NUMBER_SPEECH): string {
  const matched = registryGroups(records).filter(group => registryGroupMatches(group, asked));
  const labels = matched.flatMap(group => group.labels);
  if (!labels.length) return registryTypeSpeech(records, asked, language, numberSpeech);
  const subject = matched.length === 1 ? matched[0].name : asked.trim().replace(/[?.!।,]+$/u, "");
  const names = labels.map(label => spokenEquipment(label, "en", false, numberSpeech)).join(", ");
  return {
    en: `${count} ${subject} registered: ${names}.`,
    hi: `${count} ${subject} दर्ज हैं: ${names}।`,
    mr: `${count} ${subject} नोंदलेले आहेत: ${names}.`,
    bn: `${count}টি ${subject} নথিভুক্ত: ${names}।`,
    ta: `${count} ${subject} பதிவாகியுள்ளன: ${names}.`,
    te: `${count} ${subject} నమోదయ్యాయి: ${names}.`,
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
      en: "I cannot verify that equipment category from these registered names. Give a registered equipment type, an exact registered name or asset ID. I have not substituted other machines.",
      hi: "इन नामों से इस तरह की मशीन का रिकॉर्ड पक्का नहीं हो रहा। दर्ज मशीन ग्रुप, पूरा दर्ज नाम या एसेट आईडी बताइए। मैंने दूसरी मशीनें नहीं चुनी हैं।",
      mr: "या नोंदणीकृत नावांवरून ती मशीन श्रेणी पडताळता येत नाही. नोंदवलेला गट, पूर्ण नाव किंवा आयडी सांगा. दुसरी मशीन निवडलेली नाही.",
      bn: "এই নথিভুক্ত নাম থেকে ওই যন্ত্রশ্রেণি যাচাই করতে পারছি না। নথিভুক্ত গোষ্ঠী, পুরো নাম বা আইডি বলুন। অন্য যন্ত্র বেছে নিইনি।",
      ta: "இந்தப் பதிவு பெயர்களிலிருந்து அந்தச் சாதன வகையை உறுதிப்படுத்த முடியவில்லை. பதிவான குழு, முழுப் பெயர் அல்லது அடையாளத்தைக் கூறுங்கள். வேறு சாதனத்தைத் தேர்ந்தெடுக்கவில்லை.",
      te: "ఈ నమోదిత పేర్ల నుండి ఆ యంత్ర వర్గాన్ని నిర్ధారించలేను. నమోదైన సమూహం, పూర్తి పేరు లేదా ఐడీ చెప్పండి. వేరే యంత్రాన్ని ఎంచుకోలేదు.",
    },
  }[kind][language];
}

export function categoryRegistrySpeech(language: Language, count: string, names: string, category?: AssetCategory): string {
  return {
    en: `${count} listed ${category ? categories[category][count === "one" ? 0 : 1] : "machines"}. ${names}`,
    hi: `उस ग्रुप के ${count} दर्ज नाम मिले। ${names}`,
    mr: `त्या गटात ${count} नोंदवलेली नावे आहेत. ${names}`,
    bn: `ওই গোষ্ঠীতে ${count} নথিভুক্ত নাম আছে। ${names}`,
    ta: `அந்தக் குழுவில் ${count} பதிவுப் பெயர்கள் உள்ளன. ${names}`,
    te: `ఆ సమూహంలో ${count} నమోదైన పేర్లు ఉన్నాయి. ${names}`,
  }[language].trim();
}
