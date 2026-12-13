import { expect, test } from "vitest";
import { approvedNumberSpeechMatches, calendarNumberDate, identifierDigits, numberPreference,
  quantityNumber, sourceNumberText, speakNumber } from "../src/numberSpeech.js";
import { renderOperationalReply, operationalSpeechLabels } from "../src/operationalReply.js";
import { newAction } from "../src/actions.js";
import { readbackSteps } from "../src/readback.js";
import { protectReply } from "../src/replyTranslation.js";

test.each(["en", "hi", "mr", "bn", "ta", "te"] as const)("semantic stock roles stay independent of %s prose", language => {
  const text = renderOperationalReply({ kind: "stock", label: "Demo Bearing 6206", quantity: 24 }, language)!;
  expect(text).toContain("Demo Bearing six two zero six");
  expect(text).toContain("twenty four");
  expect(text).not.toContain("two four");
  if (language === "hi") expect(text).toBe("Demo Bearing six two zero six के twenty four पीस स्टॉक में हैं।");
});

test.each([["hi", "चौबीस"], ["mr", "चोवीस"], ["bn", "চব্বিশ"],
  ["ta", "இருபத்து நான்கு"], ["te", "ఇరవై నాలుగు"]] as const)("explicit %s cardinal and digit styles have distinct roles", (language, cardinal) => {
  expect(quantityNumber("24", language)).toBe(cardinal);
  for (const value of ["24", "2026", "-24.50"]) {
    const expected = `Quantity ${quantityNumber(value, language)}.`;
    expect(approvedNumberSpeechMatches(expected, `Quantity ${value}.`)).toBe(true);
    expect(approvedNumberSpeechMatches(expected, "Quantity 25.")).toBe(false);
  }
  expect(approvedNumberSpeechMatches(`ID ${identifierDigits("24", language)}`, `ID ${cardinal}`)).toBe(false);
  expect(approvedNumberSpeechMatches(`Quantity ${cardinal}`, `Quantity ${identifierDigits("24", language)}`)).toBe(false);
  expect(speakNumber({ role: "identifier", value: "0013" }, { identifierLanguage: language, numberLanguage: "en" }))
    .toBe(identifierDigits("0013", language));
  expect(speakNumber({ role: "quantity", value: "24" }, { identifierLanguage: language, numberLanguage: "en" })).toBe("twenty four");
});

test("exact identity strings never use integer coercion; decimals, signs and source semantics are retained", () => {
  expect(identifierDigits("9007199254740993")).toBe("nine zero zero seven one nine nine two five four seven four zero nine nine three");
  expect(identifierDigits("R1/BIN-007")).toBe("Rone/BIN-zero zero seven");
  expect(quantityNumber("-24.50")).toBe("minus twenty four point five zero");
  expect(quantityNumber("+0.05")).toBe("plus zero point zero five");
  expect(() => quantityNumber("24x")).toThrow("Invalid");
  expect(sourceNumberText("Do not issue 24 pieces to B-007; ticket 0013 reports 2.50 bar."))
    .toBe("Do not issue twenty four pieces to B-zero zero seven; ticket zero zero one three reports two point five zero bar.");
  expect(calendarNumberDate("2026-11-30T05:30:01.024+05:30"))
    .toBe("November thirty, year two thousand twenty six at zero hours zero minutes one second twenty four milliseconds UTC");
});

test("native numeric clauses survive translation, and short ID overrides cannot change a quantity's role", () => {
  const numbers = { identifierLanguage: "hi", numberLanguage: "en" } as const;
  const operation = { kind: "orders" as const, machine: "Demo Pump 12", orders: [{ id: 1, issue: null, status: "OPEN" }] };
  const p = protectReply("One work order, ID एक. Planning horizon चोवीस days.", "bn", [],
    operationalSpeechLabels(operation, "bn", numbers), true);
  const output = p.restore(`নথি ${p.masked}`);
  expect(output).toContain("One work order");
  expect(output).toContain("ID एक");
  expect(output).toContain("चोवीस days");
  expect(() => p.restore(`নথি ${p.masked} সাতাশ`)).toThrow("spoken number");
});

test("approved-output equivalence preserves roles, digit language, leading zeros and signs", () => {
  const expected = "Ticket two four, quantity twenty four, bin zero zero one three.";
  expect(approvedNumberSpeechMatches(expected, "Ticket 24, quantity 24, bin 0013.")).toBe(true);
  expect(approvedNumberSpeechMatches(expected, expected.replace("Ticket two four", "Ticket twenty four"))).toBe(false);
  expect(approvedNumberSpeechMatches(expected, expected.replace("quantity twenty four", "quantity two four"))).toBe(false);
  expect(approvedNumberSpeechMatches(expected, expected.replace("zero zero one three", "one three"))).toBe(false);
  expect(approvedNumberSpeechMatches("ID दो चार.", "ID two four.")).toBe(false);
  expect(approvedNumberSpeechMatches("quantity minus twenty four point five zero", "quantity -24.50")).toBe(true);
  expect(approvedNumberSpeechMatches("quantity minus twenty four", "quantity 24")).toBe(false);
  expect(approvedNumberSpeechMatches("quantity twenty four", "quantity -24")).toBe(false);
  expect(approvedNumberSpeechMatches("quantity twenty four", "quantity 2.4")).toBe(false);
});

test("explicit preference parsing does not infer a digit language from prose or negated English", () => {
  expect(numberPreference("ticket number Hindi mein bolo")).toEqual({ kind: "change", field: "identifierLanguage", language: "hi" });
  expect(numberPreference("I cannot understand English digits, Hindi mein repeat karo")).toEqual({ kind: "change", field: "identifierLanguage", language: "hi" });
  expect(numberPreference("आईडी के इंग्लिश डिजिट्स समझ नहीं आते। आईडी के अंक हिंदी में दोबारा सुनाइए।"))
    .toEqual({ kind: "change", field: "identifierLanguage", language: "hi" });
  expect(numberPreference("अब आईडी के अंक इंग्लिश डिजिट्स में दोबारा सुनाइए।"))
    .toEqual({ kind: "change", field: "identifierLanguage", language: "en" });
  expect(numberPreference("return to English digits")).toEqual({ kind: "change", field: "identifierLanguage", language: "en" });
  expect(numberPreference("quantities in Marathi")).toEqual({ kind: "change", field: "numberLanguage", language: "mr" });
  expect(numberPreference("मैं हिंदी बोलता हूँ")).toEqual({ kind: "none" });
  expect(numberPreference("digits in German")).toEqual({ kind: "clarify" });
  expect(numberPreference("Hindi and English digits mein bolo")).toEqual({ kind: "clarify" });
  expect(numberPreference("do not speak Hindi digits")).toEqual({ kind: "clarify" });
});

test("readback and protected translation retain native ID digits but English cardinals, without cross-role substitution", () => {
  const numbers = { identifierLanguage: "hi", numberLanguage: "en" } as const;
  const action = newAction("set_ticket_priority", { machineLabel: "Demo Pump 12", edit: {
    operation: "set_ticket_priority", ticketId: 131467606, field: "priority", before: "HIGH", after: "LOW",
    observed: { assetId: 103, status: "OPEN", priority: "HIGH", updatedAt: "2026-11-30T00:00:00Z" },
  } });
  const challenge = { kind: "record", expect: "131467606", prompt: "ticket ID, digit by digit", step: 0 } as const;
  const text = readbackSteps(action, { challenge, numbers })[0].text;
  expect(text).toContain("एक तीन एक चार छह सात छह शून्य छह");
  expect(text).toContain("Demo Pump twelve");
  expect(challenge.expect).toBe("131467606");
  const operation = { kind: "readback", action, step: 0, challenge, confirmWord: "haan" } as const;
  const p = protectReply(text, "bn", [], operationalSpeechLabels(operation, "bn", numbers), true);
  const restored = p.restore(`নথি ${p.masked}`);
  expect(restored).toContain("एक तीन एक चार छह सात छह शून्य छह");
  expect(restored).toContain("twelve");
});

test("a transcript that drops the Devanagari nukta still matches the approved words", () => {
  expect(approvedNumberSpeechMatches("सुपरवाइज़र को बताइए। ये आवाज़ कब से आ रही है?", "सुपरवाइजर को बताइए। ये आवाज कब से आ रही है?")).toBe(true);
  expect(approvedNumberSpeechMatches("सुपरवाइज़र को बताइए।", "मैनेजर को बताइए।")).toBe(false);
});
