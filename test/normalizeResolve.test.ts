import { describe, expect, test } from "vitest";
import { Pattern, extract, lcsLengthDP, ratio } from "../src/fuzz.js";
import { normalize, phoneticKey } from "../src/normalize.js";
import { AliasIndex, top } from "../src/resolve.js";
import { freshDb } from "./helpers.js";

const index = () => AliasIndex.fromDb(freshDb());

describe("fuzzy ratio", () => {
  test("matches the rapidfuzz definition on known values", () => {
    expect(ratio("this is a test", "this is a test!")).toBeCloseTo(96.5517, 3);
    expect(ratio("", "")).toBe(100);
    expect(ratio("abc", "")).toBe(0);
    expect(ratio("chauda", "chaudah")).toBeCloseTo(92.3077, 3);
  });

  test("bit-parallel LCS equals the plain DP on random strings", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const word = (n: number) => Array.from({ length: n }, () => "abcde 0123"[Math.floor(rnd() * 10)]).join("");
    for (let i = 0; i < 2000; i++) {
      const a = word(1 + Math.floor(rnd() * 34)); // includes queries over 30 chars (DP fallback)
      const b = word(Math.floor(rnd() * 40));
      expect(new Pattern(a).lcs(b)).toBe(lcsLengthDP(a, b));
    }
  });

  test("extract orders by score, ties by position", () => {
    const r = extract("press 4", ["press 14", "press 4", "lathe 3", "press 4"], 3);
    expect(r.map((m) => m.index)).toEqual([1, 3, 0]);
  });
});

test("number words become digits", () => {
  expect(normalize("chhe do shunya paanch")).toBe("6205");
  expect(normalize("six two zero five")).toBe("6205");
  expect(normalize("press chaudah")).toBe("press 14");
  expect(normalize("Bearing-6205!")).toBe("bearing 6205");
});

test("the actual Hindi Process Pump wording resolves only its registered, in-scope numeric identity", () => {
  const ix = new AliasIndex();
  ix.addAlias("machine", "PROCESS-1", "Process Pump 1");
  ix.addAlias("machine", "PROCESS-12", "Process Pump 12");
  expect(ix.resolve("machine", "प्रोसेस पंप 1")).toMatchObject({ status: "resolved", candidates: [{ id: "PROCESS-1" }] });
  expect(ix.resolve("machine", "प्रोसेस पंप १२")).toMatchObject({ status: "resolved", candidates: [{ id: "PROCESS-12" }] });
  ix.setScope(["PROCESS-12"], []);
  expect(ix.resolve("machine", "प्रोसेस पंप 1").status).not.toBe("resolved");
});

test.each([
  ["প্রেস চৌদ্দ", "বেয়ারিং ছয় দুই শূন্য পাঁচ", "৬২০৫", "প্রেস চার"],
  ["பிரஸ் பதினான்கு", "பேரிங் ஆறு இரண்டு பூஜ்ஜியம் ஐந்து", "௬௨௦௫", "பிரஸ் நான்கு"],
  ["ప్రెస్ పద్నాలుగు", "బేరింగ్ ఆరు రెండు సున్నా ఐదు", "౬౨౦౫", "ప్రెస్ నాలుగు"],
])("native equipment names and spoken digits preserve distinct IDs: %s", (machine, part, numerals, otherMachine) => {
  expect(normalize(machine)).toBe("press 14");
  expect(normalize(part)).toBe("bearing 6205");
  expect(normalize(numerals)).toBe("6205");
  const ix = index();
  expect(top(ix.resolve("machine", machine))?.id).toBe("MCH-014");
  expect(top(ix.resolve("machine", otherMachine))?.id).toBe("MCH-004");
  expect(top(ix.resolve("part", part))?.id).toBe("BRG-6205");
});

test("spelling variants of long number words", () => {
  expect(normalize("press chauda")).toBe("press 14");
  expect(normalize("press chaudaa")).toBe("press 14");
  expect(normalize("solaah")).toBe("16");
  // ordinary words must not be rewritten
  expect(normalize("compressor conveyor bearing")).toBe("compressor conveyor bearing");
});

test("phonetic key ignores vowel spelling", () => {
  expect(phoneticKey("chaudhary")).toBe(phoneticKey("chaudary"));
});

test("exact and near-duplicates never swap", () => {
  const ix = index();
  expect(top(ix.resolve("machine", "press 14"))?.id).toBe("MCH-014");
  expect(top(ix.resolve("machine", "press 4"))?.id).toBe("MCH-004");
  expect(top(ix.resolve("part", "bearing 6205"))?.id).toBe("BRG-6205");
  expect(top(ix.resolve("part", "bearing 6305"))?.id).toBe("BRG-6305");
});

test("a missing number variant is not silently resolved", () => {
  const ix = index();
  expect(ix.resolve("machine", "press 41").status).not.toBe("resolved"); // not a machine
  expect(ix.resolve("part", "bearing 6405").status).not.toBe("resolved");
});

test("Hindi number words resolve", () => {
  const ix = index();
  expect(top(ix.resolve("part", "chhe do shunya paanch bearing"))?.id).toBe("BRG-6205");
  expect(top(ix.resolve("machine", "press chauda"))?.id).toBe("MCH-014");
});

test.each([
  ["प्रेस चार", "machine", "MCH-004"], ["प्रेस चौदह", "machine", "MCH-014"],
  ["प्रेस चौदा", "machine", "MCH-014"], ["प्रेस१४", "machine", "MCH-014"],
  ["बेयरिंग छह दो शून्य पाँच", "part", "BRG-6205"],
  ["बेअरिंग सहा दोन शून्य पाच", "part", "BRG-6205"],
])("native-script equipment resolves without changing identity: %s", (text, kind, id) => {
  expect(top(index().resolve(kind as "machine" | "part", text))?.id).toBe(id);
});

test("native-script wrong numbers cannot resolve to another asset or part", () => {
  expect(index().resolve("machine", "प्रेस ४१").status).not.toBe("resolved");
  expect(index().resolve("part", "बेअरिंग ६४०५").status).not.toBe("resolved");
  expect(normalize("अज्ञात नाव")).toBe("अज्ञात नाव");
});

test("a shared alias is ambiguous", () => {
  const ix = index();
  ix.addAlias("machine", "MCH-021", "belt wala");
  ix.addAlias("machine", "MCH-022", "belt wala");
  const r = ix.resolve("machine", "belt wala");
  expect(r.status).toBe("ambiguous");
  expect(new Set(r.candidates.map((c) => c.id))).toEqual(new Set(["MCH-021", "MCH-022"]));
});

test("a learned alias is used after approval", () => {
  const ix = index();
  expect(ix.resolve("machine", "bada press").status).not.toBe("resolved");
  ix.addAlias("machine", "MCH-014", "bada press");
  const r = ix.resolve("machine", "bada press");
  expect(r.status).toBe("resolved");
  expect(top(r)?.id).toBe("MCH-014");
});

test("empty text is unknown", () => {
  expect(index().resolve("machine", "").status).toBe("unknown");
});
test("Hindi transcriptions of cooling equipment retain the registered name and number", () => {
  const ix = new AliasIndex();
  ix.addAlias("machine", "TOWER-1", "Cooling Tower 1");
  ix.addAlias("machine", "TOWER-11", "Cooling Tower 11");
  ix.addAlias("machine", "PUMP-6", "Cooling Water Pump 6");
  expect(ix.resolve("machine", "कूलिंग टॉवर 1")).toMatchObject({ status: "resolved", candidates: [{ id: "TOWER-1" }] });
  expect(ix.resolve("machine", "कूलिंग टावर ११")).toMatchObject({ status: "resolved", candidates: [{ id: "TOWER-11" }] });
  expect(ix.resolve("machine", "कूलिंग वाटर पंप छह")).toMatchObject({ status: "resolved", candidates: [{ id: "PUMP-6" }] });
  expect(ix.resolve("machine", "कूलिंग टावर 2").status).not.toBe("resolved");
});

