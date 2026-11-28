import { expect, test } from "vitest";
import { type Action, newAction } from "../src/actions.js";
import { classifyReply } from "../src/confirm.js";
import { count } from "../src/db.js";
import { Executor } from "../src/executor.js";
import { fingerprint, readbackText, spokenEquipment, spokenQuantity } from "../src/readback.js";
import { Tier, tierFor } from "../src/risk.js";
import { freshDb } from "./helpers.js";

test.each([
  ["haan", "confirm"], ["Haan ji", "confirm"], ["yes", "confirm"], ["ok theek hai", "confirm"],
  ["haan kar do", "confirm"], ["bilkul sahi hai", "confirm"],
  ["nahi", "reject"], ["no cancel", "reject"], ["galat hai", "reject"], ["ruko", "reject"],
  ["nahi press 4 hai", "correct"], ["haan but press 4", "correct"], ["press 4", "correct"],
  ["haan nahi", "unclear"], ["hmm", "unclear"], ["", "unclear"], ["haan machine", "unclear"],
  ["हाँ जी", "confirm"], ["होय बरोबर आहे", "confirm"], ["हो करा", "confirm"],
  ["जी हाँ बिल्कुल सही है", "confirm"], ["बिल्कुल 12", "correct"], ["बिल्कुल नहीं", "unclear"],
  ["नहीं, अनुरोध रद्द कर दीजिए", "reject"], ["cancel the request please", "reject"],
  ["नहीं, अनुरोध 12 रद्द कर दीजिए", "correct"], ["cancel the request but use 2", "correct"],
  ["नहीं", "reject"], ["नाही", "reject"], ["थांबा", "reject"],
  ["हाँ नहीं", "unclear"], ["हो नाही", "unclear"],
  ["हाँ प्रेस चार", "correct"], ["हो प्रेस १४", "correct"], ["हाँ दो", "correct"],
  ["হ্যাঁ", "confirm"], ["না", "reject"], ["হ্যাঁ না", "unclear"], ["হ্যাঁ প্রেস চার", "correct"],
  ["ஆம்", "confirm"], ["இல்லை", "reject"], ["ஆம் இல்லை", "unclear"], ["ஆம் பிரஸ் நான்கு", "correct"],
  ["అవును", "confirm"], ["కాదు", "reject"], ["అవును కాదు", "unclear"], ["అవును ప్రెస్ నాలుగు", "correct"],
])("classifyReply(%j) is %s", (text, expected) => {
  expect(classifyReply(text)).toBe(expected);
});

const act = (qty = 2): Action => newAction("report_breakdown", {
  machineId: "MCH-014", machineLabel: "Hydraulic Press 14", issue: "hydraulic leak",
  parts: [{ partId: "BRG-6205", partLabel: "Bearing 6205", qty }],
});

test("ordinary Hindi numbers are whole, while confirmation adds explicit digits without collapsing codes", () => {
  expect(spokenEquipment("Compressor 12", "hi")).toBe("कंप्रेसर बारह");
  expect(spokenEquipment("Compressor 12", "hi", true)).toBe("कंप्रेसर बारह—अंक एक, दो");
  expect(spokenEquipment("Compressor 012", "hi")).toBe("Compressor शून्य एक दो");
  expect(spokenEquipment("MOTOR-012B", "hi", true)).toBe("MOTOR-शून्य एक दोB");
  expect(spokenQuantity("12", "hi")).toBe("बारह");
  expect(spokenQuantity("12", "hi", true)).toBe("बारह—अंक एक, दो");
  expect(spokenQuantity("24", "hi")).toBe("24");
});

test.each([
  ["en", "twelve"], ["mr", "बारा"], ["bn", "বারো"], ["ta", "பன்னிரண்டு"], ["te", "పన్నెండు"],
] as const)("whole-number equipment speech in %s preserves its explicit safety breakdown", (language, whole) => {
  expect(spokenEquipment("Compressor 12", language)).toContain(whole);
  expect(spokenEquipment("Compressor 12", language, true)).toContain(whole + "—");
});

test("the read-back text comes from the structured action", () => {
  expect(readbackText(act())).toBe("Hydraulic Press one four, hydraulic leak. Bearing six two zero five, quantity two. Haan?");
});

test("the fingerprint binds the action and the data version", () => {
  const base = fingerprint(act(2), "1");
  expect(fingerprint(act(2), "1")).toBe(base);
  expect(fingerprint(act(3), "1")).not.toBe(base);
  expect(fingerprint(act(2), "2")).not.toBe(base);
});

test("risk policy", () => {
  expect(tierFor("check_stock")).toBe(Tier.READ);
  expect(tierFor("report_breakdown")).toBe(Tier.WRITE);
  expect(tierFor("request_lockout")).toBe(Tier.CRITICAL);
  expect(tierFor("something_unknown")).toBe(Tier.CRITICAL);
  expect(tierFor("request_part", { maxQty: 20, quantities: [21] })).toBe(Tier.CRITICAL);
  expect(tierFor("request_part", { maxQty: 20, quantities: [20] })).toBe(Tier.WRITE);
});

test("the executor is idempotent", () => {
  const conn = freshDb();
  const ex = new Executor(conn);
  const r1 = ex.execute(act(), { idemKey: "k1", user: "raju", tier: Tier.WRITE });
  const r2 = ex.execute(act(), { idemKey: "k1", user: "raju", tier: Tier.WRITE });
  expect(r1.created).toBe(true);
  expect(r2.created).toBe(false);
  expect(r1.id).toBe(r2.id);
  expect(count(conn, "work_orders")).toBe(1);
  expect(count(conn, "part_requests")).toBe(1);
});

test("safety-critical goes to approvals, not work orders", () => {
  const conn = freshDb();
  const ex = new Executor(conn);
  const r = ex.execute(newAction("request_lockout", { machineId: "MCH-014", machineLabel: "Hydraulic Press 14" }),
    { idemKey: "k2", user: "raju", tier: Tier.CRITICAL });
  expect(r.kind).toBe("approval");
  expect(count(conn, "approvals")).toBe(1);
  expect(count(conn, "work_orders")).toBe(0);
});
