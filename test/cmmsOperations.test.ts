import { expect, test, vi } from "vitest";
import { connect } from "../src/db.js";
import { MaintainXClient, MaintainXExecutor, syncMaintainX } from "../src/maintainx.js";
import { CMMS_WRITES, exactCmmsId, recordSpeech, scheduleDate, effectText, type EffectRequest, type CmmsView } from "../src/cmmsOperations.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { AliasIndex } from "../src/resolve.js";
import { defaultConfig } from "../src/config.js";
import { Tier } from "../src/risk.js";
import { MockSecondListener, result } from "../src/secondListen.js";
import { renderOperationalReply } from "../src/operationalReply.js";
import { receipt } from "../src/workStatus.js";
import { pcm } from "./helpers.js";
import { acousticEvidence } from "../src/acoustic.js";
import { spokenWorkOrderId, spokenDigits, readbackSteps, challengeFor, sha256Hex } from "../src/readback.js";
import { cmmsReadSpeechMatches } from "../src/cmmsSpeech.js";
import { LiveBridge } from "../src/liveBridge.js";
import { LiveServerMessage } from "@google/genai";

const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const page = (key: string, values: unknown[]) => ({ [key]: values, nextCursor: null });

test("independent executors atomically claim a ticket before external dispatch", async () => {
  const f = await fixture();
  const other = new MaintainXExecutor(f.db, f.client, 55, 77, true);
  const firstAction = await f.executor.prepareNote(123, "Synthetic first observation.");
  const secondAction = await other.prepareNote(123, "Synthetic second observation.");
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const original = f.fetcher.getMockImplementation()!;
  f.fetcher.mockImplementation(async (input, init) => {
    if (init?.method === "POST") { entered(); await gate; }
    return original(input, init);
  });
  const pending = f.executor.execute(firstAction, f.opts);
  try {
    await started;
    await expect(other.execute(secondAction, { ...f.opts, idemKey: "other-process" })).rejects.toThrow(/unresolved/);
    expect(f.writes).toHaveLength(0);
    release();
    expect(await pending).toMatchObject({ ok: true, created: true });
    expect(f.writes).toHaveLength(1);
  } finally { release(); await pending; f.db.close(); }
});

test("an unknown schedule holds every affected asset across executor restart and never replays", async () => {
  const f = await fixture();
  const action = await f.executor.prepareEffect({ operation: "update_pm_schedule", id: 89, locationId: 77, value: "2028-12-01" });
  expect(effectText(action.effect!, true)).toContain("This changes future scheduling, not inspection completion or engineer approval.");
  expect(effectText(action.effect!, true)).not.toContain("future demo scheduling");
  f.mode.noApply = true;
  const outcome = await f.executor.execute(action, { ...f.opts, idemKey: "schedule-unknown" });
  expect(outcome).toMatchObject({ ok: false, kind: "unknown" });
  const restarted = new MaintainXExecutor(f.db, f.client, 55, 77, true);
  const note = await restarted.prepareNote(123, "Synthetic different operation on the shared asset.");
  await expect(restarted.execute(note, { ...f.opts, idemKey: "new-note" })).rejects.toThrow(/unresolved/);
  expect(await restarted.execute(action, { ...f.opts, idemKey: "schedule-unknown" })).toMatchObject({ kind: "unknown" });
  expect(f.writes).toHaveLength(1);
  expect(f.db.prepare("SELECT COUNT(*) n FROM cmms_resource_claims").get()?.n).toBe(2);
  f.db.close();
});

async function fixture() {
  const db = connect();
  const asset = { id: 12, name: "Compressor 12", locationId: 77, description: "Synthetic only" };
  const part = { id: 25, name: "Bearing 6205", inStockQuantity: 8, description: "Synthetic only", partTypes: [] as string[], locations: [
    { locationId: 77, availableQuantity: 0, minimumQuantity: 5, area: "R1/BIN-01", committedQuantities: { reserved: 0, kitted: 0, staged: 0 } },
    { locationId: 88, availableQuantity: 999, area: "OTHER", committedQuantities: { reserved: 0, kitted: 0, staged: 0 } },
  ] };
  const ticket = { id: 123, organizationId: 55, locationId: 77, assetId: 12, status: "OPEN", priority: "HIGH",
    title: "Synthetic ticket", updatedAt: "2026-11-30T00:00:00Z",
    assigneeIds: [] as number[], teamIds: [] as number[], partStatus: "ASSIGNED",
    parts: [] as { id: number; name: string; quantityUsed: number; locationId: number }[],
    procedure: { id: 9, title: "Software-only checklist", fields: [{ id: 1, label: "Fictional label", type: "TEXT", required: false, value: { text: null } }] },
    partsAvailability: "PARTS_AVAILABLE" as string | null };
  const comments: { id: number; content: string }[] = [];
  const writes: unknown[] = [];
  const mode = { lost: false, hidden: false, reject: false, readReject: false, removed: false, noApply: false, stockMismatch: false };
  const plan = { id: 89, organizationId: 55, name: "Synthetic annual schedule", assets: [{ assetId: 12 }],
    recurrence: { type: "YEARLY", interval: 1 }, triggerType: "CALENDAR", startDate: "2027-12-01T00:00:00.000Z",
    archivedAt: null, planningHorizon: 1, nextWorkOrderGenerationAt: "2027-11-30T00:00:00.000Z",
    nextScheduledWorkOrderDueDate: "2027-12-01T00:00:00.000Z", updatedAt: "2026-11-30T00:00:00Z" };
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.replace("/v1", "");
    if (path === "/organizations") return response(page("organizations", [{ id: 55 }]));
    if (path === "/locations") return response(page("locations", [{ id: 77, organizationId: 55 }]));
    if (path === "/assets") return response(page("assets", [asset]));
    if (path === "/parts") return response(page("parts", [part]));
    if (path === "/assets/12") return response({ asset });
    if (path === "/parts/25") return response({ part });
    if (path === "/maintenanceplans/89" && init?.method === "PATCH") {
      writes.push(JSON.parse(String(init.body)));
      if (mode.reject) return response({}, 403);
      if (!mode.noApply) {
        plan.startDate = JSON.parse(String(init.body)).startDate;
        plan.nextScheduledWorkOrderDueDate = plan.startDate;
        plan.nextWorkOrderGenerationAt = plan.startDate;
        plan.updatedAt = "2026-11-30T00:01:00Z";
      }
      if (mode.lost) throw new Error("transport");
      return response({ maintenancePlan: plan });
    }
    if (path === "/maintenanceplans/89") return mode.readReject && writes.length ? response({}, 403) : response({ maintenancePlan: plan });
    if (path === "/workorders/123/partStatus" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)); writes.push(body);
      if (mode.reject) return response({}, 403);
      if (!mode.noApply) {
        const quantity = ticket.parts[0].quantityUsed, wasReserved = ticket.partStatus === "RESERVED";
        ticket.partStatus = body.partStatus;
        if (body.partStatus === "ISSUED") Reflect.deleteProperty(ticket, "partsAvailability");
        if (!mode.stockMismatch) {
          if (body.partStatus === "ISSUED") {
            part.locations[0].availableQuantity -= quantity; part.inStockQuantity -= quantity;
          }
          part.locations[0].committedQuantities.reserved += body.partStatus === "RESERVED" ? quantity : wasReserved ? -quantity : 0;
        }
      }
      if (mode.lost) throw new Error("transport");
      return response({ workOrder: ticket });
    }
    if ((path === "/workorders/123" || path === "/workorders/123/status") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      if (mode.reject) return response({}, 403);
      if (body.status) ticket.status = body.status;
      if (body.priority) ticket.priority = body.priority;
      if (body.assignees) ticket.assigneeIds = body.assignees.map((u: { id: number }) => u.id);
      ticket.updatedAt = "2026-11-30T00:01:00Z";
      if (mode.lost) throw new Error("transport");
      return response({ workOrder: ticket });
    }
    if (path === "/workorders/123") return mode.readReject && writes.length ? response({}, 403) : response({ workOrder: ticket });
    if (path === "/workorders/123/comments" && init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      expect(url.searchParams.get("skipWebhook")).toBe("true");
      if (mode.reject) return response({}, 403);
      comments.push({ id: 456, content: JSON.parse(String(init.body)).content });
      if (mode.lost) throw new Error("transport with secret");
      return response({ id: 456 });
    }
    if (path === "/workorders/123/comments") {
      if (mode.readReject && writes.length) return response({}, 403);
      return response(page("comments", mode.hidden ? [] : comments));
    }
    if (path === "/workorders") {
      expect(url.searchParams.get("locations")).toBe("77");
      expect(url.searchParams.get("assets")).toBe("12");
      return response(page("workOrders", [{ ...ticket, asset: { id: 12 } }]));
    }
    if (path === "/users") return response(page("users", [
      { id: 7, firstName: "Synthetic", lastName: "Member", role: "MEMBER", createdAt: "date", lastVisitedAt: "date", email: "private@example.test", phoneNumber: "private" },
      { id: 8, firstName: "NeverVisited", role: "MEMBER", createdAt: "date", lastVisitedAt: null },
    ]));
    if (path === "/users/7") return response({ user: { id: 7, removedFromOrganization: mode.removed } });
    if (path === "/maintenanceplans") return response(page("maintenancePlans", [plan]));
    throw new Error(`Unexpected request ${path}`);
  });
  const client = new MaintainXClient({ apiKey: "test", organizationId: 55, fetch: fetcher });
  const executor = new MaintainXExecutor(db, client, 55, 77, true);
  await syncMaintainX(db, client, 55, 77, true);
  const listener = new MockSecondListener({ fn: () => result({ machineId: "MX-A-12", confidence: .99, intent: "add_ticket_note",
    transcript: "Append a note to ticket one two three: Synthetic observation only." }) });
  const gateway = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), db, AliasIndex.fromDb(db), listener, undefined, undefined, executor);
  const opts = { idemKey: "note-request", user: "local-pilot", tier: Tier.WRITE };
  return { db, asset, part, ticket, plan, comments, writes, mode, fetcher, client, executor, listener, gateway, opts };
}
const noteArgs = { operation: "add_ticket_note", ticket_id: "123", note: "Synthetic observation only." };
const capture = () => {
  const buffer = pcm(1, .2);
  return { pcm: buffer, task: null, lastSeq: 5, quality: acousticEvidence(buffer) };
};

test("exact record IDs never fuzzy-normalize arbitrary words or confuse model numbers", () => {
  for (const id of ["00123", "-123", "12.3", "1e3", "123suffix", "9007199254740992", 123]) expect(exactCmmsId(id)).toBeNull();
  expect(exactCmmsId("123")).toBe(123);
  expect(recordSpeech("Ticket one two three")).toBe("ticket 123");
  expect(recordSpeech("टिकट एक दो तीन")).toBe("टिकट 123");
  expect(recordSpeech("Ticket twelve")).toBe("ticket twelve");
});

test("all scoped read categories produce fresh structured results and keep unknown stock explicit", async () => {
  const f = await fixture();
  for (const operation of ["asset_details", "asset_history", "find_tickets", "ticket_details", "part_storage", "technicians", "pm_schedules", "checklist"] as const) {
    const out = await f.gateway.propose(new Session(), "read_cmms", { operation, machine: "Compressor 12", part: "Bearing 6205", ticket_id: "123" });
    expect(out).toMatchObject({ status: "answer", operation: { kind: operation === "ticket_details" ? "record_read" : "cmms" } });
  }
  const storage = await f.executor.cmmsRead({ operation: "part_storage", partId: "MX-P-25" });
  expect(storage.headline).toContain("available 0");
  expect(storage.headline).toContain("R1/BIN-01");
  expect(JSON.stringify(storage)).not.toContain("999");
  f.part.locations[0].availableQuantity = -1;
  await expect(f.executor.cmmsRead({ operation: "part_storage", partId: "MX-P-25" })).rejects.toMatchObject({ code: "invalid_stock" });
  expect(f.writes).toHaveLength(0);
  f.db.close();
});

test("read filters use published parameters and do not silently accept foreign ticket scope", async () => {
  const f = await fixture();
  await f.executor.cmmsRead({ operation: "find_tickets", machineId: "MX-A-12", status: "OPEN", priority: "HIGH" });
  expect(String(f.fetcher.mock.calls.at(-1)?.[0])).toContain("statuses=OPEN");
  expect(String(f.fetcher.mock.calls.at(-1)?.[0])).toContain("priorities=HIGH");
  await expect(f.executor.cmmsRead({ operation: "find_tickets", machineId: "MX-A-12", status: "UNKNOWN" })).rejects.toMatchObject({ code: "invalid_status_filter" });
  f.ticket.organizationId = 999;
  await expect(f.executor.cmmsRead({ operation: "ticket_details", ticketId: 123 })).rejects.toMatchObject({ code: "ticket_scope_mismatch" });
  f.db.close();
});

test("roster avoids personal contact fields, never asserts site identity or assignment authority", async () => {
  const f = await fixture();
  const view = await f.executor.cmmsRead({ operation: "technicians" });
  expect(view.rows).toHaveLength(1);
  expect(view.rows[0].value).toContain("site membership is not asserted");
  expect(JSON.stringify(view)).not.toContain("private");
  expect(view.fields[0].value).toContain("not authenticated");
  f.db.close();
});

test("unavailable mutation semantics are explicit at the voice tool boundary without vendor writes", async () => {
  const f = await fixture();
  for (const operation of CMMS_WRITES.filter(op => ["update_checklist", "request_parts"].includes(op))) {
    const s = new Session();
    const out = await f.gateway.propose(s, "manage_cmms", { operation, ticket_id: "123" });
    expect(out).toMatchObject({ status: "blocked", reason: operation });
    expect(out.say.length).toBeGreaterThan(50);
    expect(s.pending).toBeNull();
  }
  expect(f.writes).toHaveLength(0);
  f.db.close();
});

test("note requires independent explicit intent, exact ticket and literal complete note before readback", async () => {
  const f = await fixture();
  for (const evidence of [
    result({ machineId: "MX-A-12", confidence: .99, intent: "add_ticket_note", transcript: "Append note to ticket 124: Synthetic observation only." }),
    result({ machineId: "MX-A-12", confidence: .99, intent: "none", transcript: "Do not append note to ticket 123: Synthetic observation only." }),
    result({ machineId: "MX-A-12", confidence: .99, intent: "add_ticket_note", transcript: "Append note to ticket 123: Different note." }),
    result({ error: "provider unavailable" }),
  ]) {
    f.listener.opts.fn = () => evidence;
    const s = new Session({ utterance: capture() });
    expect(await f.gateway.propose(s, "manage_cmms", noteArgs)).toMatchObject({ status: "blocked", reason: "note_speech_unverified" });
    expect(s.pending).toBeNull();
  }
  expect(f.writes).toHaveLength(0);
  f.db.close();
});

test("full note readback, exact fresh ticket repeat and distinct verified receipt append once", async () => {
  const f = await fixture();
  const s = new Session({ utterance: capture() }); s.requireAudioEvidence = true;
  const proposal = await f.gateway.propose(s, "manage_cmms", noteArgs);
  expect(proposal.status).toBe("readback");
  expect(proposal.say).toContain(noteArgs.note);
  expect(proposal.say).toContain("one two three");
  f.listener.opts.fn = () => result({ transcript: "one two three", confidence: .99 });
  s.utterance = capture();
  const source = { text: "one two three", clipSeq: 5, isCurrent: () => true };
  expect((await f.gateway.handleReply(s, "one two three", undefined, source)).status).toBe("ignored_early");
  f.gateway.onPlaybackDone(s);
  s.utterance = capture();
  const out = await f.gateway.handleReply(s, "one two three", undefined, source);
  expect(out).toMatchObject({ status: "executed", result: { kind: "note", id: 456, ticketId: 123, created: true } });
  expect(f.writes).toHaveLength(1);
  const card = receipt({ requestId: "r", turnId: "t", action: "user_reply", started: 0, stage: "success", pinned: false }, out);
  expect(card).toMatchObject({ kind: "note", state: "confirmed", record_id: 456, ticket_id: 123 });
  expect(f.comments[0].content).toContain("not independently authenticated");
  expect(f.db.prepare("SELECT state FROM cmms_operations").get()).toMatchObject({ state: "verified" });
  const action = await f.executor.prepareNote(123, noteArgs.note);
  expect(await f.executor.execute(action, { ...f.opts, idemKey: "different-session" })).toMatchObject({ kind: "note", created: false, id: 456 });
  expect(f.writes).toHaveLength(1);
  f.db.close();
});

test.each(["no", "do not add ticket 123", "one two four", "ticket twelve", "what did you hear"])(
  "note confirmation does not submit for %s", async text => {
    const f = await fixture();
    const s = new Session({ utterance: capture() });
    expect((await f.gateway.propose(s, "manage_cmms", noteArgs)).status).toBe("readback");
    f.gateway.onPlaybackDone(s);
    await f.gateway.handleReply(s, text);
    expect(f.writes).toHaveLength(0);
    f.db.close();
  });

test("native-source changes, negation, provider failure and stale remote state never append", async () => {
  for (const failure of ["source", "negation", "provider", "stale"]) {
    const f = await fixture();
    const s = new Session({ utterance: capture() }); s.requireAudioEvidence = true;
    expect((await f.gateway.propose(s, "manage_cmms", noteArgs)).status).toBe("readback");
    f.gateway.onPlaybackDone(s);
    s.utterance = capture();
    f.listener.opts.fn = () => failure === "provider" ? result({ error: "429" })
      : result({ transcript: failure === "negation" ? "do not add ticket one two three" : "one two three", confidence: .99 });
    if (failure === "stale") f.ticket.updatedAt = "2026-11-30T01:00:00Z";
    const out = await f.gateway.handleReply(s, "one two three", undefined,
      { text: "one two three", clipSeq: 5, isCurrent: () => failure !== "source" });
    expect(out.status).not.toBe("executed");
    expect(f.writes).toHaveLength(0);
    f.db.close();
  }
});

test("lost note POST response reconciles by exact content and never repeats the mutation", async () => {
  const f = await fixture(); f.mode.lost = true;
  const action = await f.executor.prepareNote(123, noteArgs.note);
  expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: true, kind: "note", id: 456 });
  expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: true, created: false });
  expect(f.writes).toHaveLength(1);
  f.db.close();
});

test("unknown notes survive restart, block paraphrased retries and reconcile without POST replay", async () => {
  const f = await fixture(); f.mode.lost = true; f.mode.hidden = true;
  const action = await f.executor.prepareNote(123, noteArgs.note);
  expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: false, kind: "unknown" });
  const restarted = new MaintainXExecutor(f.db, f.client, 55, 77, true);
  expect(await restarted.execute(action, f.opts)).toMatchObject({ ok: false, kind: "unknown" });
  const other = await f.executor.prepareNote(123, "Other note");
  await expect(restarted.execute(other, { ...f.opts, idemKey: "other" })).rejects.toMatchObject({ code: "earlier_note_unresolved" });
  f.mode.hidden = false;
  expect(await restarted.execute(action, f.opts)).toMatchObject({ ok: true, created: false, kind: "note" });
  expect(f.writes).toHaveLength(1);
  f.db.close();
});

test("explicit POST rejection stays failed; post-dispatch GET rejection stays unknown", async () => {
  for (const afterPost of [false, true]) {
    const f = await fixture(); f.mode.reject = !afterPost; f.mode.readReject = afterPost;
    const action = await f.executor.prepareNote(123, noteArgs.note);
    expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: false, kind: afterPost ? "unknown" : "error" });
    expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: false, kind: afterPost ? "unknown" : "error" });
    expect(f.writes).toHaveLength(1);
    f.db.close();
  }
});

test("note and CMMS templates retain ID, original note, storage and all six supported reply languages", async () => {
  const f = await fixture();
  const action = await f.executor.prepareNote(123, "केवल कृत्रिम परीक्षण");
  for (const language of ["hi", "mr"] as const) {
    const text = renderOperationalReply({ kind: "readback", action, step: 0,
      challenge: { kind: "record", expect: "123", prompt: "ticket ID", step: 0 }, confirmWord: "haan" }, language);
    expect(text).toContain(action.note!.note);
  }
  const view = await f.executor.cmmsRead({ operation: "part_storage", partId: "MX-P-25" });
  for (const language of ["en", "hi", "mr", "bn", "ta", "te"] as const) {
    expect(renderOperationalReply(view, language)).toContain("R");
  }
  f.db.close();
});

test.each([
  ["set_ticket_status", "IN_PROGRESS", "Change ticket one two three to in progress"],
  ["set_ticket_priority", "LOW", "Change ticket one two three priority to low"],
  ["assign_technician", "7", "Assign user seven to ticket one two three"],
] as const)("guarded %s performs one minimal PATCH and reconciles without replay", async (operation, value, spoken) => {
  const f = await fixture();
  f.listener.opts.fn = () => result({ intent: operation, transcript: spoken, machineId: "MX-A-12", confidence: .99 });
  const s = new Session({ utterance: capture() }); s.requireAudioEvidence = true;
  const out = await f.gateway.propose(s, "manage_cmms", { operation, ticket_id: "123", value, technician_id: value });
  expect(out.status).toBe("readback");
  expect(out.say).toContain(operation === "assign_technician" ? "Synthetic Member" : value);
  if (operation === "assign_technician") expect(out.say).toContain("complete user assignee list");
  const action = s.pending!.action;
  f.gateway.onPlaybackDone(s);
  f.listener.opts.fn = () => result({ transcript: "one two three", confidence: .99 });
  s.utterance = capture();
  const completed = await f.gateway.handleReply(s, "one two three", undefined,
    { text: "one two three", clipSeq: 5, isCurrent: () => true });
  expect(completed).toMatchObject({ status: "executed", result: { kind: "ticket_update", id: 123 } });
  expect(f.writes).toEqual([operation === "assign_technician" ? { assignees: [{ type: "USER", id: 7 }] }
    : operation === "set_ticket_status" ? { status: value } : { priority: value }]);
  // A repeated exact idempotency key reconciles even though updatedAt now differs.
  const marker = f.db.prepare("SELECT request_id FROM cmms_operations").get()!;
  expect(await f.executor.execute(action, { ...f.opts, idemKey: String(marker.request_id) })).toMatchObject({ ok: true, kind: "ticket_update" });
  expect(f.writes).toHaveLength(1);
  f.db.close();
});

test("terminal status, stale field/roster, removed members and team replacement never PATCH", async () => {
  const f = await fixture();
  for (const value of ["DONE", "CANCELED"]) {
    await expect(f.executor.prepareEdit("set_ticket_status", 123, value)).rejects.toMatchObject({ code: "terminal_status_requires_approval_and_parts_review" });
  }
  const edit = await f.executor.prepareEdit("set_ticket_priority", 123, "LOW");
  f.ticket.priority = "MEDIUM";
  await expect(f.executor.execute(edit, f.opts)).rejects.toMatchObject({ code: "ticket_changed_repropose" });
  f.mode.removed = true;
  await expect(f.executor.prepareEdit("assign_technician", 123, "7")).rejects.toMatchObject({ code: "assignee_not_active_assignable" });
  f.mode.removed = false; f.ticket.teamIds = [99];
  await expect(f.executor.prepareEdit("assign_technician", 123, "7")).rejects.toMatchObject({ code: "team_assignment_requires_authorised_workflow" });
  expect(f.writes).toHaveLength(0);
  f.db.close();
});

test("field updates serialize local confirmations and reconcile a lost PATCH response", async () => {
  const f = await fixture(); f.mode.lost = true;
  const action = await f.executor.prepareEdit("set_ticket_status", 123, "ON_HOLD");
  const [first, second] = await Promise.all([f.executor.execute(action, f.opts), f.executor.execute(action, f.opts)]);
  expect(first).toMatchObject({ ok: true, kind: "ticket_update" });
  expect(second).toMatchObject({ ok: true, kind: "ticket_update" });
  expect(f.writes).toHaveLength(1);
  f.db.close();
});

test("malformed field action cannot fall through to breakdown creation", async () => {
  const f = await fixture();
  await expect(f.executor.execute({ name: "set_ticket_status", machineId: "MX-A-12", machineLabel: "Compressor 12",
    issue: "Synthetic only", parts: [] }, f.opts)).rejects.toMatchObject({ code: "invalid_edit_action" });
  expect(f.writes).toHaveLength(0);
  f.db.close();
});

async function effectFixture() {
  const f = await fixture();
  f.part.name = "Demo Bearing 6205";
  f.part.locations.splice(1);
  f.part.locations[0].availableQuantity = 8;
  f.ticket.parts = [{ id: 25, name: f.part.name, quantityUsed: 2, locationId: 77 }];
  f.db.prepare("UPDATE cmms_entities SET name=? WHERE kind='part'").run(f.part.name);
  f.db.prepare("UPDATE parts SET name=? WHERE id='MX-P-25'").run(f.part.name);
  return f;
}
const inventoryRequest = (operation: "reserve_parts" | "consume_parts" = "reserve_parts"): EffectRequest =>
  ({ operation, id: 123, locationId: 77, allParts: true, parts: [{ id: 25, quantity: 2 }] });
const pmRequest = (): EffectRequest => ({ operation: "update_pm_schedule", id: 89, locationId: 77, value: "2099-12-03" });
const effectArgs = (request: EffectRequest) => ({ operation: request.operation, ticket_id: String(request.id),
  schedule_id: String(request.id), location_id: String(request.locationId), value: request.value,
  all_parts: request.allParts, parts: request.parts?.map(p => ({ part_id: String(p.id), quantity: p.quantity })) });
function hearEffect(f: Awaited<ReturnType<typeof fixture>>, request: EffectRequest) {
  f.listener.opts.fn = () => result({ intent: request.operation, confidence: .99, machineId: "MX-A-12",
    transcript: request.operation === "update_pm_schedule"
      ? "Update schedule 89 first due date to 2099-12-03 at midnight UTC for Compressor 12 at location 77."
      : `${request.operation === "reserve_parts" ? "Reserve" : "Issue"} all parts on ticket 123 at location 77, part 25 quantity 2 for Compressor 12.`,
    parts: request.operation === "update_pm_schedule" ? [] : [["MX-P-25", 2]] });
}

test.each(["update_pm_schedule", "reserve_parts", "consume_parts"] as const)(
  "%s is typed, fully read back, playback/source confirmed and postcondition verified once", async operation => {
    const f = await effectFixture(), request = operation === "update_pm_schedule" ? pmRequest() : inventoryRequest(operation);
    hearEffect(f, request);
    const s = new Session({ utterance: capture() }); s.requireAudioEvidence = true;
    const proposal = await f.gateway.propose(s, "manage_cmms", effectArgs(request));
    expect(proposal.status).toBe("readback");
    const action = s.pending!.action;
    expect(action.effect?.operation).toBe(operation);
    expect(proposal.say).toContain(operation === "update_pm_schedule" ? "First due date" : "ALL attached parts");
    expect(proposal.say).toContain(operation === "update_pm_schedule" ? "UTC" : "quantity two");
    expect(f.gateway.card(s)?.lines.some(l => l.label === (operation === "update_pm_schedule" ? "Schedule ID" : "Ticket ID"))).toBe(true);
    const confirmation = operation === "update_pm_schedule" ? "eight nine" : "one two three";
    f.listener.opts.fn = () => result({ transcript: confirmation, confidence: .99 });
    s.utterance = capture();
    const source = { text: confirmation, clipSeq: 5, isCurrent: () => true };
    expect((await f.gateway.handleReply(s, confirmation, undefined, source)).status).toBe("ignored_early");
    f.gateway.onPlaybackDone(s);
    s.utterance = capture();
    const out = await f.gateway.handleReply(s, confirmation, undefined, source);
    expect(out).toMatchObject({ status: "executed", result: { ok: true, kind: operation === "update_pm_schedule" ? "schedule_update" : "inventory_update" } });
    expect(f.writes).toEqual([operation === "update_pm_schedule" ? { startDate: "2099-12-03T00:00:00.000Z" }
      : { partStatus: operation === "reserve_parts" ? "RESERVED" : "ISSUED" }]);
    const entry = f.db.prepare("SELECT marker,request_id FROM cmms_operations").get()!;
    expect(await f.executor.execute(action, { ...f.opts, idemKey: String(entry.request_id) })).toMatchObject({ ok: true });
    expect(await f.executor.reconcileOperation(String(entry.marker))).toMatchObject({ ok: true });
    expect(f.writes).toHaveLength(1);
    const card = receipt({ requestId: "r", turnId: "t", action: "user_reply", started: 0, stage: "success", pinned: false }, out);
    expect(card).toMatchObject({ kind: operation === "update_pm_schedule" ? "schedule_update" : "inventory_update", state: "confirmed" });
    f.db.close();
  });

test.each(["09:00 UTC", "10:00 UTC", "09:00 IST"])("non-midnight PM voice intent verifies the exact UTC clock: %s", async clock => {
  const f = await effectFixture(), request = { ...pmRequest(), value: "2099-12-03T09:00:00.000Z" };
  try {
    f.plan.startDate = "2027-12-01T09:00:00.000Z";
    hearEffect(f, request);
    const heard = f.listener.opts.fn!({});
    heard.transcript = heard.transcript!.replace("midnight UTC", clock);
    f.listener.opts.fn = () => heard;
    const s = new Session({ utterance: capture() }); s.requireAudioEvidence = true;
    const proposal = await f.gateway.propose(s, "manage_cmms", effectArgs(request));
    if (clock !== "09:00 UTC") {
      expect(proposal).toMatchObject({ status: "blocked", reason: "effect_speech_unverified" });
      expect(f.writes).toHaveLength(0); return;
    }
    expect(proposal.status).toBe("readback");
    expect(proposal.say).toContain("nine hours zero minutes zero seconds UTC");
    expect(s.pending!.action.effect).toMatchObject({ before: "2027-12-01T09:00:00.000Z", after: request.value });
    f.listener.opts.fn = () => result({ transcript: "eight nine", confidence: .99 });
    f.gateway.onPlaybackDone(s); s.utterance = capture();
    expect(await f.gateway.handleReply(s, "eight nine", undefined, { text: "eight nine", clipSeq: 5, isCurrent: () => true }))
      .toMatchObject({ status: "executed", result: { ok: true, kind: "schedule_update" } });
    expect(f.writes).toEqual([{ startDate: request.value }]);
  } finally { f.db.close(); }
});

test.each(["2027-12-02T09:00:00", "2027-12-02T09:00:00+05:30", "2099-02-30T09:00:00.000Z", "2099-12-02T25:00:00.000Z"])(
  "PM rejects ambiguous or invalid timestamp %s without a vendor mutation", async value => {
    const f = await fixture();
    try {
      await expect(f.executor.prepareEffect({ ...pmRequest(), value })).rejects.toBeInstanceOf(Error);
      expect(f.writes).toHaveLength(0);
    } finally { f.db.close(); }
  });

test("issuing a reserved full set consumes stock without subtracting availability twice", async () => {
  const f = await effectFixture();
  f.ticket.partStatus = "RESERVED";
  f.part.locations[0].availableQuantity = 8;
  f.part.locations[0].committedQuantities.reserved = 2;
  const action = await f.executor.prepareEffect(inventoryRequest("consume_parts"));
  expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: true, kind: "inventory_update" });
  expect(f.part.inStockQuantity).toBe(6);
  expect(f.part.locations[0]).toMatchObject({ availableQuantity: 6, committedQuantities: { reserved: 0 } });
  f.db.close();
});

async function issuedReservationFixture(beforeAvailability = "PARTS_AVAILABLE") {
  const f = await effectFixture();
  f.ticket.partStatus = "RESERVED"; f.ticket.partsAvailability = beforeAvailability;
  f.ticket.parts[0].quantityUsed = 1;
  f.part.inStockQuantity = f.part.locations[0].availableQuantity = 24;
  f.part.locations[0].committedQuantities.reserved = 1;
  const action = await f.executor.prepareEffect({ ...inventoryRequest("consume_parts"), parts: [{ id: 25, quantity: 1 }] });
  f.mode.readReject = true;
  expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: false, kind: "unknown" });
  const entry = f.db.prepare("SELECT * FROM cmms_operations").get()!;
  f.mode.readReject = false; f.fetcher.mockClear();
  const reader = new MaintainXClient({ apiKey: "synthetic-only", organizationId: 55, readOnly: true, fetch: f.fetcher });
  const restarted = new MaintainXExecutor(f.db, reader, 55, 77);
  return { ...f, entry, restarted };
}

test("an applied reserved issue reconciles omitted optional derived availability read-only without changing its saved payload", async () => {
  const f = await issuedReservationFixture();
  try {
    expect(JSON.parse(String(f.entry.payload)).effect).toMatchObject({ before: "RESERVED", after: "ISSUED",
      parts: [{ quantity: 1, available: 23, inStock: 24, reserved: 1,
        stock: { semantics: "location-on-hand-v1", onHand: 24, kitted: 0, staged: 0 } }] });
    expect(f.ticket).toMatchObject({ partStatus: "ISSUED" });
    expect(Object.hasOwn(f.ticket, "partsAvailability")).toBe(false);
    expect(f.part).toMatchObject({ inStockQuantity: 23,
      locations: [{ availableQuantity: 23, committedQuantities: { reserved: 0, kitted: 0, staged: 0 } }] });
    expect(await f.restarted.reconcileOperation(String(f.entry.marker))).toMatchObject({ ok: true, kind: "inventory_update" });
    expect(await f.restarted.reconcileOperation(String(f.entry.marker))).toMatchObject({ ok: true });
    expect(f.db.prepare("SELECT * FROM cmms_operations").get()).toMatchObject({ payload: f.entry.payload, marker: f.entry.marker,
      request_id: f.entry.request_id, created_at: f.entry.created_at, state: "verified", receipt_id: 123 });
    expect(f.fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(f.writes).toEqual([{ partStatus: "ISSUED" }]);
    expect(f.db.prepare("SELECT COUNT(*) n FROM cmms_resource_claims").get()?.n).toBe(0);
  } finally { f.db.close(); }
});

test.each(["null-availability", "unexpected-availability", "unexpected-before", "priority", "assignees", "quantity", "location", "on-hand", "commitments"])(
  "derived issue availability does not mask %s drift during read-only reconciliation", async drift => {
    const f = await issuedReservationFixture(drift === "unexpected-before" ? "PARTS_UNAVAILABLE" : "PARTS_AVAILABLE");
    try {
      if (drift === "null-availability") f.ticket.partsAvailability = null;
      if (drift === "unexpected-availability") f.ticket.partsAvailability = "PARTS_UNAVAILABLE";
      if (drift === "priority") f.ticket.priority = "LOW";
      if (drift === "assignees") Object.assign(f.ticket, { assignees: [{ id: 777 }] });
      if (drift === "quantity") f.ticket.parts[0].quantityUsed = 2;
      if (drift === "location") f.ticket.parts[0].locationId = 88;
      if (drift === "on-hand") f.part.locations[0].availableQuantity = 24;
      if (drift === "commitments") f.part.locations[0].committedQuantities.kitted = 1;
      expect(await f.restarted.reconcileOperation(String(f.entry.marker))).toMatchObject({ ok: false, kind: "unknown" });
      expect(f.db.prepare("SELECT * FROM cmms_operations").get()).toMatchObject({ payload: f.entry.payload, state: "unknown" });
      expect(f.fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
      expect(f.writes).toEqual([{ partStatus: "ISSUED" }]);
      expect(f.db.prepare("SELECT COUNT(*) n FROM cmms_resource_claims").get()?.n).toBe(3);
    } finally { f.db.close(); }
  });

test.each([{ reserved: 0, kitted: 0, staged: 0 }, { reserved: 2, kitted: 3, staged: 4 }])(
  "reservation and reserved issue preserve real raw-on-hand semantics with $reserved/$kitted/$staged commitments", async counters => {
    const f = await effectFixture();
    try {
      f.part.inStockQuantity = f.part.locations[0].availableQuantity = 24;
      f.part.locations[0].committedQuantities = { ...counters };
      f.ticket.parts[0].quantityUsed = 1;
      const available = 24 - counters.reserved - counters.kitted - counters.staged;
      for (const operation of ["reserve_parts", "consume_parts"] as const) {
        const request = { ...inventoryRequest(operation), parts: [{ id: 25, quantity: 1 }] };
        const action = await f.executor.prepareEffect(request);
        expect(action.effect).toMatchObject({ parts: [{ available: operation === "reserve_parts" ? available : available - 1,
          inStock: 24, stock: { semantics: "location-on-hand-v1", onHand: 24, kitted: counters.kitted, staged: counters.staged } }] });
        const outcome = await f.executor.execute(action, { ...f.opts, idemKey: operation });
        expect(outcome).toMatchObject({ ok: true, kind: "inventory_update" });
        expect(outcome.say).toContain(operation === "reserve_parts" ? "in stock twenty four" : "in stock twenty three");
        expect(f.part.locations[0]).toMatchObject({ availableQuantity: operation === "reserve_parts" ? 24 : 23,
          committedQuantities: { ...counters, reserved: counters.reserved + (operation === "reserve_parts" ? 1 : 0) } });
        expect(f.part.inStockQuantity).toBe(operation === "reserve_parts" ? 24 : 23);
        expect(await f.executor.stock("MX-P-25")).toBe(available - 1);
        expect(await f.executor.cmmsRead({ operation: "part_storage", partId: "MX-P-25" }))
          .toMatchObject({ speech: { available: available - 1 } });
      }
      expect(f.writes).toEqual([{ partStatus: "RESERVED" }, { partStatus: "ISSUED" }]);
    } finally { f.db.close(); }
  });

test.each(["reserved", "kitted", "staged"] as const)("missing or malformed %s never becomes zero stock commitment", async counter => {
  const f = await effectFixture();
  try {
    for (const invalid of [undefined, null, "0", -1, .5, 2147483648]) {
      Object.assign(f.part.locations[0].committedQuantities, { [counter]: invalid });
      await expect(f.executor.stock("MX-P-25")).rejects.toBeInstanceOf(Error);
      await expect(f.executor.cmmsRead({ operation: "part_storage", partId: "MX-P-25" })).rejects.toBeInstanceOf(Error);
      await expect(f.executor.prepareEffect(inventoryRequest())).rejects.toBeInstanceOf(Error);
    }
    expect(f.writes).toHaveLength(0);
  } finally { f.db.close(); }
});

test.each(["overcommitted", "no-free-stock", "global-mismatch", "missing-commitments", "overflow-on-hand"])(
  "inventory %s is blocked without clamping, global substitution or a vendor write", async condition => {
    const f = await effectFixture();
    try {
      f.part.inStockQuantity = f.part.locations[0].availableQuantity = 24;
      if (condition === "overcommitted") f.part.locations[0].committedQuantities = { reserved: 23, kitted: 1, staged: 1 };
      if (condition === "no-free-stock") f.part.locations[0].committedQuantities = { reserved: 22, kitted: 1, staged: 1 };
      if (condition === "global-mismatch") f.part.inStockQuantity = 100;
      if (condition === "missing-commitments") Reflect.deleteProperty(f.part.locations[0], "committedQuantities");
      if (condition === "overflow-on-hand") f.part.inStockQuantity = f.part.locations[0].availableQuantity = 2147483648;
      await expect(f.executor.prepareEffect(inventoryRequest())).rejects.toBeInstanceOf(Error);
      expect(f.writes).toHaveLength(0);
    } finally { f.db.close(); }
  });

async function legacyReservationFixture() {
  const f = await effectFixture();
  f.part.inStockQuantity = f.part.locations[0].availableQuantity = 24;
  f.ticket.parts[0].quantityUsed = 1;
  const action = await f.executor.prepareEffect({ ...inventoryRequest(), parts: [{ id: 25, quantity: 1 }] });
  if (!action.effect || action.effect.operation === "update_pm_schedule") throw new Error("Missing inventory fixture");
  for (const part of action.effect.parts) delete part.stock;
  action.issue = effectText(action.effect);
  const payload = JSON.stringify(action), marker = `chaukas-effect-${sha256Hex("55:77:legacy-reservation")}`;
  f.db.prepare("INSERT INTO cmms_operations(marker,request_id,payload,ticket_id,state,error,created_at,updated_at) VALUES(?,?,?,123,'unknown','postcondition',1,1)")
    .run(marker, "legacy-reservation", payload);
  for (const resource of ["ticket:123", "part:25", "asset:12"]) {
    f.db.prepare("INSERT INTO cmms_resource_claims(resource,owner) VALUES(?,?)").run(`55:77:${resource}`, marker);
  }
  f.db.prepare("INSERT INTO cmms_operations(marker,request_id,payload,ticket_id,state,error,created_at,updated_at) VALUES('earlier-failed','earlier-request',?,123,'failed','request_deadline',1,1)")
    .run(payload);
  f.ticket.partStatus = "RESERVED"; f.part.locations[0].committedQuantities.reserved = 1;
  f.fetcher.mockClear();
  return { ...f, marker, payload };
}

test("the old available24/reserved0 snapshot reconciles the applied reserve read-only without replacing its ledger payload", async () => {
  const f = await legacyReservationFixture();
  try {
    const original = f.db.prepare("SELECT * FROM cmms_operations WHERE marker=?").get(f.marker)!;
    const failed = f.db.prepare("SELECT * FROM cmms_operations WHERE marker='earlier-failed'").get()!;
    const restarted = new MaintainXExecutor(f.db, f.client, 55, 77, true);
    expect(await restarted.reconcileOperation(f.marker)).toMatchObject({ ok: true, kind: "inventory_update" });
    expect(await restarted.reconcileOperation(f.marker)).toMatchObject({ ok: true });
    const verified = f.db.prepare("SELECT * FROM cmms_operations WHERE marker=?").get(f.marker)!;
    expect(verified).toMatchObject({ payload: original.payload, marker: original.marker, request_id: original.request_id,
      created_at: original.created_at, state: "verified", receipt_id: 123 });
    expect(f.db.prepare("SELECT * FROM cmms_operations WHERE marker='earlier-failed'").get()).toEqual(failed);
    expect(f.part.locations[0]).toMatchObject({ availableQuantity: 24, committedQuantities: { reserved: 1, kitted: 0, staged: 0 } });
    expect(f.part.inStockQuantity).toBe(24);
    expect(f.fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(f.writes).toHaveLength(0);
  } finally { f.db.close(); }
});

test.each(["missing-reserved", "missing-kitted", "missing-staged", "kitted", "staged", "legacy-reserved", "unknown-semantics", "saved-kitted", "saved-staged"])(
  "legacy reconciliation remains unknown on %s and never invents counters or replays the reservation", async condition => {
    const f = await legacyReservationFixture();
    try {
      if (condition.startsWith("missing-")) Reflect.deleteProperty(f.part.locations[0].committedQuantities, condition.slice(8));
      if (condition === "kitted") f.part.locations[0].committedQuantities.kitted = 1;
      if (condition === "staged") f.part.locations[0].committedQuantities.staged = 1;
      if (condition === "legacy-reserved" || condition === "unknown-semantics" || condition.startsWith("saved-")) {
        const action = JSON.parse(f.payload);
        if (condition === "legacy-reserved") action.effect.parts[0].reserved = 1;
        else {
          action.effect.parts[0].stock = { semantics: condition === "unknown-semantics" ? "unknown" : "location-on-hand-v1",
            onHand: 24, kitted: 0, staged: 0 };
          if (condition.startsWith("saved-")) delete action.effect.parts[0].stock[condition.slice(6)];
        }
        f.db.prepare("UPDATE cmms_operations SET payload=? WHERE marker=?").run(JSON.stringify(action), f.marker);
      }
      const before = f.db.prepare("SELECT payload FROM cmms_operations WHERE marker=?").get(f.marker);
      expect(await f.executor.reconcileOperation(f.marker)).toMatchObject({ ok: false, kind: "unknown" });
      expect(f.db.prepare("SELECT payload FROM cmms_operations WHERE marker=?").get(f.marker)).toEqual(before);
      expect(f.db.prepare("SELECT COUNT(*) n FROM cmms_resource_claims WHERE owner=?").get(f.marker)?.n).toBe(3);
      expect(f.fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
      expect(f.writes).toHaveLength(0);
    } finally { f.db.close(); }
  });

test("unchanged net stock cannot hide changed kitted/staged commitments when reconciling a new snapshot", async () => {
  const f = await effectFixture();
  try {
    f.part.locations[0].committedQuantities = { reserved: 0, kitted: 1, staged: 1 };
    const action = await f.executor.prepareEffect(inventoryRequest());
    f.mode.stockMismatch = true;
    expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: false, kind: "unknown" });
    const entry = f.db.prepare("SELECT marker,payload FROM cmms_operations").get()!;
    f.part.locations[0].committedQuantities = { reserved: 2, kitted: 2, staged: 0 };
    expect(await f.executor.stock("MX-P-25")).toBe(4);
    expect(await f.executor.reconcileOperation(String(entry.marker))).toMatchObject({ ok: false, kind: "unknown" });
    expect(f.db.prepare("SELECT payload FROM cmms_operations").get()?.payload).toBe(entry.payload);
    expect(f.writes).toHaveLength(1);
    expect(f.db.prepare("SELECT COUNT(*) n FROM cmms_resource_claims").get()?.n).toBe(3);
  } finally { f.db.close(); }
});

const demoPartDisclaimer = "SYNTHETIC DEMO ONLY. Fictional data for Chaukas testing; not operational or safety instructions. Compatibility with linked demo asset is fictional.";
test.each((["reserve_parts", "consume_parts"] as const).flatMap(operation =>
  ["text", "json"].map(format => ({ operation, format }))))(
  "inventory $operation accepts the exact demo disclaimer in vendor description and $format imported spec without changing stock controls", async ({ operation, format }) => {
    const f = await effectFixture();
    try {
      f.part.description = demoPartDisclaimer;
      const spec = format === "text" ? demoPartDisclaimer : JSON.stringify({ description: demoPartDisclaimer });
      f.db.prepare("UPDATE parts SET spec=? WHERE id='MX-P-25'").run(spec);
      const action = await f.executor.prepareEffect(inventoryRequest(operation));
      expect(action.effect).toMatchObject({ operation, parts: [{ quantity: 2, available: 8, inStock: 8, reserved: 0 }] });
      expect(f.writes).toHaveLength(0);
      expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: true, kind: "inventory_update" });
      expect(f.writes).toEqual([{ partStatus: operation === "reserve_parts" ? "RESERVED" : "ISSUED" }]);
      expect(f.part.locations[0]).toMatchObject({ availableQuantity: operation === "reserve_parts" ? 8 : 6,
        committedQuantities: { reserved: operation === "reserve_parts" ? 2 : 0 } });
      expect(f.part.inStockQuantity).toBe(operation === "reserve_parts" ? 8 : 6);
      expect(f.part.description).toBe(demoPartDisclaimer);
      expect(f.db.prepare("SELECT spec FROM parts WHERE id='MX-P-25'").get()?.spec).toBe(spec);
    } finally { f.db.close(); }
  });

test.each(["name", "description", "partTypes", "extraFields", "spec", "partTypes-disclaimer", "extraFields-disclaimer", "near-disclaimer", "generic-negation"])(
  "demo disclaimer does not exempt safety classification in %s", async source => {
    const f = await effectFixture();
    try {
      f.part.description = demoPartDisclaimer;
      f.db.prepare("UPDATE parts SET spec=? WHERE id='MX-P-25'").run(demoPartDisclaimer);
      if (source === "name") {
        f.part.name = "Demo safety bearing";
        f.ticket.parts[0].name = f.part.name;
        f.db.prepare("UPDATE cmms_entities SET name=? WHERE kind='part'").run(f.part.name);
        f.db.prepare("UPDATE parts SET name=? WHERE id='MX-P-25'").run(f.part.name);
      }
      if (source === "description") f.part.description += " Hazardous lockout component.";
      if (source === "partTypes") f.part.partTypes = ["Safety critical"];
      if (source === "extraFields") Object.assign(f.part, { extraFields: [{ name: "Classification", value: "Safety critical" }] });
      if (source === "partTypes-disclaimer") f.part.partTypes = [demoPartDisclaimer];
      if (source === "extraFields-disclaimer") Object.assign(f.part, { extraFields: [{ name: "Classification", value: demoPartDisclaimer }] });
      if (source === "spec") f.db.prepare("UPDATE parts SET spec=? WHERE id='MX-P-25'")
        .run(JSON.stringify({ description: demoPartDisclaimer, classification: "Safety critical" }));
      if (source === "near-disclaimer") f.part.description = demoPartDisclaimer.replace("not operational or safety instructions", "operational safety instructions");
      if (source === "generic-negation") f.part.description = "Synthetic part, not safety critical.";
      await expect(f.executor.prepareEffect(inventoryRequest())).rejects.toMatchObject({ code: "critical_or_non_demo_part_blocked" });
      expect(f.writes).toHaveLength(0);
    } finally { f.db.close(); }
  });

test.each(["partial", "quantity", "location", "duplicate", "implicit", "empty", "large", "critical", "stock", "unknown", "terminal", "issued", "real"])(
  "inventory %s is blocked before dispatch", async failure => {
    const f = await effectFixture(), request = inventoryRequest();
    if (failure === "partial") request.parts = [{ id: 26, quantity: 2 }];
    if (failure === "quantity") request.parts![0].quantity = 1;
    if (failure === "location") request.locationId = 88;
    if (failure === "duplicate") request.parts = [{ id: 25, quantity: 2 }, { id: 25, quantity: 2 }];
    if (failure === "implicit") request.allParts = false;
    if (failure === "empty") f.ticket.parts = [];
    if (failure === "large") f.ticket.parts[0].quantityUsed = 21;
    if (failure === "critical") f.part.partTypes = ["Safety critical"];
    if (failure === "stock") f.part.locations[0].availableQuantity = 1;
    if (failure === "unknown") delete (f.part.locations[0] as Partial<typeof f.part.locations[0]>).availableQuantity;
    if (failure === "terminal") f.ticket.status = "DONE";
    if (failure === "issued") f.ticket.partStatus = "ISSUED";
    if (failure === "real") f.ticket.title = "Production repair";
    await expect(f.executor.prepareEffect(request)).rejects.toBeInstanceOf(Error);
    expect(f.writes).toHaveLength(0);
    f.db.close();
  });

test.each(["invalid", "past", "real", "archived", "meter", "foreign", "mixed-site"])(
  "PM %s is blocked before dispatch", async failure => {
    const f = await effectFixture(), request = pmRequest();
    if (failure === "invalid") request.value = "2099-02-31";
    if (failure === "past") request.value = "2000-01-01";
    if (failure === "real") f.plan.name = "Production inspection";
    if (failure === "archived") Object.assign(f.plan, { archivedAt: "date" });
    if (failure === "meter") f.plan.triggerType = "METER";
    if (failure === "foreign") f.plan.organizationId = 999;
    if (failure === "mixed-site") f.asset.locationId = 88;
    await expect(f.executor.prepareEffect(request)).rejects.toBeInstanceOf(Error);
    expect(f.writes).toHaveLength(0);
    f.db.close();
  });

test.each(["stock", "quantity", "part", "priority", "pm-date", "pm-assets"])(
  "changed %s invalidates the effect readback before dispatch", async change => {
    const f = await effectFixture(), request = change.startsWith("pm") ? pmRequest() : inventoryRequest();
    const action = await f.executor.prepareEffect(request);
    if (change === "stock") f.part.locations[0].availableQuantity--;
    if (change === "quantity") f.ticket.parts[0].quantityUsed = 3;
    if (change === "part") f.ticket.parts.push({ id: 26, name: "Other", quantityUsed: 1, locationId: 77 });
    if (change === "priority") f.ticket.priority = "LOW";
    if (change === "pm-date") f.plan.startDate = "2028-12-01T00:00:00.000Z";
    if (change === "pm-assets") f.plan.assets.push({ assetId: 99 });
    await expect(f.executor.execute(action, f.opts)).rejects.toBeInstanceOf(Error);
    expect(f.writes).toHaveLength(0);
    f.db.close();
  });

test.each(["update_pm_schedule", "reserve_parts", "consume_parts"] as const)(
  "%s lost response reconciles without replay, including explicit read-only recovery", async operation => {
    const f = await effectFixture(); f.mode.lost = true;
    const action = await f.executor.prepareEffect(operation === "update_pm_schedule" ? pmRequest() : inventoryRequest(operation));
    const [a, b] = await Promise.all([f.executor.execute(action, f.opts), f.executor.execute(action, f.opts)]);
    expect(a.ok).toBe(true); expect(b.ok).toBe(true);
    const entry = f.db.prepare("SELECT marker FROM cmms_operations").get()!;
    expect((await f.executor.reconcileOperation(String(entry.marker))).ok).toBe(true);
    expect(f.writes).toHaveLength(1);
    f.db.close();
  });

test.each(["noApply", "stockMismatch", "readReject", "reject"] as const)(
  "%s never reports a successful full-order effect or replays an uncertain write", async mode => {
    const f = await effectFixture(); f.mode[mode] = true;
    const action = await f.executor.prepareEffect(inventoryRequest());
    const first = await f.executor.execute(action, f.opts);
    expect(first).toMatchObject({ ok: false, kind: mode === "reject" ? "error" : "unknown" });
    expect(await f.executor.execute(action, f.opts)).toMatchObject({ ok: false });
    expect(f.writes).toHaveLength(1);
    if (mode === "noApply") {
      // Another operation on this resource cannot dispatch while the first remains unknown.
      const another = await f.executor.prepareEffect(inventoryRequest("consume_parts"));
      await expect(f.executor.execute(another, { ...f.opts, idemKey: "another" })).rejects.toMatchObject({ code: "earlier_resource_operation_unresolved" });
    }
    f.db.close();
  });

test.each(["provider", "wrong-id", "missing-all", "quantity", "negation", "exception", "missing-location", "date", "next-date", "not-midnight", "timezone"])(
  "%s independent evidence never proposes an unverified effect", async failure => {
    const f = await effectFixture(), request = ["date", "next-date", "not-midnight", "timezone"].includes(failure) ? pmRequest() : inventoryRequest();
    hearEffect(f, request);
    const base = f.listener.opts.fn!({});
    if (failure === "provider") base.error = "provider unavailable";
    if (failure === "wrong-id") base.transcript = base.transcript!.replace("123", "124");
    if (failure === "missing-all") base.transcript = base.transcript!.replace("all parts", "part");
    if (failure === "quantity") base.parts = [["MX-P-25", 1]];
    if (failure === "negation") base.transcript = `Do not ${base.transcript}`;
    if (failure === "exception") base.transcript += " except part 26";
    if (failure === "missing-location") base.transcript = base.transcript!.replace("location 77", "this location");
    if (failure === "date") base.transcript = base.transcript!.replace("2099-12-03", "2099-12-04");
    if (failure === "next-date") base.transcript = base.transcript!.replace("first due date", "next due date");
    if (failure === "not-midnight") base.transcript = base.transcript!.replace("midnight", "nine AM");
    if (failure === "timezone") base.transcript = base.transcript!.replace("UTC", "IST");
    f.listener.opts.fn = () => base;
    const s = new Session({ utterance: capture() });
    expect(await f.gateway.propose(s, "manage_cmms", effectArgs(request))).toMatchObject({ status: "blocked", reason: "effect_speech_unverified" });
    expect(s.pending).toBeNull(); expect(f.writes).toHaveLength(0);
    f.db.close();
  });

test.each(["no", "one two four", "source", "provider", "negation"])(
  "effect confirmation %s preserves cancellation and source/identity gates", async failure => {
    const f = await effectFixture(), request = inventoryRequest(); hearEffect(f, request);
    const s = new Session({ utterance: capture() }); s.requireAudioEvidence = true;
    expect((await f.gateway.propose(s, "manage_cmms", effectArgs(request))).status).toBe("readback");
    f.gateway.onPlaybackDone(s);
    const spoken = failure === "no" || failure === "one two four" ? failure : "one two three";
    s.utterance = capture();
    f.listener.opts.fn = () => failure === "provider" ? result({ error: "429" })
      : result({ transcript: failure === "negation" ? "Do not issue ticket one two three" : spoken, confidence: .99 });
    const out = await f.gateway.handleReply(s, spoken, undefined, { text: spoken, clipSeq: 5, isCurrent: () => failure !== "source" });
    expect(out.status).not.toBe("executed");
    if (failure === "no") expect(out.status).toBe("cancelled");
    expect(f.writes).toHaveLength(0);
    f.db.close();
  });

test("read-only reconciliation covers existing notes/edits without requiring write enablement", async () => {
  const f = await fixture();
  const note = await f.executor.prepareNote(123, "Synthetic only");
  await f.executor.execute(note, f.opts);
  const noteEntry = f.db.prepare("SELECT marker FROM cmms_operations").get()!;
  const readOnly = new MaintainXExecutor(f.db, f.client, 55, 77, false);
  expect(await readOnly.reconcileOperation(String(noteEntry.marker))).toMatchObject({ ok: true, kind: "note" });
  const edit = await f.executor.prepareEdit("set_ticket_priority", 123, "LOW");
  await f.executor.execute(edit, { ...f.opts, idemKey: "edit-recovery" });
  const editEntry = f.db.prepare("SELECT marker FROM cmms_operations WHERE request_id='edit-recovery'").get()!;
  expect(await readOnly.reconcileOperation(String(editEntry.marker))).toMatchObject({ ok: true, kind: "ticket_update" });
  expect(f.writes).toHaveLength(2);
  await expect(readOnly.reconcileOperation("unknown")).rejects.toMatchObject({ code: "operation_not_found" });
  f.db.close();
});

test("full-effect dates and quantities use natural numbers with exact UTC components", async () => {
  const f = await effectFixture();
  const date = scheduleDate("2028-12-03T00:00:00.000Z", true);
  expect(date).toBe("December three, year two thousand twenty eight at zero hours zero minutes zero seconds UTC");
  expect(scheduleDate("2027-12-01T09:30:15.020Z", true)).toBe("December one, year two thousand twenty seven at nine hours thirty minutes fifteen seconds twenty milliseconds UTC");
  f.part.locations[0].availableQuantity = 24; f.part.inStockQuantity = 24;
  const action = await f.executor.prepareEffect(inventoryRequest());
  expect(effectText(action.effect!, true)).toContain("before available twenty four");
  const receipt = await f.executor.execute(action, f.opts);
  expect(receipt.say).toContain("now available twenty two");
  expect(receipt.say).not.toContain("available two two");
  f.db.close();
});

function reportedHistory(): CmmsView {
  return { kind: "cmms", title: "asset_history", subject: "Demo Pump 1", includeRecordId: true,
    headline: "3 matching tickets; first ticket 131467606, [SYNTHETIC DEMO] 13: Demo Pump 1 - PM data-entry rehearsal; recorded history is not proof of physical work",
    fields: [], rows: [{ id: "131467606", label: "[SYNTHETIC DEMO] 13: Demo Pump 1 - PM data-entry rehearsal", value: '{"status":"OPEN"}' }],
    speech: { kind: "tickets", count: 3, filtered: false, first: { id: "131467606", status: "OPEN" } } };
}
test("reported Hindi history uses English digits without raw debug scaffolding", () => {
  const view = reportedHistory(), before = JSON.stringify(view);
  const text = renderOperationalReply(view, "hi")!;
  expect(text).toBe("Demo Pump one के रिकॉर्ड में three वर्क ऑर्डर हैं। पहले वर्क ऑर्डर का नंबर one three one four six seven six zero six है। रिकॉर्ड में status: खुला। पहला रिकॉर्ड, पूरी लिस्ट या पूरी जानकारी सुनाने को कहिए।");
  expect(text).not.toMatch(/matching|first ticket|SYNTHETIC|PM|proof|एक तीन एक चार/u);
  expect(JSON.stringify(view)).toBe(before);
  expect(view.rows[0].id).toBe("131467606");
  expect(view.headline).toContain("recorded history is not proof");
  expect(renderOperationalReply({ ...view, includeRecordId: false }, "hi")).not.toContain("one three one four six seven six zero six");
});

test("storage quantities and minimum thresholds are distinct cardinals, with exact codes retained", () => {
  const view: CmmsView = { kind: "cmms", title: "part_storage", subject: "Bearing 6205", headline: "unused",
    fields: [{ label: "availableQuantity", value: "24" }, { label: "minimumQuantity", value: "8" }], rows: [],
    speech: { kind: "storage", id: "21006195", available: 24, minimum: 8, storage: "R1/BIN-01" } };
  const text = renderOperationalReply(view, "hi")!;
  expect(text).toContain("twenty four पीस स्टॉक में हैं");
  expect(text).toContain("स्टॉक की minimum limit eight");
  expect(text).toContain("Rone/BIN-zero one");
  expect(text).not.toContain("दो चार उपलब्ध");
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("twenty four", "२४").replace("eight", "८"))).toBe(true);
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("twenty four", "eight").replace("limit eight", "limit twenty four"))).toBe(false);
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("zero one", "one"))).toBe(false);
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("twenty four", "2.4"))).toBe(false);
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("twenty four", "-24"))).toBe(false);
});

test("English read digits preserve leading-zero/alphanumeric/unsafe IDs and equipment model context", () => {
  for (const id of ["0013", "WO-0013", "9007199254740993"]) expect(spokenWorkOrderId(id)).toBe(spokenDigits(id));
  expect(spokenWorkOrderId("131467606")).toBe("one three one four six seven six zero six");
  const view = reportedHistory(); view.subject = "Demo Pump 12";
  expect(renderOperationalReply(view, "hi")).toContain("Demo Pump twelve");
  expect(renderOperationalReply(view, "en")).toContain("Demo Pump twelve");
  expect(renderOperationalReply(view, "en")).toContain("one three one four six seven six zero six");
  view.speech = { kind: "tickets", count: 1, filtered: false, first: { id: "0013", status: "DONE" } };
  const text = renderOperationalReply(view, "hi")!;
  expect(text).toContain("zero zero one three");
  expect(text).toContain("रिकॉर्ड में पूरा दर्ज");
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("zero zero one three", "one three"))).toBe(false);
});

test("ticket read keeps localized priority and note counts, with exact numeric transcription equivalence", () => {
  const view = reportedHistory();
  view.speech = { kind: "ticket", id: "131467606", status: "IN_PROGRESS", priority: "HIGH", notes: 24 };
  const text = renderOperationalReply(view, "hi")!;
  expect(text).toContain("रिकॉर्ड में status: काम जारी");
  expect(text).toContain("priority: high");
  expect(text).toContain("रिकॉर्ड के नोट: twenty four");
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("twenty four", "24"))).toBe(true);
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("twenty four", "25"))).toBe(false);
  expect(cmmsReadSpeechMatches(view, "hi", text, text.replace("काम जारी", "पूरा"))).toBe(false);
});

test.each(["en", "hi", "mr", "bn", "ta", "te"] as const)("CMMS read scaffolding is localized in %s without echoing titles/procedures", language => {
  const text = renderOperationalReply(reportedHistory(), language)!;
  expect(text).not.toMatch(/matching tickets|first ticket|SYNTHETIC|rehearsal|proof of physical/);
  if (language !== "en") expect(text).not.toContain("recorded work orders");
  const empty = reportedHistory(); empty.rows = []; empty.speech = { kind: "tickets", count: 0, filtered: true };
  expect(renderOperationalReply(empty, language)).not.toContain("131467606");
});

test("conversational natural speech never changes exact mutation readback/confirmation digits", async () => {
  const f = await fixture(), action = await f.executor.prepareEdit("set_ticket_priority", 123, "LOW");
  const challenge = challengeFor(action, 20)!;
  expect(challenge).toMatchObject({ kind: "record", expect: "123" });
  expect(readbackSteps(action, { challenge })[0].text).toContain("one two three");
  expect(renderOperationalReply({ kind: "readback", action, step: 0, challenge, confirmWord: "haan" }, "hi")).toContain("one two three");
  expect(recordSpeech("तेरह करोड़ चौदह लाख सड़सठ हज़ार छह सौ छह")).not.toBe("131467606");
  f.db.close();
});

test.each(["same", "decimal", "wrong-number", "omitted", "extra-claim"] as const)(
  "approved read speech retains full word and numeric identity checks (%s)", async mode => {
    const f = await fixture(), view = reportedHistory();
    vi.spyOn(f.executor, "cmmsRead").mockResolvedValue(view);
    const events: Record<string, unknown>[] = [];
    const bridge = new LiveBridge(f.gateway.cfg, f.gateway, new Session(), (kind, value) => {
      if (kind === "event" && !Buffer.isBuffer(value)) events.push(value);
    }, null);
    bridge.live = { sendToolResponse() {}, sendRealtimeInput() {}, close() {} };
    try {
      await bridge.onMessage(Object.assign(new LiveServerMessage(), { toolCall: { functionCalls: [
        { id: "read", name: "read_cmms", args: { operation: "asset_history", machine: "Compressor 12", reply_language: "hi" } },
      ] } }));
      await Promise.all([...bridge.calls.values()].map(call => call.done));
      const expected = String(events.find(e => e.type === "localized_reply")?.text);
      expect(expected).toContain("one three one four six seven six zero six");
      const number = "one three one four six seven six zero six";
      const heard = mode === "same" ? expected : mode === "decimal" ? expected.replace(number, "१३१४६७६०६")
        : mode === "wrong-number" ? expected.replace(number, "131467607")
        : mode === "omitted" ? expected.replace(number, "") : `${expected} मरम्मत पूरी हो गई।`;
      await bridge.onMessage(Object.assign(new LiveServerMessage(), { serverContent: {
        modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
        outputTranscription: { text: heard }, turnComplete: true,
      } }));
      const audit = f.db.prepare("SELECT payload FROM audit WHERE kind='voice_read_speech'").get()!;
      expect(JSON.parse(String(audit.payload))).toMatchObject({ outcome: mode === "same" || mode === "decimal" ? "complete" : "incomplete" });
      expect(f.writes).toHaveLength(0);
    } finally { bridge.close(); f.db.close(); }
  });
