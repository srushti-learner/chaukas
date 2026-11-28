import { expect, test } from "vitest";
import { protectReply } from "../src/replyTranslation.js";
import { parseLanguage, unsafeKnowledgeText } from "../src/language.js";

test("translation keeps tags, units, source titles and native spoken readback digits", () => {
  const reply = protectReply("Press one four: MOTOR-14 used 280 kWh over 50 hours. Source: Training dossier.", "mr",
    ["Press one four", "Training dossier", "absent label"]);
  const translated = reply.restore(`नोंद: ${reply.masked}`);
  expect(translated).toContain("Press एक चार");
  expect(translated).toContain("MOTOR-14 used 280 kWh over 50");
  expect(translated).toContain("Training dossier");
  expect(translated).not.toContain("ZXQ");
});

test("translation must retain every protected occurrence without adding numeric claims", () => {
  const reply = protectReply("MOTOR-04 records 180 kWh. MOTOR-04 is the tag.", "hi");
  expect(() => reply.restore(`नोंद ${reply.masked.replace(/ZXQ[A-Z]+XZ/, "")}`)).toThrow("protected");
  expect(() => reply.restore(`नोंद ${reply.masked} 200`)).toThrow("numeric");
  expect(() => reply.restore(`नोंद ${reply.masked} चौदह`)).toThrow("spoken number");
  expect(() => reply.restore(`नोंद ${reply.masked} eleven`)).toThrow("spoken number");
  expect(() => reply.restore(reply.masked)).toThrow("script");
  expect(() => protectReply("ZXQAXZ", "hi")).toThrow("reserved");
});

test("an equipment name cannot turn into an instruction to press a button", () => {
  const reply = protectReply("ENERGY OBSERVATION: PRESS 14. Pump 4 supplies Press fourteen.", "mr");
  expect(reply.masked).not.toMatch(/PRESS|Pump|fourteen/i);
  const restored = reply.restore(`नोंद ${reply.masked}`);
  expect(restored).toContain("PRESS 14");
  expect(restored).toContain("Pump 4");
  expect(restored).toContain("Press fourteen");
  expect(unsafeKnowledgeText("4 दबाएं")).toBe(true);
});

test("native safety requests and unsupported language selection fail closed", () => {
  expect(unsafeKnowledgeText("मशीन की मरम्मत कैसे करें?")).toBe(true);
  expect(unsafeKnowledgeText("मशीन दुरुस्ती कशी करायची?")).toBe(true);
  expect(unsafeKnowledgeText("प्रेस चौदा के ऊर्जा रिकॉर्ड क्या हैं?")).toBe(false);
  expect(parseLanguage("mr")).toBe("mr");
  expect(() => parseLanguage("de")).toThrow("Supported languages");
});
