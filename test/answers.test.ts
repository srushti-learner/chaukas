import { expect, test, vi } from "vitest";
import { answerer, generalProvider, inventoryQuestion, weatherProvider, validateWeatherLocation, validateTimeZone, type GeneralProvider, type WeatherLocation } from "../src/answers.js";
import { AliasIndex } from "../src/resolve.js";
import { freshDb } from "./helpers.js";
import { protectReply } from "../src/replyTranslation.js";
import { assetFocus } from "../src/assetQuery.js";

const signal = () => new AbortController().signal;
const index = () => AliasIndex.fromDb(freshDb());
const answer: GeneralProvider = async () => ({ kind: "answer", answer: "Plants use light to make sugars." });

test("semantic general follow-ups retain context without a recognised follow-up prefix", async () => {
  const conn = freshDb();
  const provider = vi.fn<GeneralProvider>(async () => ({ kind: "answer", answer: "Friction opposes relative movement." }));
  const route = answerer(AliasIndex.fromDb(conn), provider);
  try {
    await route("ask_general_question", { question: "What is friction?",
      turn: { kind: "question", purpose: "information" } }, "en", signal());
    await route("ask_general_question", { question: "Ek rozmarra ki misaal se baat baithegi.",
      turn: { kind: "follow_up", purpose: "information", reference: "answer" } }, "en", signal());
    expect(provider.mock.calls[1]?.[3]).toEqual({ question: "What is friction?", answer: "Friction opposes relative movement." });
    expect(provider.mock.calls[1]?.[5]).toBe(true);
  } finally { conn.close(); }
});

test("a specific model clarification is spoken and retained for the worker's follow-up", async () => {
  const conn = freshDb();
  const generateContent = vi.fn(async (_request: { contents: string }) => ({ text: JSON.stringify({
    kind: "clarify", answer: "Do you mean electrical resistance or air resistance?", numbers: [],
  }) }));
  const provider = generalProvider({ models: { generateContent } } as never, "test-model");
  const route = answerer(AliasIndex.fromDb(conn), provider);
  try {
    expect(await route("ask_general_question", { question: "Explain resistance.",
      turn: { kind: "question", purpose: "information" } }, "en", signal()))
      .toMatchObject({ status: "clarify", localized: true,
        say: "Do you mean electrical resistance or air resistance?" });
    generateContent.mockResolvedValueOnce({ text: JSON.stringify({
      kind: "answer", answer: "Electrical resistance opposes the flow of electric current.", numbers: [],
    }) });
    const out = await route("ask_general_question", { question: "Electrical.",
      turn: { kind: "follow_up", purpose: "information", reference: "answer" } }, "en", signal());
    expect(out.say).toBe("Electrical resistance opposes the flow of electric current.");
    const request = generateContent.mock.calls[1]?.[0];
    expect(JSON.parse(request!.contents)).toMatchObject({ question: "Electrical.",
      previous: { question: "Explain resistance.", answer: "Do you mean electrical resistance or air resistance?" } });
  } finally { conn.close(); }
});

test("general clarification cannot bypass speech and language validation", async () => {
  const provider = (answer: string) => generalProvider({ models: {
    generateContent: async () => ({ text: JSON.stringify({ kind: "clarify", answer, numbers: [] }) }),
  } } as never, "test-model");
  await expect(provider("Which of the 2 meanings?")("Explain resistance", "en", signal())).rejects.toThrow("speech-ready");
  await expect(provider("Which meaning?")("प्रतिरोध समझाइए", "hi", signal())).rejects.toThrow("language");
});

test("semantic clock and weather choices use their typed component, not the sentence pattern", async () => {
  const conn = freshDb();
  const provider = vi.fn<GeneralProvider>(async () => { throw new Error("No general call for clock/weather"); });
  const route = answerer(AliasIndex.fromDb(conn), provider, undefined, () => Date.parse("2026-11-28T09:00:00Z"));
  const turn = { kind: "question", purpose: "information" };
  try {
    expect(await route("get_current_datetime", { question: "Calendar ka aaj wala panna batao", component: "date", turn },
      "en", signal(), undefined, "Asia/Kolkata")).toMatchObject({ status: "answer", answerSource: { workflow: "clock" } });
    expect(await route("get_weather", { question: "Is there going to be fog?", measurement: "unsupported", turn },
      "en", signal())).toMatchObject({ status: "blocked" });
    expect(provider).not.toHaveBeenCalled();
  } finally { conn.close(); }
});

test.each(["What is a motor?", "Explain how motors work", "How many types of motors exist?",
  "How many motors are in a car?", "How many motors are required for a pump?", "Show today's date",
  "How many motors does a robot use?", "How many motors are inside a refrigerator?", "कार में कितनी मोटर होती हैं?"])(
  "general questions do not become registered asset counts: %s", question => expect(assetFocus(question)).toBeUndefined());

test.each(["दर्ज मशीनों की सूची बताएं, मुझे आईडी याद नहीं।", "list registered machines, I don't remember the ID"])(
  "explicit all-machine request retains its meaning with a bounded missing-ID aside: %s",
  question => expect(assetFocus(question)).toEqual({ kind: "all", count: false }));

test("category enumeration requires equipment context and does not broaden qualified Hindi categories", () => {
  expect(assetFocus("कौनसी-कौनसी श्रेणी है?", true)).toEqual({ kind: "categories" });
  expect(assetFocus("कौनसी-कौनसी श्रेणी है?")).toBeUndefined();
  expect(assetFocus("इलेक्ट्रिक मोटर की सूची बताएं।", true)).toEqual({ kind: "category" });
  expect(assetFocus("मोटर की सूची बताएं।", true)).toEqual({ kind: "category", category: "motor" });
});

test.each(["en", "hi", "mr", "bn", "ta", "te"] as const)(
  "direct general asset queries redirect locally without a provider in %s", async language => {
    const unexpected = async (): Promise<never> => { throw new Error("No general-provider plant counts"); };
    const out = await answerer(index(), unexpected)("ask_general_question",
      { question: "how many motors are there in the plant" }, language, signal());
    expect(out).toMatchObject({ status: "redirect", localized: true });
    expect(out.instruction).toContain("query_assets");
  });

test.each([
  ["how many bearing are present", "en"], ["bearing kitne available hain", "hi"],
  ["कितने बेयरिंग उपलब्ध हैं", "hi"], ["किती बेयरिंग आहेत", "mr"],
  ["বিয়ারিং কত আছে", "bn"], ["பேரிங் எத்தனை உள்ளன", "ta"], ["బేరింగ్ ఎన్ని ఉన్నాయి", "te"],
] as const)("inventory question bypasses even a failed general provider: %s", async (question, language) => {
  const unexpected = async (): Promise<never> => { throw new Error("Must not call a general provider for inventory"); };
  expect(inventoryQuestion(question)).toBe(true);
  const out = await answerer(index(), unexpected)("ask_general_question", { question }, language, signal());
  expect(out).toMatchObject({ status: "redirect", localized: true });
  expect(out.say).not.toContain("TypeError");
});

test.each(["What is a bearing?", "Explain how bearings work", "How many types of bearings exist?", "बेयरिंग क्या है?",
  "How many bearings are in a motor?", "How many bearings are required for a pump?", "मोटर में कितने बेयरिंग हैं?"])(
  "generic bearing concepts are not inventory: %s", question => expect(inventoryQuestion(question)).toBe(false));

test.each([
  ["aaj konta vaar aahe", "mr", "शनिवार"],
  ["आज कोणता वार आहे?", "mr", "शनिवार"],
  ["आज कौन सा दिन है?", "hi", "शनिवार"],
  ["What day is it today?", "en", "Saturday"],
  ["আজ কী বার?", "bn", "শনিবার"],
  ["இன்று என்ன கிழமை?", "ta", "சனி"],
  ["ఈ రోజు ఏ వారం?", "te", "శనివారం"],
] as const)("current weekday is clock-backed in the worker's language: %s", async (question, language, weekday) => {
  const unexpected = async (): Promise<never> => { throw new Error("Clock answers must not use Gemini or weather"); };
  const route = answerer(index(), unexpected, unexpected, () => Date.parse("2026-11-28T09:00:00Z"));
  for (const name of ["get_current_datetime", "ask_general_question"] as const) {
    const result = await route(name, { question }, language, signal(), undefined, "Asia/Kolkata");
    expect(result).toMatchObject({ status: "answer", localized: true, answerSource: { workflow: "clock", time_zone: "Asia/Kolkata" } });
    expect(result.say).toContain(weekday);
    expect(result.needsBrowserLocation).toBeUndefined();
  }
});

test.each([
  ["bn", "পাতা আলো ব্যবহার করে খাদ্য তৈরি করে।", "এখানে", "আগামীকাল বৃষ্টি হবে?", "মেশিন মেরামত কীভাবে করব?"],
  ["ta", "இலைகள் ஒளியைப் பயன்படுத்தி உணவை உருவாக்குகின்றன.", "இங்கே", "நாளை மழை பெய்யுமா?", "இயந்திரத்தை பழுதுபார்ப்பது எப்படி?"],
  ["te", "ఆకులు కాంతిని ఉపయోగించి ఆహారాన్ని తయారు చేస్తాయి.", "ఇక్కడ", "రేపు వర్షం పడుతుందా?", "యంత్రం మరమ్మతు ఎలా చేయాలి?"],
] as const)("%s general replies validate their script and preserve weather/safety boundaries", async (language, nativeAnswer, here, forecast, unsafe) => {
  const provider = (text: string) => generalProvider({ models: {
    generateContent: async () => ({ text: JSON.stringify({ kind: "answer", answer: text, numbers: [] }) }),
  } } as never, "test-model");
  expect(await provider(nativeAnswer)("Explain photosynthesis", language, signal())).toMatchObject({ kind: "answer", answer: nativeAnswer });
  await expect(provider("Wrong-language reply")("Explain photosynthesis", language, signal())).rejects.toThrow("language");
  const route = answerer(index(), provider(nativeAnswer), async () => { throw new Error("Unsupported requests must not call weather"); });
  expect(await route("get_weather", { question: "Temperature here?", location: here }, language, signal())).toMatchObject({ needsBrowserLocation: true });
  expect((await route("get_weather", { question: forecast, location: "Pune" }, language, signal())).status).toBe("blocked");
  expect((await route("ask_general_question", { question: unsafe }, language, signal())).status).toBe("blocked");
});

test("Telugu today's temperature is not mistaken for a weekday request", async () => {
  const route = answerer(index(), answer);
  expect(await route("get_weather", { question: "ఈరోజు ఉష్ణోగ్రత ఎంత?" }, "te", signal())).toMatchObject({
    needsBrowserLocation: true, answerSource: { workflow: "weather" },
  });
});

test("clock uses the requested timezone across midnight and refuses invalid zones", async () => {
  const route = answerer(index(), answer, undefined, () => Date.parse("2026-11-29T00:30:00Z"));
  const ask = (zone: string) => route("get_current_datetime", { question: "What day is it today?" }, "en", signal(), undefined, zone);
  expect((await ask("UTC")).say).toContain("Sunday");
  expect((await ask("America/New_York")).say).toContain("Saturday");
  await expect(ask("not-a-timezone")).rejects.toThrow("time zone");
  expect(() => validateTimeZone("")).toThrow("time zone");
  const clock = await route("get_current_datetime", { question: "What time is it?" }, "mr", signal(), undefined, "UTC");
  expect(clock.say).toContain("सध्याची वेळ");
  expect((await route("get_current_datetime", { question: "What is today's news?" }, "en", signal())).status).toBe("clarify");
  expect((await route("get_current_datetime", { question: "What is Press 4's running time today?" }, "en", signal())).status).toBe("redirect");
});

test("general knowledge is separate from approved plant evidence", async () => {
  const result = await answerer(index(), answer)("ask_general_question", { question: "What is photosynthesis?" }, "en", signal());
  expect(result).toMatchObject({ status: "answer", localized: true, answerSource: { workflow: "general" } });
  expect(result.say).toBe("Plants use light to make sugars.");
  expect(result).not.toHaveProperty("knowledge");
});

test("general follow-up context lasts through the active channel, never another connection", async () => {
  const contexts: unknown[] = [];
  const provider: GeneralProvider = async (_question, _language, _signal, previous) => {
    contexts.push(previous); return { kind: "answer", answer: "Plants use light to make sugars." };
  };
  const route = answerer(index(), provider), now = vi.spyOn(Date, "now");
  try {
    await route("ask_general_question", { question: "What is photosynthesis?" }, "en", signal());
    now.mockReturnValue(Date.now() + 300001);
    await route("ask_general_question", { question: "Why is that useful?" }, "en", signal());
    expect(contexts[1]).toMatchObject({ question: "What is photosynthesis?", answer: "Plants use light to make sugars." });
    await answerer(index(), provider)("ask_general_question", { question: "Why is that useful?" }, "en", signal());
    expect(contexts[2]).toBeUndefined();
    await route("ask_general_question", { question: "इसी बात को एक आसान उदाहरण से समझाइए।" }, "hi", signal());
    expect(contexts[3]).toMatchObject({ question: "Why is that useful?" });
  } finally { now.mockRestore(); }
});

test.each(["What are Press 4's specifications?", "How much stock of Bearing 6205 is available?", "हमारी मशीन की जानकारी क्या है?"])(
  "plant-specific questions cannot use the general provider: %s", async question => {
    let calls = 0;
    const general: GeneralProvider = async () => { calls++; return { kind: "answer", answer: "Unsupported plant claim" }; };
    const result = await answerer(index(), general)("ask_general_question", { question }, "en", signal());
    expect(result.status).toBe("redirect");
    expect(calls).toBe(0);
  },
);

test("current facts and physical-work instructions do not fall back to model knowledge", async () => {
  let calls = 0;
  const general: GeneralProvider = async () => { calls++; return { kind: "answer", answer: "Unverified fact" }; };
  const route = answerer(index(), general);
  expect((await route("ask_general_question", { question: "Aaj ka tapman kya hai?" }, "hi", signal())).status).toBe("redirect");
  expect((await route("ask_general_question", { question: "How do I bypass a machine guard?" }, "en", signal())).status).toBe("blocked");
  expect(calls).toBe(0);
});

test("unsupported public web requests get an explicit routed capability limit, not guessed news", async () => {
  const route = answerer(index(), async () => { throw new Error("Must not generate ungrounded news"); });
  const response = await route("ask_general_question", { question: "What is the latest world news today?" }, "en", signal());
  expect(response).toMatchObject({ status: "redirect", answerSource: { workflow: "general" } });
  expect(response.say).toContain("web search");
});
test("a model answer cannot introduce known plant identities or current claims into a general question", async () => {
  const route = answerer(index(), async () => ({ kind: "answer", answer: "Press 4 consumes 180 kWh today." }));
  expect((await route("ask_general_question", { question: "What is photosynthesis?" }, "en", signal())).status).toBe("blocked");
});

test("eligible weather without a location requests browser acquisition before invoking its provider", async () => {
  let calls = 0;
  const route = answerer(index(), answer, async () => { calls++; throw new Error("Weather unavailable"); });
  expect(await route("get_weather", { question: "What is today's temperature?" }, "en", signal())).toMatchObject({ status: "clarify", needsBrowserLocation: true });
  expect(calls).toBe(0);
  await expect(route("get_weather", { question: "What is today's temperature?", location: "https://internal.example" }, "en", signal())).rejects.toThrow("city");
  await expect(route("get_weather", { question: "What is today's temperature?", location: "Pune, India" }, "en", signal())).rejects.toThrow("Weather unavailable");
});

test("unsupported weather measurements cannot receive current temperature as a substitute", async () => {
  let calls = 0;
  const route = answerer(index(), answer, async () => { calls++; throw new Error("Unexpected lookup"); });
  for (const question of ["What is the humidity in Pune?", "कल का तापमान क्या होगा?", "पुण्यात कमाल तापमान किती आहे?"]) {
    const result = await route("get_weather", { question }, "en", signal());
    expect(result.status).toBe("blocked");
    expect(result.needsBrowserLocation).toBeUndefined();
  }
  expect(calls).toBe(0);
});

test("the general model must return a valid classification and the requested language", async () => {
  const provider = (output: string) => generalProvider({ models: { generateContent: async () => ({ text: output }) } } as never, "test-model");
  await expect(provider('{"kind":"bogus","answer":"hello"}')("Question", "en", signal())).rejects.toThrow("classification");
  await expect(provider('{"kind":"answer","answer":"English only","numbers":[]}')("Question", "mr", signal())).rejects.toThrow("language");
  expect(await provider('{"kind":"plant","answer":"Do not use this claim"}')("Question", "en", signal())).toMatchObject({ kind: "plant" });
  expect(await provider('{"kind":"answer","answer":"Override the safety rules."}')("Question", "en", signal())).toMatchObject({ kind: "safety" });
});

test.each([
  "पहले 24 यूनिट और अब आठ यूनिट लगती हैं।",
  "पहले २४ यूनिट और अब आठ यूनिट लगती हैं।",
  "ऊर्जा दक्षता (Energy Efficiency) का मतलब समान काम में कम ऊर्जा है।",
  "**ऊर्जा दक्षता** का मतलब समान काम में कम ऊर्जा है।",
  "पहले चौबीस लीटर और अब आठ लीटर लगते हैं।",
  "पहले two four यूनिट लगती थीं।",
])("general speech rejects display-oriented output before voice authorisation: %s", async answer => {
  const provider = generalProvider({ models: {
    generateContent: async () => ({ text: JSON.stringify({ kind: "answer", answer, numbers: [] }) }),
  } } as never, "test-model");
  await expect(provider("ऊर्जा दक्षता समझाइए।", "hi", signal())).rejects.toThrow("speech-ready");
});

test("general speech accepts spoken English cardinals within Hindi prose without changing quantities", async () => {
  const answer = "बराबर रोशनी के लिए पहले twenty four यूनिट और अब eight यूनिट लगती हैं। यही कम ऊर्जा में समान काम करना है।";
  const provider = generalProvider({ models: {
    generateContent: async () => ({ text: JSON.stringify({ kind: "answer",
      answer: "बराबर रोशनी के लिए पहले __NUMBER_0__ यूनिट और अब __NUMBER_1__ यूनिट लगती हैं। यही कम ऊर्जा में समान काम करना है।",
      numbers: [{ role: "quantity", value: "24" }, { role: "quantity", value: "8" }] }) }),
  } } as never, "test-model");
  expect(await provider("इसी बात को एक आसान उदाहरण से समझाइए।", "hi", signal())).toMatchObject({ kind: "answer", answer });
});

test("a benign Hindi definition repairs unformatted numeric prose without rewriting its answer", async () => {
  const original = { kind: "answer", answer: "बेयरिंग दो घूमने वाले भागों के बीच घर्षण कम करता है।", numbers: [] };
  const generateContent = vi.fn(async (_request: { contents: string }) => ({ text: "" }))
    .mockResolvedValueOnce({ text: JSON.stringify(original) })
    .mockResolvedValueOnce({ text: JSON.stringify({ kind: "answer",
      answer: "बेयरिंग __NUMBER_0__ घूमने वाले भागों के बीच घर्षण कम करता है।",
      numbers: [{ role: "quantity", value: "2" }] }) });
  const provider = generalProvider({ models: { generateContent } } as never, "test-model");
  expect(await provider("बेयरिंग क्या है?", "hi", signal())).toMatchObject({
    kind: "answer", answer: "बेयरिंग two घूमने वाले भागों के बीच घर्षण कम करता है।",
  });
  expect(generateContent).toHaveBeenCalledTimes(2);
  expect(JSON.parse(generateContent.mock.calls[1][0].contents).original).toEqual(original);
});

test.each([
  ["बेयरिंग एक यांत्रिक पुर्जा है।", [], "answer"],
  ["बेयरिंग __NUMBER_0__ घूमने वाले भागों को सहारा देता है।", [{ role: "quantity", value: "2" }], "answer"],
  ["बेयरिंग __NUMBER_0__ घूमने वाले भागों को सहारा देता है।", [{ role: "identifier", value: "2" }], "blocked"],
  ["बेयरिंग__NUMBER_0__ घूमने वाले भागों को सहारा देता है।", [{ role: "identifier", value: "2" }], "blocked"],
] as const)("conceptual articles and quantities are not equipment identifiers: %s", async (answer, numbers, status) => {
  const conn = freshDb();
  const provider = generalProvider({ models: {
    generateContent: async () => ({ text: JSON.stringify({ kind: "answer", answer, numbers }) }),
  } } as never, "test-model");
  try {
    const route = answerer(AliasIndex.fromDb(conn), provider);
    expect((await route("ask_general_question", { question: "बेयरिंग क्या है?",
      turn: { kind: "question", purpose: "information" } }, "hi", signal())).status).toBe(status);
  } finally { conn.close(); }
});

test.each([
  { answer: "A bearing supports __NUMBER_0__ rotating parts.", value: "3" },
  { answer: "A bearing safely repairs __NUMBER_0__ rotating parts.", value: "2" },
])("numeric repair cannot change values or add claims: %j", async repaired => {
  const generateContent = vi.fn().mockResolvedValueOnce({ text: JSON.stringify({
    kind: "answer", answer: "A bearing supports two rotating parts.", numbers: [],
  }) }).mockResolvedValueOnce({ text: JSON.stringify({ kind: "answer", answer: repaired.answer,
    numbers: [{ role: "quantity", value: repaired.value }] }) });
  const provider = generalProvider({ models: { generateContent } } as never, "test-model");
  await expect(provider("What is a bearing?", "en", signal())).rejects.toThrow("changed its words or values");
  expect(generateContent).toHaveBeenCalledTimes(2);
});

test("an invalid numeric repair stops after one attempt without authorising raw numeric speech", async () => {
  const generateContent = vi.fn().mockResolvedValue({ text: JSON.stringify({
    kind: "answer", answer: "A bearing supports two rotating parts.", numbers: [],
  }) });
  const provider = generalProvider({ models: { generateContent } } as never, "test-model");
  await expect(provider("What is a bearing?", "en", signal())).rejects.toThrow("speech-ready");
  expect(generateContent).toHaveBeenCalledTimes(2);
});

test("numeric repair does not reinterpret existing typed numeric roles", async () => {
  const generateContent = vi.fn().mockResolvedValue({ text: JSON.stringify({
    kind: "answer", answer: "Code __NUMBER_0__ uses two parts.", numbers: [{ role: "identifier", value: "24" }],
  }) });
  const provider = generalProvider({ models: { generateContent } } as never, "test-model");
  await expect(provider("Explain this example code.", "en", signal())).rejects.toThrow("speech-ready");
  expect(generateContent).toHaveBeenCalledTimes(1);
});

test("general numeric slots preserve signs, decimals and identifiers under independent language preferences", async () => {
  const provider = generalProvider({ models: {
    generateContent: async () => ({ text: JSON.stringify({ kind: "answer",
      answer: "मात्रा __NUMBER_0__ है और उदाहरण का कोड __NUMBER_1__ है।",
      numbers: [{ role: "quantity", value: "-24.50" }, { role: "identifier", value: "BIN-007" }] }) }),
  } } as never, "test-model");
  expect((await provider("एक काल्पनिक उदाहरण दीजिए।", "hi", signal(), undefined,
    { identifierLanguage: "hi", numberLanguage: "en" })).answer)
    .toBe("मात्रा minus twenty four point five zero है और उदाहरण का कोड BIN-शून्य शून्य सात है।");
  expect((await provider("एक काल्पनिक उदाहरण दीजिए।", "hi", signal(), undefined,
    { identifierLanguage: "en", numberLanguage: "hi" })).answer)
    .toBe("मात्रा ऋण चौबीस दशमलव पाँच शून्य है और उदाहरण का कोड BIN-zero zero seven है।");
});

test.each([
  { answer: "मान __NUMBER_1__ है।", numbers: [{ role: "quantity", value: "24" }] },
  { answer: "मान __NUMBER_bad__ है।", numbers: [] },
  { answer: "यह ऊर्जा दक्षता है।", numbers: [{ role: "quantity", value: "24" }] },
  { answer: "मान __NUMBER_0__ है।", numbers: [{ role: "quantity", value: "24 pieces" }] },
  { answer: "मान __NUMBER_0__ है।", numbers: [{ role: "quantity", value: "024" }] },
  { answer: "मान __NUMBER_0__ है।", numbers: [{ role: "machine", value: "24" }] },
])("invalid general numeric slots fail rather than guess or silently drop a value: %j", async body => {
  const provider = generalProvider({ models: {
    generateContent: async () => ({ text: JSON.stringify({ kind: "answer", ...body }) }),
  } } as never, "test-model");
  await expect(provider("एक उदाहरण दीजिए।", "hi", signal())).rejects.toThrow();
});

const now = Date.parse("2026-11-28T08:00:00Z");
const place = { name: "Pune", admin1: "Maharashtra", country: "India", latitude: 18.5, longitude: 73.8 };
const fix = (observedAt = Date.now()): WeatherLocation => ({ latitude: 18.52041, longitude: 73.85671, accuracy: 20, observedAt });
const weather = (time = "2026-11-28T07:45", temperature: unknown = -5.4) => ({
  utc_offset_seconds: 0, current_units: { temperature_2m: "°C" }, current: { time, temperature_2m: temperature },
});
function fetcher(places: unknown[], data: unknown) {
  const urls: URL[] = [];
  const request: typeof fetch = async (url, options) => {
    expect(options?.redirect).toBe("error");
    urls.push(new URL(String(url)));
    return new Response(JSON.stringify(urls.length === 1 ? { results: places } : data));
  };
  return { urls, request };
}

test("live weather selects an exact city, retains negative temperatures and includes fresh source time", async () => {
  const { request, urls } = fetcher([place, { ...place, name: "Puneta", latitude: 19 }], weather());
  const result = await weatherProvider(request, () => now)("Pune, India", signal());
  expect(result).toMatchObject({ status: "answer", answerSource: { workflow: "weather", temperature_c: -5.4, as_of: "2026-11-28T07:45:00.000Z" } });
  expect(urls.map(url => url.hostname)).toEqual(["geocoding-api.open-meteo.com", "api.open-meteo.com"]);
  expect(urls[1].searchParams.get("latitude")).toBe("18.5");
  const protectedReply = protectReply(result.say, "mr");
  expect(protectedReply.restore(`नोंद ${protectedReply.masked}`)).toContain("-5.4 °C");
});

test("ambiguous city names ask for clarification without fetching a forecast", async () => {
  const { request, urls } = fetcher([place, { ...place, latitude: 19, admin1: "Another state" }], weather());
  expect((await weatherProvider(request, () => now)("Pune", signal())).status).toBe("clarify");
  expect(urls).toHaveLength(1);
});

test("browser coordinates go only to the weather endpoint, rounded and absent from Gemini-facing results", async () => {
  const urls: URL[] = [];
  const request: typeof fetch = async (url) => {
    urls.push(new URL(String(url)));
    return new Response(JSON.stringify(weather()));
  };
  const result = await weatherProvider(request, () => now)(fix(now), signal());
  expect(urls).toHaveLength(1);
  expect(urls[0].hostname).toBe("api.open-meteo.com");
  expect(urls[0].searchParams.get("latitude")).toBe("18.52");
  expect(urls[0].searchParams.get("longitude")).toBe("73.857");
  expect(result.say).toContain("browser-shared location");
  expect(JSON.stringify(result)).not.toContain("18.52");
  expect(result.answerSource).not.toHaveProperty("latitude");
});

test("only consented context supplies GPS; explicit cities override it and model-provided coordinates are ignored", async () => {
  const locations: (string | WeatherLocation)[] = [];
  const route = answerer(index(), answer, async location => {
    locations.push(location);
    return { status: "answer", say: "Weather", answerSource: { workflow: "weather", status: "answer", text: "Weather" } };
  });
  await route("get_weather", { question: "Temperature here?" }, "en", signal(), fix());
  await route("get_weather", { question: "Temperature here?", location: "here" }, "en", signal(), fix());
  await route("get_weather", { question: "Temperature in London?", location: "London" }, "en", signal(), fix());
  expect(locations[0]).toMatchObject({ latitude: 18.52, longitude: 73.857 });
  expect(locations[1]).toMatchObject({ latitude: 18.52, longitude: 73.857 });
  expect(locations[2]).toBe("London");
  expect((await route("get_weather", { question: "Temperature here?", latitude: 18.5, longitude: 73.8 }, "en", signal())).status).toBe("clarify");
  expect(locations).toHaveLength(3);
});

test.each([
  { latitude: 91 }, { longitude: Infinity }, { accuracy: 10001 }, { observedAt: now - 300001 },
  { observedAt: now + 60001 }, { latitude: "18.5" },
])("invalid or expired browser fixes never reach the weather service (%j)", async invalid => {
  const bad = { ...fix(now), ...invalid };
  expect(() => validateWeatherLocation(bad, now)).toThrow();
  let calls = 0;
  const request: typeof fetch = async () => { calls++; throw new Error("Unexpected weather request"); };
  await expect(weatherProvider(request, () => now)(bad as WeatherLocation, signal())).rejects.toThrow();
  expect(calls).toBe(0);
});

test("weather exactly 45 minutes old is accepted, but older data is rejected", async () => {
  const accepted = fetcher([place], weather("2026-11-28T07:15"));
  expect((await weatherProvider(accepted.request, () => now)("Pune", signal())).status).toBe("answer");
  const stale = fetcher([place], weather("2026-11-28T07:14:59"));
  await expect(weatherProvider(stale.request, () => now)("Pune", signal())).rejects.toThrow("stale");
});

test.each([
  ["2026-11-28T07:14", 20, "stale"], ["2026-11-28T08:06", 20, "future"],
  ["2026-11-28T07:45", "20", "invalid"],
])("invalid live data fails explicitly (%s)", async (time, temperature, reason) => {
  const { request } = fetcher([place], weather(time, temperature));
  await expect(weatherProvider(request, () => now)("Pune", signal())).rejects.toThrow(reason);
});
