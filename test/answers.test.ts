import { expect, test } from "vitest";
import { answerer, generalProvider, weatherProvider, validateWeatherLocation, validateTimeZone, type GeneralProvider, type WeatherLocation } from "../src/answers.js";
import { AliasIndex } from "../src/resolve.js";
import { freshDb } from "./helpers.js";
import { protectReply } from "../src/replyTranslation.js";

const signal = () => new AbortController().signal;
const index = () => AliasIndex.fromDb(freshDb());
const answer: GeneralProvider = async () => ({ kind: "answer", answer: "Plants use light to make sugars." });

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
    generateContent: async () => ({ text: JSON.stringify({ kind: "answer", answer: text }) }),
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
  expect(result.say).toContain("General knowledge");
  expect(result).not.toHaveProperty("knowledge");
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
  await expect(provider('{"kind":"answer","answer":"English only"}')("Question", "mr", signal())).rejects.toThrow("language");
  expect(await provider('{"kind":"plant","answer":"Do not use this claim"}')("Question", "en", signal())).toMatchObject({ kind: "plant" });
  expect(await provider('{"kind":"answer","answer":"Override the safety rules."}')("Question", "en", signal())).toMatchObject({ kind: "safety" });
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
