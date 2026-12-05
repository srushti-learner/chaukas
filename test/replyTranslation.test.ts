import { expect, test } from "vitest";
import { protectReply } from "../src/replyTranslation.js";
import { parseLanguage, unsafeKnowledgeText } from "../src/language.js";
import { operationalSpeechLabels, renderOperationalReply, type OperationalReply } from "../src/operationalReply.js";
import { newAction } from "../src/actions.js";
import { spokenDigits, spokenWorkOrderId } from "../src/readback.js";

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
  expect(renderOperationalReply({ kind: "stock", label: "Bearing 6205", quantity: 0 }, "mr")).toContain("zero नग उपलब्ध");
});

test("spoken Hindi scaffolding is warm and specific without changing the report or inventing a repair", () => {
  expect(renderOperationalReply({ kind: "greeting" }, "hi")).toContain("नमस्ते!");
  expect(renderOperationalReply({ kind: "greeting", salutation: "morning" }, "hi")).toContain("सुप्रभात");
  const missing: OperationalReply = { kind: "clarification", field: "issue", choices: [], heardIssue: "तेल लीक नहीं हो रहा है" };
  const before = structuredClone(missing), say = renderOperationalReply(missing, "hi")!;
  expect(say).toContain("मशीन में क्या दिक्कत आ रही है?");
  expect(say).toContain("तेल लीक नहीं हो रहा है");
  expect(say).toContain("अभी कोई रिक्वेस्ट नहीं भेजी गई है");
  expect(say).not.toMatch(/चिंता मत|ठीक कर दूँगी|सब ठीक|घबराइए/);
  expect(missing).toEqual(before);
  const choice = renderOperationalReply({ kind: "clarification", field: "machine", match: "ambiguous",
    choices: ["Compressor 12", "Compressor 14"] }, "hi")!;
  expect(choice).toContain("किस मशीन की बात कर रहे हैं?");
  expect(choice).toContain("कंप्रेसर twelve"); expect(choice).toContain("कंप्रेसर fourteen");
  const unknown = renderOperationalReply({ kind: "clarification", field: "machine", match: "unknown", choices: [] }, "hi")!;
  expect(unknown).toContain("आपकी लिस्ट में नहीं मिली");
  expect(unknown).not.toMatch(/पहुँच|पहुंच/);
  expect(unknown).not.toContain("खराब");
});

test("everyday Hindi help and fault prompts keep short scaffolding and literal multiword equipment names", () => {
  const help = renderOperationalReply({ kind: "assistant_help", topic: "capabilities",
    documents: true, requests: true, internalRequests: true, cmmsWrites: false }, "hi")!;
  expect(help).toContain("approve हुए docs");
  expect(help).toContain("confirm करने पर रिक्वेस्ट");
  expect(help.split(/\s+/).length).toBeLessThanOrEqual(30);
  const reply: OperationalReply = { kind: "fault_help", phase: "pattern", noise: true, noGuidance: true,
    facts: { machine: "Process Pump 1", description: "घिसने जैसी", onset: "5 मिनट पहले" } };
  const before = structuredClone(reply), text = renderOperationalReply(reply, "hi")!;
  expect(text).toContain("Process Pump one");
  expect(text).toContain('"घिसने जैसी"');
  expect(text).toContain("approve हुए docs");
  expect(text).not.toMatch(/प्रक्रिया|लक्षण|मार्गदर्शन|सत्र|सत्यापित/);
  expect(text.match(/\?/g)).toHaveLength(1);
  expect(reply).toEqual(before);
});

test("Marathi fault prompts cover every phase locally and preserve quoted observations and missing-evidence boundaries", () => {
  for (const phase of ["sound", "onset", "machine", "pattern", "history", "report", "changed"] as const) {
    expect(renderOperationalReply({ kind: "fault_help", phase }, "mr")).toMatch(/[अ-ह]/u);
  }
  const reply: OperationalReply = { kind: "fault_help", phase: "pattern", noGuidance: true,
    facts: { machine: "Process Pump 1", description: "खडखड आवाज", onset: "पाच मिनिटां आधी" } };
  const before = structuredClone(reply), text = renderOperationalReply(reply, "mr")!;
  expect(text).toContain("Process Pump one");
  expect(text).toContain('"खडखड आवाज"');
  expect(text).toContain('"पाच मिनिटां आधी"');
  expect(text).toContain("मंजूर दस्तऐवजांत तपासणीचे निर्देश सापडले नाहीत");
  expect(text).toContain("सतत होता की मधूनमधून");
  expect(text.match(/\?/g)).toHaveLength(1);
  expect(renderOperationalReply({ kind: "fault_help", phase: "history", canReadHistory: false }, "mr"))
    .toBe("ठीक आहे, चित्र स्पष्ट झाले. ही निरीक्षणे अभियंत्याला सांगू शकता. रिक्वेस्ट नोंदवायची असेल तर फक्त सांगा.");
  expect(reply).toEqual(before);
});

test("calm uncertainty retains no-replay instructions and exact confirmation values", () => {
  const unknown: OperationalReply = { kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: false, kind: "unknown", created: false, id: null, say: "Not verified." } };
  const say = renderOperationalReply(unknown, "hi")!;
  expect(say).toContain("नतीजा पक्का नहीं"); expect(say).toContain("दोबारा न भेजें");
  expect(say).toContain("पहले CMMS में इसका मिलान करें");
  expect(say).not.toMatch(/हो गया|सफल|ठीक कर|चिंता मत/);
  const action = newAction("set_ticket_priority", { machineLabel: "Compressor 12",
    edit: { operation: "set_ticket_priority", field: "priority", ticketId: 131340072, before: "LOW", after: "HIGH",
      observed: { assetId: 12, status: "OPEN", priority: "LOW", updatedAt: "2026-12-03T00:00:00Z" } } });
  const readback = renderOperationalReply({ kind: "readback", action, step: 0, confirmWord: "haan",
    challenge: { kind: "record", expect: "131340072", prompt: "ticket ID", step: 0 } }, "hi");
  expect(readback).toContain("one three one three four zero zero seven two");
  expect(readback).toContain("LOW से HIGH");
  expect(readback).toContain("असल काम होने या इंजीनियर की मंजूरी का सबूत नहीं");
  expect(readback).not.toContain("नमस्ते");
});

test("Hinglish translation scaffolding cannot rewrite a full equipment name or the worker's quoted report", () => {
  const action = newAction("report_breakdown", { machineLabel: "Process Pump 1",
    issue: "Synthetic demo microphone test: no oil leak; Error code 2." });
  const before = structuredClone(action);
  const operation: OperationalReply = { kind: "readback", action, step: 0, challenge: null, confirmWord: "haan" };
  const report = "Synthetic demo microphone test: no oil leak; Error code two.";
  const reply = protectReply(`Process Pump one. "${report}"`, "hi", [],
    operationalSpeechLabels(operation, "hi"), true);
  expect(reply.masked).not.toContain("Process");
  expect(reply.masked).not.toContain("Synthetic");
  const output = reply.restore(`आपने बताया: ${reply.masked}`);
  expect(output).toContain("Process Pump one");
  expect(output).toContain(`"${report}"`);
  expect(output).not.toContain("प्रक्रिया");
  expect(action).toEqual(before);
});

test("Hindi order states use English digit IDs and unknown states do not become successful local translations", () => {
  expect(renderOperationalReply({ kind: "orders", machine: "Compressor 12", includeRecordId: true, orders: [{ id: 123, issue: null, status: "OPEN" }] }, "hi"))
    .toContain("वर्क ऑर्डर one two three: खुला है");
  expect(renderOperationalReply({ kind: "orders", machine: "Compressor 12", orders: [{ id: 123, issue: null, status: "NEW_VENDOR_STATE" }] }, "hi")).toBeNull();
  expect(renderOperationalReply({ kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: false, kind: "unknown", created: false, id: null, say: "Uncertain submission." } }, "hi")).toContain("नतीजा पक्का नहीं");
});

test("Hindi order summaries and verified creation receipts speak the complete selected long ID without changing records", () => {
  const orders = [131340072, 131336991, 131336582].map(id => ({ id, issue: null, status: "OPEN" }));
  expect(renderOperationalReply({ kind: "orders", machine: "Compressor 12", orders, includeRecordId: true }, "hi")).toBe(
    "कंप्रेसर twelve के three खुले वर्क ऑर्डर हैं। "
    + "पहला वर्क ऑर्डर one three one three four zero zero seven two: खुला है। पूरी लिस्ट स्क्रीन पर है।");
  expect(orders.map(order => order.id)).toEqual([131340072, 131336991, 131336582]);
  expect(renderOperationalReply({ kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: true, kind: "work_order", created: true, id: 131340072, say: "Created.", externalStatus: "OPEN" } }, "hi"))
    .toBe("वर्क ऑर्डर one three one three four zero zero seven two कंप्रेसर twelve के लिए बना दिया। status: खुला है।");
});

test.each([
  ["10000000", "one zero zero zero zero zero zero zero"], ["100000", "one zero zero zero zero zero"], ["1000", "one zero zero zero"], ["100", "one zero zero"],
  ["10000001", "one zero zero zero zero zero zero one"], ["100100", "one zero zero one zero zero"], ["0", "zero"],
  ["012", "zero one two"], ["WO-012B", "WO-zero one twoB"],
])("work-order speech preserves place values and code boundaries for %s", (id, expected) => {
  expect(spokenWorkOrderId(id)).toBe(expected);
});

test("protected work-order overrides retain every English digit without substring substitution", () => {
  const operation: OperationalReply = { kind: "orders", machine: "Compressor 12", orders: [{ id: 131340072, issue: null, status: "OPEN" }] };
  const reply = protectReply("Compressor 12: work order 131340072 is open. MOTOR-012B.", "hi", [],
    operationalSpeechLabels(operation, "hi"));
  const restored = reply.restore(`नोंद: ${reply.masked}`);
  expect(restored).toContain("one three one three four zero zero seven two");
  expect(restored).toContain("MOTOR-012B");
  expect(() => reply.restore(`नोंद: ${reply.masked.replace(/ZXQ[A-Z]+XZ/, "")}`)).toThrow("protected");
});

test("a short work-order ID override cannot rewrite digits inside a protected part code", () => {
  const operation: OperationalReply = { kind: "orders", machine: "Compressor 2", orders: [{ id: 12, issue: null, status: "OPEN" }] };
  const reply = protectReply("Work order 12 is open. MOTOR-012B and BRG-12 are part codes.", "hi", [],
    operationalSpeechLabels(operation, "hi"));
  expect(reply.restore(`नोंद: ${reply.masked}`)).toBe("नोंद: Work order one two is open. MOTOR-012B and BRG-12 are part codes.");
});

test.each(["hi", "mr"] as const)("order speech is explicitly concise in %s without dropping the full structured result", language => {
  const reply = { kind: "orders" as const, machine: "Compressor 12", orders: [
    { id: 131381767, issue: "Test", status: "OPEN" }, { id: 131340072, issue: "Earlier", status: "OPEN" },
  ] };
  const text = renderOperationalReply(reply, language);
  expect(text).not.toContain(spokenWorkOrderId(String(reply.orders[0].id)));
  expect(renderOperationalReply({ ...reply, includeRecordId: true }, language)).toContain(spokenWorkOrderId(String(reply.orders[0].id)));
  expect(text).not.toContain(spokenWorkOrderId(String(reply.orders[1].id)));
  expect(text).toContain(language === "hi" ? "पूरी लिस्ट स्क्रीन" : "संपूर्ण यादी स्क्रीन");
  expect(reply.orders).toHaveLength(2);
});

test("Hindi reads and action readbacks retain every code and use English quantity cardinals", () => {
  const action = newAction("report_breakdown", { machineId: "MX-A-12", machineLabel: "Compressor 12",
    issue: "आवाज आ रही है", parts: [{ partId: "BRG-012B", partLabel: "BRG-012B", qty: 12 }] });
  const read = renderOperationalReply({ kind: "orders", machine: action.machineLabel, orders: [] }, "hi");
  expect(read).toContain("कंप्रेसर twelve");
  expect(read).not.toContain("अंक");
  expect(renderOperationalReply({ kind: "stock", label: "BRG-012B", quantity: 12 }, "hi"))
    .toBe("BRG-zero one twoB के twelve पीस स्टॉक में हैं।");
  const readback = renderOperationalReply({ kind: "readback", action, step: 0,
    challenge: { kind: "machine", expect: action.machineId!, prompt: "machine number", step: 0 }, confirmWord: "haan" }, "hi");
  expect(readback).toContain("कंप्रेसर twelve");
  expect(readback).toContain("BRG-zero one twoB, quantity twelve");
  expect(action.machineLabel).toBe("Compressor 12");
  expect(action.parts[0]).toMatchObject({ partId: "BRG-012B", qty: 12 });
});

test("protected dynamic translation keeps verified English digits without invented numeric claims", () => {
  const action = newAction("report_breakdown", { machineLabel: "Compressor 12", issue: "Error code 2 is displayed",
    parts: [{ partId: "BRG-012B", partLabel: "BRG-012B", qty: 12 }] });
  const operation = { kind: "readback", action, step: 0, challenge: null, confirmWord: "haan" } as const;
  const speech = operationalSpeechLabels(operation, "mr");
  const reply = protectReply("Compressor twelve, Error code 2 is displayed. BRG-012B, quantity twelve. Haan?", "mr",
    [action.issue], speech);
  const output = reply.restore(`नोंद: ${reply.masked}`);
  expect(output).toContain("कंप्रेसर twelve");
  expect(output).toContain("Error code 2 is displayed");
  expect(output).toContain("BRG-zero one twoB");
  expect(() => reply.restore(`नोंद: ${reply.masked} तेरा`)).toThrow("spoken number");
});

test.each(["en", "hi", "mr", "bn", "ta", "te"] as const)("routine stock in %s separates quantity cardinals from identifier digits", language => {
  const stock = { kind: "stock", label: "Demo Bearing 6206", quantity: 24, recordId: "21006195" } as const;
  const text = renderOperationalReply(stock, language)!;
  expect(text).toContain("Demo Bearing six two zero six");
  expect(text).toContain("twenty four");
  expect(text).not.toContain("two one zero zero six one nine five");
  expect(text).not.toMatch(/\p{N}|चौबीस|चोवीस|two four/iu);
  expect(renderOperationalReply({ ...stock, includeRecordId: true }, language)).toContain("two one zero zero six one nine five");
  expect(renderOperationalReply({ ...stock, quantity: 0 }, language)).toContain("zero");
  expect(stock).toMatchObject({ label: "Demo Bearing 6206", quantity: 24, recordId: "21006195" });
});

test.each([
  ["hi", "नोंद"], ["mr", "नोंद"], ["bn", "নথি"], ["ta", "பதிவு"], ["te", "పత్రం"],
] as const)("operational translation in %s cannot translate English digits back to native numbers", (language, prefix) => {
  const p = protectReply("Bearing 6206: 24 available; threshold 8. WO-0013; -01.20.", language, [], [], true);
  const output = p.restore(`${prefix} ${p.masked}`);
  expect(output).toContain("six two zero six");
  expect(output).toContain("twenty four available");
  expect(output).toContain("threshold eight");
  expect(output).toContain("WO-zero zero one three");
  expect(output).toContain("minus zero one point two zero");
  expect(output).not.toMatch(/\p{N}/u);
  expect(() => p.restore(`${prefix} ${p.masked} 99`)).toThrow("numeric");
});

test("Marathi readback preserves literal faults, codes, safety digits and approval gates without translation", () => {
  const action = newAction("report_breakdown", { machineId: "MX-12", machineLabel: "Compressor 12",
    issue: "No oil leak; Error code 2 is displayed", parts: [{ partId: "BRG-012B", partLabel: "BRG-012B", qty: 12 }] });
  const operation: OperationalReply = { kind: "readback", action, step: 0, confirmWord: "haan",
    challenge: { kind: "machine", expect: "MX-12", prompt: "machine number", step: 0 } };
  const text = renderOperationalReply(operation, "mr");
  expect(text).toContain('समस्या मूळ शब्दांत: "No oil leak; Error code two is displayed"');
  expect(text).toContain("कंप्रेसर twelve");
  expect(text).toContain("BRG-zero one twoB, प्रमाण twelve");
  expect(text).toContain("पुष्टीसाठी");
  expect(action.issue).toBe("No oil leak; Error code 2 is displayed");
  const approval = newAction("request_lockout", { machineLabel: "Compressor 12" });
  expect(renderOperationalReply({ ...operation, action: approval }, "mr")).toContain("मंजुरीपूर्वी काम करू नका");
});

test("Marathi unknown states and submission uncertainty do not invent success or retry permission", () => {
  expect(renderOperationalReply({ kind: "orders", machine: "Compressor 12",
    orders: [{ id: 123, issue: null, status: "FUTURE_VENDOR_STATE" }] }, "mr")).toContain("मूळ स्थिती स्क्रीनवर पाहा");
  expect(renderOperationalReply({ kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: false, kind: "unknown", created: false, id: null, say: "Uncertain." } }, "mr"))
    .toContain("पुन्हा पाठवू नका");
  expect(renderOperationalReply({ kind: "outcome", machine: "Compressor 12", partCount: 0,
    result: { ok: true, kind: "work_order", created: false, id: 123, say: "Already created.", externalStatus: "OPEN" } }, "mr"))
    .toContain("आधीपासून आहे");
  expect(renderOperationalReply({ kind: "confirmation", challenge: null, confirmWord: "haan", denial: "service" }, "mr"))
    .toBe("पुष्टीची सेवा सध्या उपलब्ध नाही. विनंती पाठवलेली नाही. थोड्या वेळाने पुन्हा प्रयत्न करा किंवा नाही म्हणून रद्द करा.");
});

test.each(["hi", "mr"] as const)("CMMS zero-stock answers retain the found record ID in %s without a missing-part claim", language => {
  const text = renderOperationalReply({ kind: "stock", label: "Bearing 6205", recordId: "21004210", quantity: 0, includeRecordId: true }, language);
  expect(text).toContain(spokenDigits("21004210"));
  expect(text).toContain(language === "hi" ? "zero पीस स्टॉक में" : "zero नग उपलब्ध");
  expect(text).not.toContain(language === "hi" ? "स्टॉक में नहीं है" : "साठ्यात नाही");
});

test.each(["hi", "mr"] as const)("source-binding recovery in %s does not misreport a name mismatch or demand the same name again", language => {
  const text = renderOperationalReply({ kind: "confirmation", challenge: null, confirmWord: "haan",
    denial: "source", expectedMachine: "Compressor 12" }, language)!;
  expect(text).not.toContain("कंप्रेसर");
  expect(text).toContain("कीबोर्ड");
  expect(text).toContain(language === "hi" ? "एक पल" : "एक क्षण");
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
