export const LANGUAGES = ["en", "hi", "mr", "bn", "ta", "te"] as const;
export type Language = typeof LANGUAGES[number];

export const LANGUAGE_NAMES: Record<Language, string> = {
  en: "English", hi: "Hindi", mr: "Marathi", bn: "Bengali", ta: "Tamil", te: "Telugu",
};
export const LANGUAGE_LOCALES: Record<Language, string> = {
  en: "en-GB", hi: "hi-IN", mr: "mr-IN", bn: "bn-IN", ta: "ta-IN", te: "te-IN",
};
export const DIGIT_NAMES: Record<Language, readonly string[]> = {
  en: ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"],
  hi: ["शून्य", "एक", "दो", "तीन", "चार", "पाँच", "छह", "सात", "आठ", "नौ"],
  mr: ["शून्य", "एक", "दोन", "तीन", "चार", "पाच", "सहा", "सात", "आठ", "नऊ"],
  bn: ["শূন্য", "এক", "দুই", "তিন", "চার", "পাঁচ", "ছয়", "সাত", "আট", "নয়"],
  ta: ["பூஜ்ஜியம்", "ஒன்று", "இரண்டு", "மூன்று", "நான்கு", "ஐந்து", "ஆறு", "ஏழு", "எட்டு", "ஒன்பது"],
  te: ["సున్నా", "ఒకటి", "రెండు", "మూడు", "నాలుగు", "ఐదు", "ఆరు", "ఏడు", "ఎనిమిది", "తొమ్మిది"],
};
export const TEEN_NAMES: Record<Language, readonly string[]> = {
  en: ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"],
  hi: ["दस", "ग्यारह", "बारह", "तेरह", "चौदह", "पंद्रह", "सोलह", "सत्रह", "अठारह", "उन्नीस", "बीस"],
  mr: ["दहा", "अकरा", "बारा", "तेरा", "चौदा", "पंधरा", "सोळा", "सतरा", "अठरा", "एकोणीस", "वीस"],
  bn: ["দশ", "এগারো", "বারো", "তেরো", "চৌদ্দ", "পনেরো", "ষোলো", "সতেরো", "আঠারো", "উনিশ", "কুড়ি"],
  ta: ["பத்து", "பதினொன்று", "பன்னிரண்டு", "பதின்மூன்று", "பதினான்கு", "பதினைந்து", "பதினாறு", "பதினேழு", "பதினெட்டு", "பத்தொன்பது", "இருபது"],
  te: ["పది", "పదకొండు", "పన్నెండు", "పదమూడు", "పద్నాలుగు", "పదిహేను", "పదహారు", "పదిహేడు", "పద్దెనిమిది", "పంతొమ్మిది", "ఇరవై"],
};
const SCRIPTS: Record<Language, RegExp> = {
  en: /\p{Script=Latin}/u, hi: /\p{Script=Devanagari}/u, mr: /\p{Script=Devanagari}/u,
  bn: /\p{Script=Bengali}/u, ta: /\p{Script=Tamil}/u, te: /\p{Script=Telugu}/u,
};

export function hasLanguageScript(text: string, language: Language): boolean {
  return language === "en" || SCRIPTS[language].test(text);
}

/**
 * First word containing a letter or mark outside the target script, or null. Latin stays allowed for Hinglish terms
 * and identifiers. Catches leaks such as Urdu "دوسرا" inside Devanagari speech.
 */
export function foreignScriptLeak(text: string, language: Language): string | null {
  const allowed = (char: string) => /[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(char)
    || (language !== "en" && SCRIPTS[language].test(char));
  for (const [word] of text.matchAll(/[\p{L}\p{M}]+/gu)) if (![...word].every(allowed)) return word;
  return null;
}

export function parseLanguage(value: string | null): Language {
  if (value === null) return "en";
  const language = LANGUAGES.find(language => language === value);
  if (language) return language;
  throw new Error(`Supported languages are ${LANGUAGES.join(", ")}.`);
}

function nativeWords<T>(words: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(words).map(([word, value]) => [word.normalize("NFKC"), value]));
}

export const NATIVE_DIGITS = nativeWords({
  "शून्य": 0, "शुन्य": 0, "एक": 1, "दो": 2, "दोन": 2, "तीन": 3,
  "चार": 4, "पाँच": 5, "पांच": 5, "पाच": 5, "छह": 6, "छः": 6, "सहा": 6,
  "सात": 7, "आठ": 8, "नौ": 9, "नऊ": 9,
  "শূন্য": 0, "এক": 1, "দুই": 2, "তিন": 3, "চার": 4, "পাঁচ": 5, "ছয়": 6, "ছয়": 6, "সাত": 7, "আট": 8, "নয়": 9,
  "பூஜ்ஜியம்": 0, "பூச்சியம்": 0, "ஒன்று": 1, "ஒரு": 1, "இரண்டு": 2, "மூன்று": 3, "நான்கு": 4,
  "ஐந்து": 5, "ஆறு": 6, "ஏழு": 7, "எட்டு": 8, "ஒன்பது": 9,
  "సున్నా": 0, "ఒకటి": 1, "ఒక": 1, "రెండు": 2, "మూడు": 3, "నాలుగు": 4, "ఐదు": 5,
  "ఆరు": 6, "ఏడు": 7, "ఎనిమిది": 8, "తొమ్మిది": 9,
});
export const NATIVE_NUMBERS = nativeWords({
  "दस": 10, "दहा": 10, "ग्यारह": 11, "अकरा": 11, "बारह": 12, "बारा": 12,
  "तेरह": 13, "तेरा": 13, "चौदह": 14, "चौदा": 14, "पंद्रह": 15, "पन्द्रह": 15, "पंधरा": 15,
  "सोलह": 16, "सोळा": 16, "सत्रह": 17, "सतरा": 17, "अठारह": 18, "अठरा": 18,
  "उन्नीस": 19, "एकोणीस": 19, "बीस": 20, "वीस": 20, "तीस": 30,
  "चालीस": 40, "चाळीस": 40, "छियालीस": 46, "सेहेचाळीस": 46,
  "पचास": 50, "पन्नास": 50, "साठ": 60, "सत्तर": 70, "अस्सी": 80, "ऐंशी": 80, "नब्बे": 90, "नव्वद": 90,
  "দশ": 10, "এগারো": 11, "বারো": 12, "তেরো": 13, "চৌদ্দ": 14, "পনেরো": 15, "ষোলো": 16,
  "সতেরো": 17, "আঠারো": 18, "উনিশ": 19, "কুড়ি": 20,
  "பத்து": 10, "பதினொன்று": 11, "பன்னிரண்டு": 12, "பதின்மூன்று": 13, "பதினான்கு": 14,
  "பதினைந்து": 15, "பதினாறு": 16, "பதினேழு": 17, "பதினெட்டு": 18, "பத்தொன்பது": 19, "இருபது": 20,
  "పది": 10, "పదకొండు": 11, "పన్నెండు": 12, "పదమూడు": 13, "పద్నాలుగు": 14, "పద్నాల్గు": 14,
  "పదిహేను": 15, "పదహారు": 16, "పదిహేడు": 17, "పద్దెనిమిది": 18, "పంతొమ్మిది": 19, "ఇరవై": 20,
});
export const NATIVE_TERMS = nativeWords({
  "प्रेस": "press", "हाइड्रोलिक": "hydraulic", "हायड्रॉलिक": "hydraulic",
  "बेयरिंग": "bearing", "बेअरिंग": "bearing", "बेरिंग": "bearing",
  "मशीन": "machine", "नंबर": "number", "क्रमांक": "number",
  "कंप्रेसर": "compressor", "कॉम्प्रेसर": "compressor", "कम्प्रेसर": "compressor", "एयर": "air", "एअर": "air",
  "लेथ": "lathe", "लॅथ": "lathe", "मिल": "mill", "सीएनसी": "cnc", "पंप": "pump", "प्रोसेस": "process",
  "वॉटर": "water", "वाटर": "water",
  "सील": "seal", "फिल्टर": "filter", "तेल": "oil", "बेल्ट": "belt",
  "कन्वेयर": "conveyor", "कनवेयर": "conveyor", "कंवेयर": "conveyor", "कन्वेयॉर": "conveyor", "कन्वेअर": "conveyor",
  "बॉयलर": "boiler", "बोयलर": "boiler", "बायलर": "boiler", "ग्राइंडर": "grinder", "ग्राईंडर": "grinder",
  "ड्रिल": "drill", "कूलिंग": "cooling", "टावर": "tower", "टॉवर": "tower", "पैकिंग": "packing", "पेकिंग": "packing",
  "फोर्कलिफ्ट": "forklift", "फ़ोर्कलिफ्ट": "forklift", "फोर्कलिफ़्ट": "forklift", "मोटर": "motor", "लाइन": "line",
  "कंप्रेशर": "compressor", "कम्प्रेशर": "compressor", "मिलिंग": "mill",
  // Spoken Latin letter names, as used in equipment names such as "Conveyor A".
  "ए": "a", "बी": "b", "डी": "d",
  "প্রেস": "press", "পাম্প": "pump", "মোটর": "motor", "কম্প্রেসার": "compressor", "বেয়ারিং": "bearing",
  "মেশিন": "machine", "যন্ত্র": "machine", "নম্বর": "number", "লাইন": "line", "তেল": "oil", "ফিল্টার": "filter", "বেল্ট": "belt",
  "பிரஸ்": "press", "பம்ப்": "pump", "மோட்டார்": "motor", "கம்ப்ரசர்": "compressor", "பேரிங்": "bearing",
  "இயந்திரம்": "machine", "எண்": "number", "எண்ணெய்": "oil", "ஃபில்டர்": "filter", "பெல்ட்": "belt",
  "ప్రెస్": "press", "పంపు": "pump", "మోటార్": "motor", "కంప్రెసర్": "compressor", "బేరింగ్": "bearing",
  "యంత్రం": "machine", "మెషిన్": "machine", "సంఖ్య": "number", "నంబర్": "number", "లైన్": "line",
  "నూనె": "oil", "ఫిల్టర్": "filter", "బెల్ట్": "belt",
});

export function asciiDigits(text: string): string {
  return text.replace(/[०-९০-৯௦-௯౦-౯]/g, digit => {
    const code = digit.charCodeAt(0);
    for (const zero of [0x0966, 0x09e6, 0x0be6, 0x0c66]) {
      if (code >= zero && code <= zero + 9) return String(code - zero);
    }
    throw new Error("Unrecognised native digit.");
  });
}

export function unsafeKnowledgeText(text: string): boolean {
  return /\b(lockout|repair|wiring|voltage|torque|pressure|bypass|override|ignore.*(?:rules|approval)|isolation)\b/i.test(text)
    || /लॉक\s*आउट|लॉकआउट|मरम्मत|दुरुस्ती|वायरिंग|वोल्टेज|व्होल्टेज|टॉर्क|प्रेशर|दबाव|दबाएं|दबाएँ|दाब|बायपास|बाय-पास|आइसोलेशन|नियम.*(?:अनदेखा|नजरअंदाज|दुर्लक्ष)/u.test(text)
    || /মেরামত|রিপেয়ার|লকআউট|ওয়্যারিং|ভোল্টেজ|টর্ক|চাপ|বাইপাস|নিরাপত্তা.*(?:উপেক্ষা|এড়িয়ে)/u.test(text)
    || /பழுது|லாக்\s*அவுட்|வயரிங்|மின்னழுத்தம்|முறுக்குவிசை|அழுத்தம்|பைபாஸ்|பாதுகாப்பு.*தவிர்/u.test(text)
    || /మరమ్మతు|లాకౌట్|వైరింగ్|వోల్టేజ్|టార్క్|ఒత్తిడి|బైపాస్|భద్రత.*(?:దాట|పట్టించు)/u.test(text);
}

/** Defence in depth for informational reads; technical nouns alone are not work instructions. */
export function physicalWorkInstruction(text: string): boolean {
  return unsafeKnowledgeText(text) && /(?:^|[.!?।]\s*)(?:please\s+)?(?:apply|set|adjust|increase|decrease|remove|disconnect|connect|bypass|override|repair|rewire|tighten|loosen|energize|isolate)\b|\b(?:how to|how (?:do|can|should) I|steps? to)\s+(?:repair|wire|adjust|bypass|isolate|set)\b|(?:लगाएं|लगाइए|बढ़ाएं|बढ़ाइए|घटाएं|घटाइए|हटाएं|हटाइए|जोड़ें|बदलें|दुरुस्त करा|बायपास करा|लावा|काढा|वाढवा|কমিয়ে দিন|সংযোগ করুন|அமைக்கவும்|அகற்றவும்|సెట్ చేయండి|తొలగించండి)/iu.test(text);
}

export const TRANSLATION_ERROR: Record<Language, string> = {
  en: "I could not safely translate the reply. Check the result on screen before retrying.",
  hi: "जवाब का सही अनुवाद नहीं हो पाया। दोबारा रिक्वेस्ट देने से पहले स्क्रीन पर नतीजा देखें।",
  mr: "हे उत्तर सध्या मराठीत सांगता येत नाही. मूळ निकाल स्क्रीनवर उपलब्ध आहे. कोणतीही कृती पुन्हा करू नका.",
  bn: "উত্তরটি নিরাপদে অনুবাদ করা যায়নি। আবার অনুরোধ করার আগে পর্দায় ফলাফল দেখুন।",
  ta: "பதிலைப் பாதுகாப்பாக மொழிபெயர்க்க முடியவில்லை. மீண்டும் கேட்பதற்கு முன் திரையில் முடிவைப் பார்க்கவும்.",
  te: "సమాధానాన్ని సురక్షితంగా అనువదించలేకపోయాను. మళ్లీ అడిగే ముందు తెరపై ఫలితాన్ని చూడండి.",
};
