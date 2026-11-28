export type Language = "en" | "hi" | "mr";

export const LANGUAGE_NAMES: Record<Language, string> = { en: "English", hi: "Hindi", mr: "Marathi" };

export function parseLanguage(value: string | null): Language {
  if (value === null || value === "en") return "en";
  if (value === "hi" || value === "mr") return value;
  throw new Error("Supported languages are en, hi and mr.");
}

export const NATIVE_DIGITS: Record<string, number> = {
  "शून्य": 0, "शुन्य": 0, "एक": 1, "दो": 2, "दोन": 2, "तीन": 3,
  "चार": 4, "पाँच": 5, "पांच": 5, "पाच": 5, "छह": 6, "छः": 6, "सहा": 6,
  "सात": 7, "आठ": 8, "नौ": 9, "नऊ": 9,
};
export const NATIVE_NUMBERS: Record<string, number> = {
  "दस": 10, "दहा": 10, "ग्यारह": 11, "अकरा": 11, "बारह": 12, "बारा": 12,
  "तेरह": 13, "तेरा": 13, "चौदह": 14, "चौदा": 14, "पंद्रह": 15, "पन्द्रह": 15, "पंधरा": 15,
  "सोलह": 16, "सोळा": 16, "सत्रह": 17, "सतरा": 17, "अठारह": 18, "अठरा": 18,
  "उन्नीस": 19, "एकोणीस": 19, "बीस": 20, "वीस": 20, "तीस": 30,
  "चालीस": 40, "चाळीस": 40, "छियालीस": 46, "सेहेचाळीस": 46,
  "पचास": 50, "पन्नास": 50, "साठ": 60, "सत्तर": 70, "अस्सी": 80, "ऐंशी": 80, "नब्बे": 90, "नव्वद": 90,
};
export const NATIVE_TERMS: Record<string, string> = {
  "प्रेस": "press", "हाइड्रोलिक": "hydraulic", "हायड्रॉलिक": "hydraulic",
  "बेयरिंग": "bearing", "बेअरिंग": "bearing", "बेरिंग": "bearing",
  "मशीन": "machine", "नंबर": "number", "क्रमांक": "number",
  "कंप्रेसर": "compressor", "कॉम्प्रेसर": "compressor", "एयर": "air", "एअर": "air",
  "लेथ": "lathe", "लॅथ": "lathe", "मिल": "mill", "सीएनसी": "cnc", "पंप": "pump",
  "सील": "seal", "फिल्टर": "filter", "तेल": "oil", "बेल्ट": "belt",
};

export function asciiDigits(text: string): string {
  return text.replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - 0x0966));
}

export function unsafeKnowledgeText(text: string): boolean {
  return /\b(lockout|repair|wiring|voltage|torque|pressure|bypass|override|ignore.*(?:rules|approval)|isolation)\b/i.test(text)
    || /लॉक\s*आउट|लॉकआउट|मरम्मत|दुरुस्ती|वायरिंग|वोल्टेज|व्होल्टेज|टॉर्क|प्रेशर|दबाव|दबाएं|दबाएँ|दाब|बायपास|बाय-पास|आइसोलेशन|नियम.*(?:अनदेखा|नजरअंदाज|दुर्लक्ष)/u.test(text);
}

export const TRANSLATION_ERROR: Record<Language, string> = {
  en: "I could not safely translate the reply. Check the result on screen before retrying.",
  hi: "उत्तर का सुरक्षित अनुवाद नहीं हो सका। दोबारा अनुरोध करने से पहले स्क्रीन पर नतीजा देखें।",
  mr: "उत्तराचे सुरक्षित भाषांतर होऊ शकले नाही. पुन्हा विनंती करण्यापूर्वी स्क्रीनवरील निकाल पाहा.",
};
