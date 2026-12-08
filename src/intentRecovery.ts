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
    en: "This sounds like danger to people. Move away from the machine, stop it only if that is safe, and call your supervisor or emergency help now. I have not submitted any request and have cancelled what we were discussing.",
    hi: "यह लोगों के लिए खतरा लगता है। मशीन से दूर हटिए, सुरक्षित हो तभी उसे बंद कीजिए, और अभी अपने सुपरवाइज़र या आपातकालीन मदद को बुलाइए। मैंने कोई अनुरोध जमा नहीं किया है और जो बात चल रही थी उसे रद्द कर दिया है।",
  },
  inProgress: {
    en: "This sounds like danger to people. Move away from the machine, stop it only if that is safe, and call your supervisor or emergency help now. A submission was already in progress; check its status later.",
    hi: "यह लोगों के लिए खतरा लगता है। मशीन से दूर हटिए, सुरक्षित हो तभी उसे बंद कीजिए, और अभी अपने सुपरवाइज़र या आपातकालीन मदद को बुलाइए। एक अनुरोध पहले से भेजा जा रहा था; बाद में उसकी स्थिति देखिए।",
  },
};

/**
 * The fixed reply when a worker reports danger to people. It tells them to get safe and get human help; it never
 * gives repair steps, never claims anyone was alerted, and never starts a plant request.
 */
export function emergencyReply(language: Language, inProgress: boolean): { status: "safety"; say: string; localized: boolean } {
  const text = EMERGENCY[inProgress ? "inProgress" : "idle"];
  return language === "en" || language === "hi"
    ? { status: "safety", say: text[language], localized: true }
    : { status: "safety", say: text.en, localized: false };
}
