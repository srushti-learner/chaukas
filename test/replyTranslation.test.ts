import { expect, test } from "vitest";
import { protectReply } from "../src/replyTranslation.js";
import { parseLanguage, unsafeKnowledgeText } from "../src/language.js";
import { operationalSpeechLabels, renderOperationalReply, type OperationalReply } from "../src/operationalReply.js";
import { newAction } from "../src/actions.js";
import { spokenWorkOrderId } from "../src/readback.js";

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

test("local Hindi clarification repeats the retained fault, while dynamic prose retains translation fallback", () => {
  expect(renderOperationalReply({ kind: "clarification", field: "machine", choices: [], heardIssue: "तेल लीक हो रहा है" }, "hi"))
    .toContain("तेल लीक हो रहा है");
  expect(renderOperationalReply({ kind: "clarification", field: "machine", choices: [], heardIssue: "Error code 2" }, "hi")).toBeNull();
  expect(renderOperationalReply({ kind: "stock", label: "Bearing 6205", quantity: 0 }, "mr")).toBeNull();
});

test("Hindi order states use whole-number IDs and unknown states do not become successful local translations", () => {
  expect(renderOperationalReply({ kind: "orders", machine: "Compressor 12", orders: [{ id: 123, issue: null, status: "OPEN" }] }, "hi"))
    .toContain("आदेश एक सौ तेईस: खुला है");
  expect(renderOperationalReply({ kind: "orders", machine: "Compressor 12", orders: [{ id: 123, issue: null, status: "NEW_VENDOR_STATE" }] }, "hi")).toBeNull();
  expect(renderOperationalReply({ kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: false, kind: "unknown", created: false, id: null, say: "Uncertain submission." } }, "hi")).toContain("अनिश्चित");
});

test("Hindi work-order lists and verified creation receipts speak each complete long ID without changing it", () => {
  const orders = [131340072, 131336991, 131336582].map(id => ({ id, issue: null, status: "OPEN" }));
  expect(renderOperationalReply({ kind: "orders", machine: "Compressor 12", orders }, "hi")).toBe(
    "कंप्रेसर बारह के तीन खुले कार्य आदेश हैं। "
    + "आदेश तेरह करोड़ तेरह लाख चालीस हज़ार बहत्तर: खुला है। "
    + "आदेश तेरह करोड़ तेरह लाख छत्तीस हज़ार नौ सौ इक्यानवे: खुला है। "
    + "आदेश तेरह करोड़ तेरह लाख छत्तीस हज़ार पाँच सौ बयासी: खुला है।");
  expect(orders.map(order => order.id)).toEqual([131340072, 131336991, 131336582]);
  expect(renderOperationalReply({ kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: true, kind: "work_order", created: true, id: 131340072, say: "Created.", externalStatus: "OPEN" } }, "hi"))
    .toBe("कार्य आदेश तेरह करोड़ तेरह लाख चालीस हज़ार बहत्तर कंप्रेसर बारह के लिए बना दिया। स्थिति: खुला है।");
});

test.each([
  ["10000000", "एक करोड़"], ["100000", "एक लाख"], ["1000", "एक हज़ार"], ["100", "एक सौ"],
  ["10000001", "एक करोड़ एक"], ["100100", "एक लाख एक सौ"], ["0", "शून्य"],
  ["012", "शून्य एक दो"], ["WO-012B", "WO-शून्य एक दोB"],
])("work-order speech preserves place values and code boundaries for %s", (id, expected) => {
  expect(spokenWorkOrderId(id, "hi")).toBe(expected);
});

test("protected fallback translation retains whole work-order numbers without reinterpreting unrelated codes", () => {
  const operation: OperationalReply = { kind: "orders", machine: "Compressor 12", orders: [{ id: 131340072, issue: null, status: "OPEN" }] };
  const reply = protectReply("Compressor 12: work order 131340072 is open. MOTOR-012B.", "hi", [],
    operationalSpeechLabels(operation, "hi"));
  const restored = reply.restore(`नोंद: ${reply.masked}`);
  expect(restored).toContain("तेरह करोड़ तेरह लाख चालीस हज़ार बहत्तर");
  expect(restored).toContain("MOTOR-012B");
  expect(() => reply.restore(`नोंद: ${reply.masked.replace(/ZXQ[A-Z]+XZ/, "")}`)).toThrow("protected");
});

test("a short work-order ID override cannot rewrite digits inside a protected part code", () => {
  const operation: OperationalReply = { kind: "orders", machine: "Compressor 2", orders: [{ id: 12, issue: null, status: "OPEN" }] };
  const reply = protectReply("Work order 12 is open. MOTOR-012B and BRG-12 are part codes.", "hi", [],
    operationalSpeechLabels(operation, "hi"));
  expect(reply.restore(`नोंद: ${reply.masked}`)).toBe("नोंद: Work order बारह is open. MOTOR-012B and BRG-12 are part codes.");
});

test("Hindi reads use natural machine/count speech, but action readback retains every code and explicit quantity digit", () => {
  const action = newAction("report_breakdown", { machineId: "MX-A-12", machineLabel: "Compressor 12",
    issue: "आवाज आ रही है", parts: [{ partId: "BRG-012B", partLabel: "BRG-012B", qty: 12 }] });
  const read = renderOperationalReply({ kind: "orders", machine: action.machineLabel, orders: [] }, "hi");
  expect(read).toContain("कंप्रेसर बारह");
  expect(read).not.toContain("अंक");
  expect(renderOperationalReply({ kind: "stock", label: "BRG-012B", quantity: 12 }, "hi"))
    .toBe("BRG-शून्य एक दोB: अभी स्टॉक में बारह हैं।");
  const readback = renderOperationalReply({ kind: "readback", action, step: 0,
    challenge: { kind: "machine", expect: action.machineId!, prompt: "machine number", step: 0 }, confirmWord: "haan" }, "hi");
  expect(readback).toContain("कंप्रेसर बारह—अंक एक, दो");
  expect(readback).toContain("BRG-शून्य एक दोB, मात्रा बारह—अंक एक, दो");
  expect(action.machineLabel).toBe("Compressor 12");
  expect(action.parts[0]).toMatchObject({ partId: "BRG-012B", qty: 12 });
});

test("protected dynamic translation gets verified whole-number/digit labels without allowing invented numeric claims", () => {
  const action = newAction("report_breakdown", { machineLabel: "Compressor 12", issue: "Error code 2 is displayed",
    parts: [{ partId: "BRG-012B", partLabel: "BRG-012B", qty: 12 }] });
  const operation = { kind: "readback", action, step: 0, challenge: null, confirmWord: "haan" } as const;
  const speech = operationalSpeechLabels(operation, "mr");
  const reply = protectReply("Compressor one two, Error code 2 is displayed. BRG-012B, quantity one two. Haan?", "mr",
    [action.issue], speech);
  const output = reply.restore(`नोंद: ${reply.masked}`);
  expect(output).toContain("कंप्रेसर बारा—अंक एक, दोन");
  expect(output).toContain("Error code 2 is displayed");
  expect(output).toContain("BRG-शून्य एक दोनB");
  expect(() => reply.restore(`नोंद: ${reply.masked} तेरा`)).toThrow("spoken number");
});

test.each([
  ["bn", "নথি", "এক চার", "চৌদ্দ", "মেশিন মেরামত কীভাবে করব?"],
  ["ta", "பதிவு", "ஒன்று நான்கு", "பதினான்கு", "இயந்திரத்தை பழுதுபார்ப்பது எப்படி?"],
  ["te", "పత్రం", "ఒకటి నాలుగు", "పద్నాలుగు", "యంత్రం మరమ్మతు ఎలా చేయాలి?"],
] as const)("translation in %s retains IDs/numbers and rejects wrong scripts or invented values", (language, prefix, digits, extra, unsafe) => {
  const reply = protectReply("Press one four: MOTOR-14 used 280 kWh. Source: Plant record.", language, ["Press one four", "Plant record"]);
  const translated = reply.restore(`${prefix} ${reply.masked}`);
  expect(translated).toContain(`Press ${digits}`);
  expect(translated).toContain("MOTOR-14 used 280 kWh");
  expect(translated).toContain("Plant record");
  expect(() => reply.restore(`नोंद ${reply.masked}`)).toThrow("script");
  expect(() => reply.restore(`${prefix} ${reply.masked} ${extra}`)).toThrow("spoken number");
  expect(() => reply.restore(`${prefix} ${reply.masked} ९`)).toThrow("numeric");
  expect(parseLanguage(language)).toBe(language);
  expect(unsafeKnowledgeText(unsafe)).toBe(true);
});
