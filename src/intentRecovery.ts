/**
 * What Chaukas says when it could not understand a worker turn and nothing is waiting for an answer.
 *
 * A single generic "couldn't interpret that" reply, repeated, is a dead end: the worker keeps trying the same words.
 * Instead each consecutive failure climbs one step: ask again in fewer words, then offer concrete choices, then hand
 * off to a person or the keyboard. Every step states that nothing was submitted. A successfully handled turn resets
 * the ladder. These replies never select, propose or confirm anything.
 */
import type { Language } from "./language.js";
import { voiceIntentFailure } from "./voiceIntent.js";

export const RECOVERY_STEPS = ["rephrase", "choices", "handoff"] as const;
export type RecoveryStep = typeof RECOVERY_STEPS[number];

/** The step for the Nth consecutive failure (1-based); it stays on handoff once reached. */
export function recoveryStep(failures: number): RecoveryStep {
  return RECOVERY_STEPS[Math.min(Math.max(failures, 1), RECOVERY_STEPS.length) - 1];
}

const SPEECH: Record<RecoveryStep, { en: string; hi: string }> = {
  rephrase: {
    en: "Sorry, I didn't catch what you need. No request was submitted. Tell me the machine and what is wrong, or ask your question again in a few words.",
    hi: "माफ़ कीजिए, मैं समझ नहीं पाई कि आपको क्या चाहिए। कोई अनुरोध जमा नहीं हुआ। मशीन का नाम और दिक्कत बताइए, या अपना सवाल छोटे में दोबारा पूछिए।",
  },
  choices: {
    en: "I still didn't understand. No request was submitted. You can say: report a fault, ask about a machine, check spare parts, or cancel.",
    hi: "अब भी समझ नहीं आया। कोई अनुरोध जमा नहीं हुआ। आप कह सकते हैं: खराबी बतानी है, मशीन के बारे में पूछना है, स्पेयर पार्ट देखना है, या रद्द करो।",
  },
  handoff: {
    en: "I'm having trouble understanding right now. No request was submitted. Please check with your supervisor, or type your request on the screen.",
    hi: "अभी मुझे आपकी बात समझने में दिक्कत हो रही है। कोई अनुरोध जमा नहीं हुआ। कृपया सुपरवाइज़र से बात करें, या स्क्रीन पर लिखकर बताइए।",
  },
};

export interface RecoveryReply {
  step: RecoveryStep;
  say: string;
  /** True when say is already in the worker's language and must not be translated again. */
  localized: boolean;
}

/**
 * The reply for a failed interpretation. When a submission may already be in flight the honest answer is still to
 * check its status, so that case keeps the existing status wording rather than claiming nothing was submitted.
 */
export function recoveryReply(language: Language, failures: number, noSubmissionVerified: boolean): RecoveryReply {
  const step = recoveryStep(failures);
  if (!noSubmissionVerified) return { step, say: voiceIntentFailure(language, false), localized: true };
  if (language === "en" || language === "hi") return { step, say: SPEECH[step][language], localized: true };
  // Other languages: translate the English step rather than falling back to the dead-end generic sentence.
  return { step, say: SPEECH[step].en, localized: false };
}

const EMERGENCY = {
  idle: {
    en: "This sounds like danger to people. Stay away from the machine and call your supervisor or emergency services now. I have not submitted a request or alerted anyone.",
    hi: "मशीन से दूर रहिए और अभी अपने सुपरवाइज़र या प्लांट की आपातकालीन टीम को बुलाइए। मैंने कोई टिकट नहीं बनाया या किसी को अलर्ट नहीं भेजा है।",
  },
  inProgress: {
    en: "This sounds like danger to people. Stay away from the machine and call your supervisor or emergency services now. A submission was already in progress; check its status later.",
    hi: "यह लोगों के लिए खतरा लगता है। मशीन से दूर रहिए और अभी अपने सुपरवाइज़र या आपातकालीन सेवा को बुलाइए। एक अनुरोध पहले से भेजा जा रहा था; बाद में उसकी स्थिति देखिए।",
  },
};

/**
 * Safety wording adapts to delivered guidance and a subsequent request. It tells them to get human help; it never
 * gives repair steps or claims anyone was alerted. Administrative tickets use the normal request gates separately.
 */
export function emergencyReply(language: Language, inProgress: boolean,
  options: { followUp?: boolean; requestWanted?: boolean } = {}): { status: "safety"; say: string; localized: boolean } {
  if (!inProgress && options.followUp) {
    const reply = options.requestWanted ? {
      en: "I cannot authorise equipment work during reported danger. Stay away and call your site's emergency team directly. I have not alerted anyone.",
      hi: "इस खतरे में मशीन पर काम की अनुमति नहीं दे सकती। दूर रहिए और प्लांट की आपातकालीन टीम को सीधे बुलाइए। मैंने किसी को अलर्ट नहीं भेजा है।",
    } : {
      en: "Keep a safe distance. Contact your supervisor or site emergency team directly; this conversation does not alert them.",
      hi: "सुरक्षित दूरी बनाए रखिए। सुपरवाइज़र या प्लांट की आपातकालीन टीम से सीधे बात कीजिए; इस बातचीत से उन्हें अलर्ट नहीं जाता।",
    };
    return { status: "safety", say: language === "hi" ? reply.hi : reply.en,
      localized: language === "en" || language === "hi" };
  }
  const text = EMERGENCY[inProgress ? "inProgress" : "idle"];
  const request = options.requestWanted && !inProgress ? {
    en: "I cannot authorise equipment work during reported danger. ",
    hi: "इस खतरे में मशीन पर काम की अनुमति नहीं दे सकती। ",
  } : undefined;
  const native = language === "en" || language === "hi" ? language : "en";
  return { status: "safety", say: (request?.[native] ?? "") + text[native], localized: native === language };
}

export function emergencyTicketNotice(language: Language): string {
  return {
    en: "Stay away and call your site's emergency team now. A ticket is only a report; it does not alert responders.",
    hi: "दूर रहिए और अभी प्लांट की आपातकालीन टीम को बुलाइए। टिकट सिर्फ रिपोर्ट है, इससे उन्हें अलर्ट नहीं जाता।",
    mr: "दूर राहा आणि प्लांटच्या आपत्कालीन पथकाला लगेच बोलवा. तिकीट फक्त अहवाल आहे; त्यातून पथकाला सूचना जात नाही.",
    bn: "দূরে থাকুন এবং এখনই প্ল্যান্টের জরুরি দলকে ডাকুন। টিকিট শুধু রিপোর্ট; এতে তাদের সতর্কবার্তা যায় না।",
    ta: "விலகி இருங்கள்; ஆலையின் அவசரக் குழுவை உடனே அழையுங்கள். டிக்கெட் அறிக்கை மட்டுமே; அது அவர்களை எச்சரிக்காது.",
    te: "దూరంగా ఉండి ప్లాంట్ అత్యవసర బృందాన్ని వెంటనే పిలవండి. టికెట్ నివేదిక మాత్రమే; వారికి హెచ్చరిక పంపదు.",
  }[language];
}
