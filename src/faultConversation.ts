export type FaultPhase = "sound" | "onset" | "machine" | "pattern" | "history" | "report" | "changed";
export interface FaultDiscussion {
  symptom: string;
  noise: boolean;
  details: string[];
  machine?: string;
  phase: FaultPhase;
  scope: string;
}

export function reportBody(text: string): string | undefined {
  const match = text.trim().match(/^(?:(?:(?:I (?:want|need|would like) to|(?:could|can|would) you(?: please)?|please)\s+)?report\b|(?:please\s+)?(?:create|raise|log|record)\s+(?:a\s+)?(?:maintenance\s+)?(?:request|report|ticket|breakdown)\b|(?:इसकी\s+)?(?:रिपोर्ट|रिक्वेस्ट|अनुरोध|टिकट|ब्रेकडाउन)\s+(?:दर्ज\s+कर(?:ो|ें| दो)|बनाओ|बना दो|करो|कर दो)|(?:report karo|request banao))[\s:,-]*(.*)$/iu);
  if (match) return match[1].trim();
  if (/(?:रिपोर्ट|रिक्वेस्ट|अनुरोध|ब्रेकडाउन).{0,30}(?:दर्ज करना है|दर्ज करनी है|बनानी है|नोंदवा|नोंदवायच[ाी] आहे)|(?:রিপোর্ট|অভিযোগ).{0,20}(?:করুন|করতে চাই)|(?:புகார்|கோரிக்கை).{0,30}(?:பதிவு செய்|பதிவு செய்ய)|(?:ఫిర్యాదు|అభ్యర్థన).{0,30}(?:నమోదు చేయి|నమోదు చేయండి)/u.test(text)) return text.trim();
  return undefined;
}

export function symptomObservation(text: string): boolean {
  return /\b(?:machine|pump|motor|compressor|equipment)\b|मशीन|पंप|मोटर|कंप्रेसर/iu.test(text)
    && /\b(?:noise|sound|rattl|leak|vibrat|overheat|not working)\w*|आवाज़|आवाज|शोर|कंपन|रिसाव|लीक|गरम|गर्म|खराब/iu.test(text);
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
