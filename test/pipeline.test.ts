import { expect, test } from "vitest";
import { bumpDataVersion, count } from "../src/db.js";
import { MockSecondListener, result } from "../src/secondListen.js";
import { now } from "../src/timing.js";
import { setup, silence, sleep } from "./helpers.js";

const BREAKDOWN = { machine: "press 14", issue: "hydraulic leak", parts: [{ part: "bearing 6205", quantity: 2 }] };

test("an empty machine registry asks for onboarding, not repeated speech or a second listen", async () => {
  const { conn, make } = setup();
  conn.exec("DELETE FROM aliases WHERE kind='machine'; DELETE FROM machines");
  bumpDataVersion(conn);
  const sl = new MockSecondListener();
  const { c, s } = make(sl);
  const out = await c.propose(s, "report_breakdown", { machine: "प्रेस चौदह", issue: "बंद हो गई है" });
  expect(out).toMatchObject({ status: "blocked", reason: "machine_data_missing" });
  expect(out.say).toContain("asset records");
  expect(sl.calls).toBe(0);
  expect(s.pending).toBeNull();
  expect(count(conn, "work_orders")).toBe(0);
});

test("a write needs the full read-back before the confirm counts", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(out.status).toBe("readback");
  expect(out.say).toBe("Hydraulic Press fourteen, hydraulic leak. Bearing six two zero five, quantity two. This raises a maintenance request. Haan?");
  // an early "haan", before the read-back finished playing, does nothing
  const early = await c.handleReply(s, "haan");
  expect(early.status).toBe("ignored_early");
  expect(count(conn, "work_orders")).toBe(0);
  c.onPlaybackDone(s);
  const done = await c.handleReply(s, "haan");
  expect(done.status).toBe("executed");
  expect(count(conn, "work_orders")).toBe(1);
  expect(count(conn, "part_requests")).toBe(1);
  // a second "haan" has nothing to confirm
  expect((await c.handleReply(s, "haan")).status).toBe("nothing_pending");
  expect(count(conn, "work_orders")).toBe(1);
});

test("a second-listen disagreement asks and writes nothing", async () => {
  const { conn, make } = setup();
  const wrong = new MockSecondListener({ fn: () => result({ machineId: "MCH-004", parts: [["BRG-6205", 2]], confidence: 0.9 }) });
  const { c, s } = make(wrong);
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(out.status).toBe("clarify");
  expect(out.say).toBe("Hydraulic Press fourteen or Hydraulic Press four?");
  expect(out.candidates).toEqual(["MCH-014", "MCH-004"]);
  expect(s.pending).toBeNull();
  expect(count(conn, "work_orders")).toBe(0);
});

for (const provider of ["local", "maintainx"] as const) test(`a machine vote split (${provider}) retains the fault and accepts an explicit new machine reply, never a majority guess`, async () => {
  const { conn, make } = setup();
  const listener = new MockSecondListener({ fn: () => result({ machineId: "MCH-004", parts: [["BRG-6205", 2]], confidence: .9 }) });
  const { c, s } = make(listener, provider === "maintainx" ? { cmmsProvider: "maintainx" } : {});
  expect(await c.propose(s, "report_breakdown", BREAKDOWN)).toMatchObject({ status: "clarify", reason: "vote_split" });
  expect(s.clarification).toMatchObject({ field: "machine", args: { issue: "hydraulic leak" } });
  expect((await c.handleReply(s, "haan")).status).not.toBe("executed");
  listener.opts.fn = hint => result({ machineId: hint.machineId, parts: hint.parts, confidence: .95 });
  s.addUtterance(silence());
  expect((await c.handleClarification(s, "press 14")).status).toBe("readback");
  expect(s.pending?.action.issue).toBe("hydraulic leak");
  expect(s.readbackPlayed).toBe(false);
  expect(count(conn, "work_orders")).toBe(0);
});
test("a second-listen service error is visible and cannot count as agreement", async () => {
  const { conn, make } = setup();
  const error = "Publisher model not found";
  const { c, s } = make(new MockSecondListener({ fn: () => result({ error }) }));
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(out).toMatchObject({ status: "readback", second_listen: "error", vote: "unverified" });
  expect(s.pending?.check).toBe("unverified");
  expect(await c.audit.forTurn(s.pending!.turnId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "readback", payload: expect.objectContaining({ second_listen: "error", vote: "unverified" }) }),
  ]));
  // An unverified hearing never counts as agreement, but the read-back names the machine, so "haan" confirms it.
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "haan")).status).toBe("executed");
  expect(count(conn, "work_orders")).toBe(1);
});

test("a second-listen part or quantity mismatch is caught", async () => {
  const { make } = setup();
  let { c, s } = make(new MockSecondListener({ fn: () => result({ machineId: "MCH-014", parts: [["BRG-6305", 2]] }) }));
  expect((await c.propose(s, "report_breakdown", BREAKDOWN)).status).toBe("clarify");
  ({ c, s } = make(new MockSecondListener({ fn: () => result({ machineId: "MCH-014", parts: [["BRG-6205", 12]] }) })));
  expect((await c.propose(s, "report_breakdown", BREAKDOWN)).status).toBe("clarify");
});

test("an interruption before the read-back ends invalidates it", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  await c.propose(s, "report_breakdown", BREAKDOWN);
  c.invalidate(s, "interrupted_during_readback");
  expect(s.pending).toBeNull();
  expect((await c.handleReply(s, "haan")).status).toBe("nothing_pending");
  expect(count(conn, "work_orders")).toBe(0);
});

test("an interruption after the read-back played is not an invalidation", async () => {
  const { make } = setup();
  const { c, s } = make();
  await c.propose(s, "report_breakdown", BREAKDOWN);
  c.onPlaybackDone(s);
  c.invalidate(s, "interrupted_during_readback"); // the worker is now answering, not interrupting
  expect(s.pending).not.toBeNull();
});

test("a correction drops the pending action and tells Live to redo it", async () => {
  const { make } = setup();
  const { c, s } = make();
  await c.propose(s, "report_breakdown", BREAKDOWN);
  c.onPlaybackDone(s);
  const out = await c.handleReply(s, "nahi press 4 hai");
  expect(out.status).toBe("correction");
  expect(out.instruction).toBeTruthy();
  expect(s.pending).toBeNull();
});

test("a new request supersedes the pending one", async () => {
  const { make } = setup();
  const { c, s } = make();
  await c.propose(s, "report_breakdown", BREAKDOWN);
  const fp1 = s.pending!.fingerprint;
  s.utterance = { pcm: silence(), task: null }; // the worker speaks again: a new utterance, a new clip
  await c.propose(s, "report_breakdown", { ...BREAKDOWN, machine: "press 4" });
  expect(s.pending!.fingerprint).not.toBe(fp1);
  expect(s.pending!.action.machineId).toBe("MCH-004");
});

test("reads skip the second listen and the read-back", async () => {
  const { make } = setup();
  const sl = new MockSecondListener();
  const { c, s } = make(sl);
  let out = await c.propose(s, "check_stock", { part: "bearing 6205" });
  expect(out.status).toBe("answer");
  expect(out.say).toContain("pieces available");
  out = await c.propose(s, "list_work_orders", { machine: "press 14" });
  expect(out.status).toBe("answer");
  expect(sl.calls).toBe(0);
  expect(s.pending).toBeNull();
});

test("a lockout becomes an approval request", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  const out = await c.propose(s, "request_lockout", { machine: "press 14" });
  expect(out.status).toBe("readback");
  expect(out.tier).toBe("safety_critical");
  expect(out.say).toContain("say the machine number");
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "haan")).status).toBe("unclear"); // "haan" alone is not enough for a lockout
  expect(count(conn, "approvals")).toBe(0);
  expect((await c.handleReply(s, "press fourteen")).status).toBe("approval_requested");
  expect(count(conn, "approvals")).toBe(1);
  expect(count(conn, "work_orders")).toBe(0);
});

test("a large quantity needs approval", async () => {
  const { make } = setup();
  const { c, s } = make();
  const out = await c.propose(s, "request_part", { part: "bearing 6205", quantity: 50 });
  expect(out.tier).toBe("safety_critical");
});

test("a duplicate part request is reported, not created", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  const req = { part: "bearing 6205", quantity: 2, machine: "press 14" };
  await c.propose(s, "request_part", req);
  c.onPlaybackDone(s);
  await c.handleReply(s, "haan");
  const out = await c.propose(s, "request_part", req);
  expect(out.status).toBe("duplicate");
  expect(count(conn, "part_requests")).toBe(1);
});

test("a data change before the confirm forces a re-read", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  await c.propose(s, "report_breakdown", BREAKDOWN);
  c.onPlaybackDone(s);
  bumpDataVersion(conn); // master data changed outside Chaukas
  const out = await c.handleReply(s, "haan");
  expect(out.status).toBe("readback_again");
  expect(count(conn, "work_orders")).toBe(0);
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "haan")).status).toBe("executed");
});

test("a second-listen timeout still reads back but is marked", async () => {
  const { make } = setup();
  const { c, s } = make(new MockSecondListener({ delayS: 0.5 }), { secondListenTimeoutS: 0.05 });
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  expect(out.status).toBe("readback");
  expect(out.second_listen).toBe("timeout");
});

test("unknown twice goes to a human and writes no record", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  const a = await c.propose(s, "report_breakdown", { machine: "zzz qqq", issue: "noise" });
  expect(a.status).toBe("unknown");
  const b = await c.propose(s, "report_breakdown", { machine: "zzz qqq", issue: "noise" });
  expect(b.status).toBe("pending_review");
  expect(count(conn, "work_orders")).toBe(0);
  expect(count(conn, "approvals")).toBe(1);
});

test("unclear replies eventually cancel", async () => {
  const { make } = setup();
  const { c, s } = make(undefined, { maxUnclearReplies: 2 });
  await c.propose(s, "report_breakdown", BREAKDOWN);
  c.onPlaybackDone(s);
  expect((await c.handleReply(s, "hmm")).status).toBe("unclear");
  expect((await c.handleReply(s, "hmm")).status).toBe("unclear");
  expect((await c.handleReply(s, "hmm")).status).toBe("cancelled");
  expect(s.pending).toBeNull();
});

test("a speculative second listen overlaps with Live", async () => {
  // A second listen started early only costs the time still left when the tool call arrives.
  const { make } = setup();
  const { c, s } = make(new MockSecondListener({ delayS: 0.4 }));
  s.utterance = { pcm: silence(), task: c.startSecondListen(silence(), { machineId: "MCH-014", parts: [["BRG-6205", 2]] }) };
  await sleep(300); // time Live spends before its tool call arrives
  const t = now();
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  const waited = now() - t;
  expect(out.status).toBe("readback");
  expect(out.second_listen).toBe("agrees");
  expect(waited).toBeLessThan(250); // would be ~400 ms if it had started only at the tool call
  expect((out.trace as { notes: Record<string, unknown> }).notes.second_listen_started).toBe("speculative");
});

test("the audit records the decision chain", async () => {
  const { make } = setup();
  const { c, s } = make();
  const out = await c.propose(s, "report_breakdown", BREAKDOWN);
  c.onPlaybackDone(s);
  await c.handleReply(s, "haan");
  const turnId = (out.trace as { turn_id: string }).turn_id;
  const rows = await c.audit.forTurn(turnId);
  const kinds = rows.map((r) => r.kind);
  expect(kinds.slice(0, 2)).toEqual(["readback", "readback_played"]);
  expect(kinds).toContain("reply");
  expect(kinds).toContain("executed");
  const rb = rows[0].payload as Record<string, unknown>;
  expect(rb.second_listen).toBe("agrees");
  expect(rb.tier).toBe("write_reversible");
  expect(rb.fingerprint).toBeTruthy();
});
