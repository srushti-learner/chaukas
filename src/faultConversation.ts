import { assetNameCategory, type AssetCategory } from "./assetQuery.js";
import { normalize } from "./normalize.js";
import { quoteForm } from "./voiceIntent.js";
import type { InvestigationGuidance } from "./investigation.js";

const NEGATION = /^(?:नहीं|नही|नहिं|ना|nahi|nahin|nahii|nai|no|nope|not)$/iu;
// Forms of address ("सर 12 है क्या?") frame the answer; they are never part of a registered machine name.
const SPAN_FILLER = /^(?:हाँ|हां|जी|यस|haan|han|yes|yeah|ok|okay|ओके|अरे|arre|बल्कि|balki|actually|मतलब|matlab|यानी|yaani|सर|sir|madam|मैडम|साहब|sahab|saab|भाई|bhai|भैया|bhaiya)$/iu;
const SPAN_TERMS: Record<string, string> = { "पार्ट": "part", "पार्ट्स": "part", parts: "part", "equipment": "machine" };
const GENERIC_TERMS = new Set(["machine", "motor", "pump", "part"]);
const bare = (word: string) => word.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "");
const canonicalSpan = (value: string) => normalize(quoteForm(value)).split(" ").filter(Boolean)
  .map(word => SPAN_TERMS[word] ?? assetNameCategory(word) ?? word).join(" ");

/** Strip yes/no words, fillers and punctuation from the edges of a quoted equipment span. */
export function equipmentSpan(value: string): { span: string; leadingNegation: boolean; trailingNegation: boolean } {
  const words = value.trim().split(/\s+/u).filter(word => bare(word));
  let leadingNegation = false, trailingNegation = false;
  while (words.length && (NEGATION.test(bare(words[0])) || SPAN_FILLER.test(bare(words[0])))) {
    leadingNegation ||= NEGATION.test(bare(words[0])); words.shift();
  }
  while (words.length && (NEGATION.test(bare(words.at(-1)!)) || SPAN_FILLER.test(bare(words.at(-1)!)))) {
    trailingNegation ||= NEGATION.test(bare(words.at(-1)!)); words.pop();
  }
  const span = words.join(" ").replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "");
  return { span, leadingNegation, trailingNegation };
}

/** The worker's own words matching a quoted equipment span across harmless script/number variance, or undefined. */
export function turnSpan(text: string, quote: string): string | undefined {
  const target = canonicalSpan(quote);
  if (!target) return;
  const words = text.trim().split(/\s+/u);
  for (let start = 0; start < words.length; start++)
    for (let end = start + 1; end <= words.length; end++) {
      const span = words.slice(start, end).join(" ").replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "");
      if (span && canonicalSpan(span) === target) return span;
    }
}

// Words that only link a machine to its fault ("प्रेस में …", "press se …", "इस मशीन में …").
const FAULT_LINK = /^(?:(?:इस|उस|is|iss|us|this|that)\s+(?:मशीन|machine)\s+)?(?:में|मे|mein|mai|me|की|ki|का|ka|के|ke|से|se|पे|pe|पर|par|ko|को|in|on|of|has|is)(?=\s|$)[\s\p{P}]*/iu;

/**
 * The fault in the worker's own words, without the machine phrase they named it with: the text after that phrase
 * ("हाइड्रोलिक प्रेस 14 में खटखट …" → "खटखट …"), or before it when nothing follows. Undefined when no description
 * of two or more words remains, so a bare machine answer never becomes a fault.
 */
export function workerFaultWords(text: string, machinePhrase?: string): string | undefined {
  const tidy = (value: string) => {
    let rest = value.replace(/\s+/gu, " ").replace(/^[\p{P}\p{S}\s]+/u, "");
    for (let previous = ""; previous !== rest;) { previous = rest; rest = rest.replace(FAULT_LINK, ""); }
    return rest.replace(/[\p{P}\p{S}\s]+$/u, "").trim();
  };
  const described = (value: string) => value.split(" ").filter(word => /\p{L}{2}/u.test(word)).length >= 2
    && !genericEquipment(value) ? value : undefined;
  const span = machinePhrase ? turnSpan(text, machinePhrase) ?? machinePhrase : "";
  const at = span ? text.toLowerCase().indexOf(span.toLowerCase()) : -1;
  if (at < 0) return described(tidy(text));
  return described(tidy(text.slice(at + span.length))) ?? described(tidy(text.slice(0, at)));
}

/** Append a streamed ASR fragment; separate only a sentence end or a Latin/Devanagari switch so words never glue. */
export function joinTranscript(previous: string, fragment: string): string {
  if (!previous || !fragment || /\s$/u.test(previous) || /^\s/u.test(fragment)) return previous + fragment;
  const end = [...previous].at(-1)!, start = [...fragment][0];
  const latin = (c: string) => /\p{Script=Latin}/u.test(c), devanagari = (c: string) => /\p{Script=Devanagari}/u.test(c);
  const separate = /[.?!।॥]/u.test(end) && /\p{L}/u.test(start)
    || latin(end) && devanagari(start) && /\p{L}/u.test(start) || devanagari(end) && latin(start);
  return separate ? `${previous} ${fragment}` : previous + fragment;
}

/** A bare category/component word ("motor", "मोटर पार्ट", "machine"), not a registered-name candidate. */
export function genericEquipment(span: string): boolean {
  const words = canonicalSpan(span).split(" ").filter(Boolean);
  return words.length > 0 && words.every(word => GENERIC_TERMS.has(word));
}

export type FaultPhase = "sound" | "onset" | "machine" | "pattern" | "history" | "report" | "changed";
/** Most machine choices one fault discussion keeps (a whole registered group may be offered); persisted state is bounded by it. */
export const MAX_MACHINE_CHOICES = 12;

export interface FaultDiscussion {
  symptom: string;
  noise: boolean;
  details: string[];
  machine?: string;
  unresolvedMachine?: string;
  machineChoices?: string[];
  machineCandidate?: string;
  /** Offered candidates the worker said no to; never offered again in this discussion. */
  rejectedMachines?: string[];
  missingMachineCategory?: AssetCategory;
  /** Registered group the spoken name matched; machineChoices then lists all of its members. */
  machineGroup?: string;
  machineHelp?: "list" | "supervisor" | "paused";
  machinePromptFingerprint?: string;
  requestOffered?: boolean;
  historyDeclined?: boolean;
  phase: FaultPhase;
  scope: string;
  description?: string;
  onset?: string;
  /** Onset questions asked without an answer; after two the discussion moves on instead of looping. */
  onsetAsks?: number;
  onsetSkipped?: boolean;
  pattern?: string;
  /** Pattern questions asked without an answer; capped like the onset question. */
  patternAsks?: number;
  lastInput?: string;
  evidence?: "missing" | "answered" | "unavailable";
  urgent?: boolean;
  /** Exact approved-document quotations the worker was given, kept for the request's investigation report. */
  guidance?: InvestigationGuidance[];
  observedAt?: number;
  onsetObservedAt?: number;
}

const ADVICE_REQUEST = /\bwhat\s+(?:should|do|can)\s+i\s+do\b|\bwhat\s+now\b|\btell\s+me\b|\bkya\s+kar(?:u|un|oon|en)\b|\bbata(?:o|iye|ie|ye)\b|क्या\s+कर(?:ूँ|ूं|ू|ें|े)|बत(?:ा|ला)(?:इ|ई|य|ए|ओ)(?:ए|ये|े|ें|ँ|ं)?(?![\p{L}\p{M}])|काय\s+कर(?:ू|ावे)|सांगा/iu;
const ADVICE_FILLER = /\b(?:what|should|do|can|i|now|tell|me|please|kya|karu|karun|karoon|karen|main|mai|mujhe|batao|bataiye|bataie|bataye)\b|क्या|करूँ|करूं|करू|करें|करे|कर|बत(?:ा|ला)(?:इ|ई|य|ए|ओ)(?:ए|ये|े|ें|ँ|ं)?(?![\p{L}\p{M}])|मैं|मुझे|अब|कृपया|ज़रा|जरा|आप|काय|करू|करावे|सांगा|मी|[\s.!?।,;:]+/giu;

/** "What should I do?" / "बताइए मैं क्या करूँ?" asks for first steps, not another interview question. */
export function asksWhatToDo(text: string): boolean { return ADVICE_REQUEST.test(text); }

/** The worker's words with only the advice request removed: empty when nothing new was observed. */
export function withoutAdviceRequest(text: string): string { return text.replace(ADVICE_FILLER, " ").trim(); }

/** Smoke/fire reports need human escalation, not a routine onset/frequency interview. */
export function urgentFault(text: string): boolean {
  const hazards = /\b(?:smoke(?!\s+(?:detector|alarm))|smoking|fire(?!\s+(?:pump|alarm|extinguisher|drill))|flames?|sparks?)\b|धुआं|धुआँ|धुए|आग(?![\p{L}\p{M}])|चिंगारी|धूर/giu;
  for (const match of text.matchAll(hazards)) {
    const before = text.slice(0, match.index), after = text.slice(match.index! + match[0].length);
    const negatedBefore = /\b(?:no|without)\s+(?:any\s+)?(?:(?:signs?|traces?)\s+of\s+)?(?:(?:smoke|fire|flames?|sparks?)\s*(?:,|or|and)\s*)*$|\bnot\s+(?:(?:on|emitting|producing|seeing|detecting)\s+)?$|(?:नहीं|नही|नाही)\s+(?:(?:कोई|भी|है)\s+)*$/iu.test(before);
    const negatedAfter = /^\s*(?:(?:is|was|were|has|had|does|did|अब|अभी|भी|बिल्कुल|तो|ही|दिखाई|दिख|निकल|निकलता|निकलती|निकला|आता|आती|आ|नज़र)\s+){0,4}(?:\b(?:not|never)\b|नहीं|नही|नाही)/iu.test(after);
    const simulated = /(?:\b(?:synthetic|simulated|fake|demo|test)(?:\s+(?:of|with|for))?\s+|(?:सिंथेटिक|कृत्रिम|डेमो|टेस्ट|परीक्षण)(?:\s+(?:में|का|की|के लिए))?\s*)$/iu.test(before);
    if (!negatedBefore && !negatedAfter && !simulated) return true;
  }
  return false;
}

export function faultMachineName(text: string): string | undefined {
  const subject = text.trim().replace(/^(?:अभी|आता)\s+/u, "").split(/[.!?।]\s+/u)[0];
  const prefix = subject.match(/\bfrom\s+(.+?)[.!?।]*$/iu)?.[1]
    ?? subject.match(/^(.+?)\s+(?:में|से|का|की|is|has|started|makes?|was)\s+/iu)?.[1];
  if (!prefix && symptomObservation(text)) return;
  const name = equipmentSpan((prefix ?? subject).trim().replace(/^(?:(?:the|my|our|machine|मशीन)\s+)+/iu, "")).span;
  if (name.length > 160 || !/\b(?:pump|motor|compressor|conveyor|fan|press|furnace|boiler|lathe)\b|पंप|पम्प|मोटर|कंप्रेसर|कन्वेयर|प्रेस|भट्टी/iu.test(name)) return;
  if (/^(?:pump|motor|compressor|conveyor|fan|press|furnace|boiler|lathe|machine|पंप|पम्प|मोटर|मशीन)$/iu.test(name)) return;
  return name;
}

const DESCRIPTIVE_SOUND = /\b(?:rattl|grind|squeal|hiss|bang|knock|buzz|hum|click|scrap|metallic|loud|soft|groan|growl|clank|thump|whin|leak|vibrat|overheat|smoke|fire|flame|spark)\w*|धुआं|धुआँ|धुए|आग(?![\p{L}\p{M}])|चिंगारी|धूर|घरघर|खड़खड़|खडखड|कर्कश|घासल्यासारख|धडधड|गळती|थरथर|चीख|सीटी|घिस|धक|खट|भनभन|तेज़|तेज|धीमी|कंपन|रिसाव|लीक|गरम|गर्म/iu;

const ONSET = /\b(?:ago|since|yesterday|today|morning|afternoon|evening|started|first noticed|just now|earlier|recently|last night)\b|\b(?:\d+|one|two|five|ten)\s+(?:seconds?|minutes?|hours?|days?)\b|पहले|सुबह|शाम|दोपहर|कल|आज|अभी|थोड़ी देर|से शुरू|[0-9०-९]+\s*(?:मिनट|घंटे?|दिन)|(?:आधे|आधा|डेढ़|ढाई|एक|दो|तीन|चार|पाँच|पांच|दस|पंद्रह|बीस|कुछ|कई)\s*(?:सेकंड|मिनट|घंटे|घंटा|घंटों|दिन|दिनों|हफ़्ते|हफ्ते)|(?:मिनट|घंटे|घंटा|घंटों|दिन|दिनों|हफ़्ते|हफ्ते)\s+से(?![\p{L}\p{M}])|(?:[0-9०-९]+|एक|एका|दोन|तीन|चार|पाच|सहा|सात|आठ|नऊ|दहा|पंधरा|वीस|काही|अर्ध्या)\s*(?:सेकंद|मिनिट|तास|दिवस)(?:ां|ा|े)?\s*(?:आधी|पूर्वी|पासून)|आत्ताच|सकाळपासून|काल\s*(?:सकाळी|संध्याकाळी|रात्री)/iu;

const PATTERN = /\b(?:continuous|continuously|intermittent|intermittently|constant|constantly|always|sometimes|occasionally|on and off|comes and goes|every few)\b|लगातार|रुक[- ]?रुक|बीच[- ]?बीच|कभी[- ]?कभी|बार[- ]?बार|थोड़ी[- ]थोड़ी देर|सतत|मधून[- ]?मधून|अधून[- ]?मधून/iu;
const UNKNOWN = /\b(?:not sure|don['’]?t know|cannot describe|can['’]?t describe|no idea|don['’]?t remember)\b|पता नहीं|नहीं पता|मालूम नहीं|नहीं मालूम|याद नहीं|बता नहीं|माहित नाही|आठवत नाही|सांगता येत नाही/iu;

export function observeFault(state: FaultDiscussion, text: string, initial = false,
  observations?: { description?: string; onset?: string; pattern?: string }): { accepted: boolean; timingOnly: boolean } {
  if (observations !== undefined) {
    // The model's grounded quotes win. When it leaves the description empty but the worker plainly
    // described the symptom ("तेज खटखट"), keep the worker's words so we never ask for them again.
    // "आज सुबह" answering "when did it start?" is the onset even when the model files it as a description;
    // treating it as a description would leave the onset empty and ask the same question again.
    const timingAnswer = !observations.onset && ONSET.test(text) && !DESCRIPTIVE_SOUND.test(text)
      && state.phase === "onset";
    const description = timingAnswer ? undefined
      : observations.description ?? (DESCRIPTIVE_SOUND.test(text) ? text.trim() : undefined);
    if (description) state.description = description;
    const onset = observations.onset ?? (timingAnswer ? text.trim() : undefined);
    if (onset) { state.onset = onset; state.onsetObservedAt = Date.now(); }
    // "रुक-रुककर" answering "continuous or on and off?" is the pattern even when the model leaves it unfiled;
    // otherwise the same question is asked again. "पता नहीं" to the asked question also closes it.
    const ownPattern = !observations.pattern && (PATTERN.test(text) || state.phase === "pattern" && UNKNOWN.test(text))
      ? text.trim() : undefined;
    const pattern = observations.pattern ?? ownPattern;
    if (pattern) state.pattern = pattern;
    const unknownOnset = !onset && !state.onset && state.phase === "onset" && UNKNOWN.test(text) ? text.trim() : undefined;
    if (unknownOnset) state.onset = unknownOnset;
    state.details = [...new Set([state.description, state.onset, state.pattern].filter((value): value is string => !!value))];
    return { accepted: !!description || !!onset || !!pattern || !!unknownOnset || Object.keys(observations).length > 0,
      timingOnly: !!onset && !description && !pattern };
  }
  const onset = ONSET.test(text);
  const pattern = PATTERN.test(text);
  const descriptive = DESCRIPTIVE_SOUND.test(text);
  const unknown = UNKNOWN.test(text);
  if (onset) { state.onset = text; state.onsetObservedAt = Date.now(); }
  if (pattern) state.pattern = text;
  const meaningful = (text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/gu)?.length ?? 0) >= 2
    && !/^(?:(?:a|the|some|strange|weird|odd)\s+)*(?:noise|sound)[.!?।]*$/iu.test(text.trim())
    && !/^(?:okay|ok|yes|no|sure|हाँ|हां|जी|ठीक)[.!?।]*$/iu.test(text.trim());
  // Timing or frequency alone is not a sound description; a short ASR fragment is not an observation.
  if (descriptive || (!initial && state.phase === "sound" && !onset && !pattern && (meaningful || unknown))) state.description = text;
  else if (unknown && state.phase === "onset") state.onset = text;
  else if (unknown && state.phase === "pattern") state.pattern = text;
  state.details = [...new Set([state.description, state.onset, state.pattern].filter((value): value is string => !!value))];
  return { accepted: onset || pattern || descriptive || unknown || (!initial && state.phase === "sound" && meaningful),
    timingOnly: onset && !descriptive && !pattern };
}

export function reportBody(text: string): string | undefined {
  if (/^\s*(?:(?:please|can you tell me)\s+)?(?:how|when|why|should|if|suppose)\b|^\s*(?:कैसे|कब|क्यों|अगर|यदि|मान\s*लो)|\bshould I\s+(?:create|raise|make|submit|report)\b/iu.test(text)) return;
  if (/\b(?:do not|don't|never)\s+(?:report|create|raise|log|record|make|submit)\b|(?:मत|नको|नका)\s+(?:(?:रिपोर्ट|रिकॉर्ड|रिक्वेस्ट|अनुरोध|टिकट)\s+)?(?:दर्ज|बना|कर|नोंद|जमा|क्रिएट)|(?:रिपोर्ट|रिकॉर्ड|रिक्वेस्ट|अनुरोध|टिकट)[^।.!?\n]{0,20}(?:दर्ज|बना|नोंद|जमा|क्रिएट)[^।.!?\n]{0,10}(?:मत|नहीं|नको|नका)/iu.test(text)) return;
  const match = text.trim().match(/^(?:(?:(?:I (?:want|need|would like) to|(?:could|can|would) you(?: please)?|please)\s+)?report\b|(?:please\s+)?(?:create|raise|log|record|submit)\s+(?:a\s+)?(?:maintenance\s+)?(?:request|report|ticket|breakdown)\b|(?:इसकी\s+)?(?:रिपोर्ट|रिक्वेस्ट|अनुरोध|टिकट|ब्रेकडाउन)\s+(?:दर्ज\s+कर(?:ो|ें| दो)|(?:जमा|क्रिएट)\s+(?:कर(?:िए|िए|ो|ें| दीजिए| दो)|कीजिए)|बनाओ|बनाइए|बनाएं|बनाएँ|बना दो|करो|कर दो)|(?:report karo|request banao))[\s:,-]*(.*)$/iu);
  if (match) return match[1].trim();
  if (/\b(?:please\s+)?(?:log|record|report|create|raise|submit)\s+(?:this|it|that|(?:a|the)\s+(?:maintenance\s+)?(?:request|report|ticket|breakdown|work order))\b|\b(?:complaint|ticket|request)\s+(?:likh do|bana do|banao)\b|\breport karo\b/iu.test(text))
    return text.trim();
  if (!/^\s*(?:अगर|यदि|जब|मान\s*लो)(?:\s|[,।:])|कैसे|कब|क्यों|क्या.*(?:चाहिए|सकते|सकती)|\b(?:how|when|why|should|if|suppose)\b/iu.test(text)
    && /(?:रिपोर्ट|रिक्वेस्ट|अनुरोध|टिकट|ब्रेकडाउन|रिकॉर्ड|वर्क\s*ऑर्डर)\s+(?:दर्ज\s+कर(?:ो|ें| दो| दीजिए)|(?:जमा|क्रिएट)\s+(?:कर(?:िए|िए|ो|ें| दीजिए| दो)|कीजिए)|बनाओ|बनाइए|बनाएं|बनाएँ|बना\s+(?:दो|दीजिए|दें)|करो|कर दो)/u.test(text)) return text.trim();
  if (/(?:रिपोर्ट|रिक्वेस्ट|अनुरोध|ब्रेकडाउन).{0,30}(?:दर्ज करना है|दर्ज करनी है|बनानी है|नोंदवा|नोंदवायच[ाी] आहे)|(?:রিপোর্ট|অভিযোগ).{0,20}(?:করুন|করতে চাই)|(?:புகார்|கோரிக்கை).{0,30}(?:பதிவு செய்|பதிவு செய்ய)|(?:ఫిర్యాదు|అభ్యర్థన).{0,30}(?:నమోదు చేయి|నమోదు చేయండి)/u.test(text)) return text.trim();
  return undefined;
}

export function symptomObservation(text: string): boolean {
  return /\b(?:machine|pump|motor|compressor|equipment|press|conveyor|lathe)\b|मशीन|पंप|मोटर|कंप्रेसर|प्रेस|कन्वेयर/iu.test(text)
    && /\b(?:noise|sound|rattl|leak|vibrat|overheat|smoke|fire|flame|spark|not working|awaaz|aawaz|khat|tapak)\w*|धुआं|धुआँ|धुए|आग(?![\p{L}\p{M}])|चिंगारी|धूर|आवाज़|आवाज|शोर|कंपन|रिसाव|लीक|गरम|गर्म|खराब/iu.test(text);
}

const qualifierPatterns = [
  /\bsynthetic\b|सिंथेटिक|कृत्रिम/iu,
  /\bdemo\b|डेमो/iu,
  /\bmicrophone\b|माइक्रोफोन/iu,
  /\btest\b|टेस्ट|परीक्षण/iu,
];
export function reportQualifiers(text: string): number[] {
  return qualifierPatterns.flatMap((pattern, index) => pattern.test(text) ? [index] : []);
}

/** Recover only an exact qualifier-led issue from this report's own words, never navigation or asset labels. */
export function qualifiedReportIssue(text: string, issue: string): string | undefined {
  const body = reportBody(text);
  if (!body || !/^(?:synthetic\b|सिंथेटिक|कृत्रिम)/iu.test(body)) return;
  const clean = (value: string) => value.trim().replace(/[.!?।]+$/u, "").toLowerCase();
  if (!clean(issue) || !clean(body).endsWith(clean(issue))) return;
  return body;
}
