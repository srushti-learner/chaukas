/** The local demo's audit trail: rows mirrored once each to JSONL and rendered turn by turn. No model calls. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditTrail, formatTimeline, parseAuditTrail } from "../scripts/auditTrail.js";
import { Audit } from "../src/audit.js";
import { connect } from "../src/db.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function trail() {
  const dir = mkdtempSync(path.join(tmpdir(), "chaukas-audit-"));
  dirs.push(dir);
  const conn = connect(":memory:");
  return { conn, audit: new Audit(conn), trail: new AuditTrail(conn, path.join(dir, "nested", "trail.jsonl")) };
}

describe("AuditTrail", () => {
  it("mirrors each audit row exactly once, across flushes, with its payload decoded", async () => {
    const { conn, audit, trail: mirror } = trail();
    try {
      await audit.log("turn-1", "dialogue_act", { act: "correction", route: "user_reply" });
      expect(mirror.flush()).toBe(1);
      expect(mirror.flush()).toBe(0);
      await audit.log("turn-1", "voice_plan_validation", { failure: "A request quote must preserve this entire worker turn." });
      await audit.log("turn-2", "reply", { text: "हाँ", act: "confirm" });
      expect(mirror.flush()).toBe(2);

      const entries = parseAuditTrail(readFileSync(mirror.file, "utf8"));
      expect(entries.map(entry => [entry.turn_id, entry.kind])).toEqual([
        ["turn-1", "dialogue_act"], ["turn-1", "voice_plan_validation"], ["turn-2", "reply"]]);
      expect(entries[2].payload).toEqual({ text: "हाँ", act: "confirm" });
    } finally { conn.close(); }
  });

  it("stop() writes rows logged after the last interval tick", async () => {
    const { conn, audit, trail: mirror } = trail();
    try {
      mirror.start(60_000);
      await audit.log("turn-1", "reply", { text: "हाँ" });
      mirror.stop();
      expect(parseAuditTrail(readFileSync(mirror.file, "utf8"))).toHaveLength(1);
    } finally { conn.close(); }
  });
});

describe("formatTimeline", () => {
  const entries = parseAuditTrail([
    JSON.stringify({ id: 1, ts: 1, turn_id: "a", kind: "dialogue_act", payload: { act: "describe_fault" } }),
    JSON.stringify({ id: 2, ts: 2, turn_id: "b", kind: "voice_plan_validation", payload: { failure: "entire worker turn" } }),
    JSON.stringify({ id: 3, ts: 3, turn_id: "b", kind: "voice_plan_repair", payload: { attempt: 1 } }),
    "{\"id\": 4, \"ts\": 4, \"turn_id\": \"c\", \"ki", // a line still being written
  ].join("\n"));
  const clock = (ts: number) => `t${ts}`;

  it("groups by turn, counts and flags problems, and skips a partial line", () => {
    const text = formatTimeline(entries, { clock });
    expect(text).toContain("── turn a · t1 · 1 rows");
    expect(text).toContain("── turn b · t2 · 2 rows · 2 problems");
    expect(text).toMatch(/^! t2 {2}voice_plan_validation/mu);
    expect(text).toMatch(/^ {2}t1 {2}dialogue_act/mu);
    expect(text).not.toContain("turn c");
  });

  it("selects the last N turns or one turn, and truncates long payloads unless full", () => {
    expect(formatTimeline(entries, { clock, last: 1 })).not.toContain("turn a");
    expect(formatTimeline(entries, { clock, turn: "a" })).not.toContain("turn b");
    const long = [{ id: 1, ts: 1, turn_id: "x", kind: "reply", payload: { text: "क".repeat(400) } }];
    expect(formatTimeline(long, { clock })).toContain("...");
    expect(formatTimeline(long, { clock, full: true })).not.toContain("...");
    expect(formatTimeline([], {})).toMatch(/No audit rows yet/u);
  });
});
