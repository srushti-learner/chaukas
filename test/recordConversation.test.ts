import { expect, test, vi } from "vitest";
import { connect, bumpDataVersion } from "../src/db.js";
import { defaultConfig } from "../src/config.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { MaintainXClient, MaintainXExecutor, syncMaintainX } from "../src/maintainx.js";
import { AliasIndex } from "../src/resolve.js";
import { MockSecondListener, result } from "../src/secondListen.js";
import { renderOperationalReply } from "../src/operationalReply.js";
import { RECORD_CHUNK_CHARS, recordChunks, cmmsConversationalSpeech } from "../src/recordConversation.js";
import { DEFAULT_NUMBER_SPEECH } from "../src/numberSpeech.js";
import { LiveBridge } from "../src/liveBridge.js";
import { LiveServerMessage } from "@google/genai";
import { receipt } from "../src/workStatus.js";
import { Knowledge } from "../src/knowledge.js";

async function setup(realisticMotors = false, transcript = false) {
  const db = connect();
  const names = ["Compressor 2", "Compressor 12", "Demo Pump 1", "Demo Pump 12", "Demo Motor 1",
    "Demo Motor 12", "Demo Conveyor 1", "Demo Conveyor 2", "Demo Fan 1", "Demo Pump 2"];
  if (realisticMotors) { names[4] = "Drive Motor 3"; names[5] = "Drive Motor 13"; }
  const assets = names.map((name, i) => ({ id: 101 + i, name, locationId: 77 }));
  const tickets = [
    { id: 131467606, title: "Synthetic seal leak report", description: "Oil leak reported near seal. No repair completion recorded.",
      status: "OPEN", priority: "HIGH", assetId: 103, organizationId: 55, locationId: 77,
      updatedAt: "2026-11-30T00:00:00Z", createdAt: "2026-11-29T04:05:06Z", parts: [] },
    { id: 131467439, title: "Synthetic vibration report", description: "Operator reports intermittent vibration.",
      status: "ON_HOLD", priority: "LOW", assetId: 103, organizationId: 55, locationId: 77,
      updatedAt: "2026-11-30T00:00:00Z", createdAt: "2026-11-29T04:05:06Z", parts: [] },
  ];
  if (transcript) tickets.push({ ...tickets[1], id: 131467440, assetId: 105, priority: "MEDIUM",
    title: "[SYNTHETIC DEMO] 4: Demo Motor 3 - Mock bearing noise scenario" });
  const notes = [{ id: 456, content: "Demo observation: check request recorded, not performed work." }];
  const gets: string[] = [], writes: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.replace("/v1", "");
    if (init?.method && init.method !== "GET") { writes.push(path); throw new Error("No mutation permitted"); }
    gets.push(path);
    const page = (key: string, rows: unknown[]) => ({ [key]: rows, nextCursor: null });
    const asset = assets.find(a => path === `/assets/${a.id}`);
    const ticket = tickets.find(t => path === `/workorders/${t.id}`);
    const data = path === "/organizations" ? page("organizations", [{ id: 55 }])
      : path === "/locations" ? page("locations", [{ id: 77, organizationId: 55 }])
      : path === "/assets" ? page("assets", assets) : path === "/parts" ? page("parts", [])
      : asset ? { asset } : ticket ? { workOrder: ticket }
      : path === "/workorders" ? page("workOrders", tickets.filter(t => String(t.assetId) === url.searchParams.get("assets"))
        .map(t => ({ ...t, asset: { id: t.assetId } })))
      : /^\/workorders\/\d+\/comments$/.test(path) ? page("comments", notes) : null;
    return new Response(JSON.stringify(data ?? {}), { status: data ? 200 : 404 });
  };
  const client = new MaintainXClient({ apiKey: "test-only", organizationId: 55, fetch: fetcher });
  await syncMaintainX(db, client, 55, 77, true);
  const executor = new MaintainXExecutor(db, client, 55, 77, true);
  const listener = new MockSecondListener({ fn: () => result({ machineId: "MX-A-109", confidence: .99, intent: "report_breakdown",
    transcript: "Demo Fan one has a synthetic rattling report." }) });
  const index = AliasIndex.fromDb(db);
  const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), db, index, listener, undefined,
    transcript ? new Knowledge(db, index, {
      upload: async () => { throw new Error("No upload permitted"); },
      retrieve: async () => [], select: async () => ({ status: "no_evidence", evidence: [] }),
    }) : undefined, executor);
  const s = new Session({ language: "hi" });
  const list = (name = "read_cmms", extra = {}) => c.propose(s, name,
    { operation: "find_tickets", machine: "Demo Pump 1", ...extra });
  const follow = (action: string, extra = {}) => c.propose(s, "read_record", { action, ...extra });
  const text = (out: Awaited<ReturnType<typeof follow>>) => renderOperationalReply(out.operation, s.language, s.numberSpeech) ?? out.say;
  return { db, assets, tickets, notes, gets, writes, executor, listener, c, s, list, follow, text };
}

test("replays the worker's complete greeting, discovery, correction, fault and work-order conversation without writes", async () => {
  const f = await setup(true, true), responses: Record<string, unknown>[] = [];
  f.s.language = "en";
  f.s.identity = { subject: "offline-worker", user: "offline-worker", tenant: "test", site: "test",
    groups: [], assets: f.assets.map(asset => `MX-A-${asset.id}`), role: "reader" };
  const bridge = new LiveBridge(f.c.cfg, f.c, f.s, () => {}, null);
  bridge.live = { sendRealtimeInput() {}, sendClientContent() {}, close() {},
    sendToolResponse: response => responses.push(...response.functionResponses.map(r => r.response)) };
  const replay: [string, string, Record<string, unknown>][] = [
    ["Hello, good morning.", "converse", { topic: "greeting", salutation: "morning" }],
    ["What are the assets present in the plant?", "query_assets", { intent: "list" }],
    ["How many number of motors are present?", "query_assets", { intent: "count", count_scope: "group", group: "motor" }],
    ["There are some weird sounds from motor five. What should I do?", "discuss_fault",
      { machine: "motor five", observations: { description: "weird sounds" } }],
    ["What are the number of motors?", "query_assets", { intent: "count", count_scope: "group", group: "motor" }],
    ["motor five is not present.", "discuss_fault", { machine: "motor five", machine_relation: "not_present" }],
    ["I heard some noises from motor three.", "discuss_fault", { machine: "motor three", observations: { description: "noises" } }],
    ["Drive Motor three", "discuss_fault", { machine: "Drive Motor three" }],
    ["About 5 minutes ago.", "discuss_fault", { observations: { onset: "About 5 minutes ago." } }],
    ["Continuous.", "discuss_fault", { observations: { pattern: "Continuous." } }],
    ["Yes, tell me the machine's recorded history.", "discuss_fault", { action: "history" }],
    ["Say the first record.", "read_record", { action: "details", record_number: 1 }],
    ["Can you delete this work order?", "converse", { topic: "unsupported_operation", operation: "delete_work_order" }],
    ["Motor three work order.", "read_record", { action: "details", record_number: 1 }],
  ];
  try {
    const spoken: string[] = [];
    for (const [text, name, plan] of replay) {
      const { observations = {}, ...args } = plan;
      bridge.sendText(text);
      await bridge.onMessage(Object.assign(new LiveServerMessage(), {
        toolCall: { functionCalls: [{ id: String(spoken.length), name, args: { ...args, text, question: text,
          ...(name === "discuss_fault" ? { action: "observe", symptom_type: "sound", ...args } : {}),
          turn: { kind: name === "discuss_fault" ? "observation" : "question", purpose: "information",
            ...(args.operation === "delete_work_order" ? { operation: "delete_work_order" } : {}),
            ...(name === "discuss_fault" ? { observations } : {}) } } }] },
      }));
      await Promise.all([...bridge.calls.values()].map(call => call.done));
      spoken.push(String(responses.at(-1)?.say));
      await bridge.onMessage(Object.assign(new LiveServerMessage(), { serverContent: { turnComplete: true } }));
    }
    expect(spoken).toHaveLength(replay.length);
    expect(spoken[0]).toContain("Good morning");
    expect(spoken[1]).not.toMatch(/page|Say next|Say the full/i);
    expect(spoken[1]).toContain("Drive Motor thirteen");
    expect(spoken[2]).toContain("two");
    expect(spoken[2]).not.toMatch(/physical plant inventory|registry result|page/);
    expect(spoken[3]).not.toContain("What should I do");
    expect(spoken[3]).toContain("motor five");
    expect(spoken[4]).toBe(spoken[2]);
    expect(spoken[5]).not.toMatch(/isn't matched|not found/);
    expect(spoken[6]).toContain("Do you mean Drive Motor three");
    expect(spoken[7]).toContain("When did you first notice");
    expect(spoken[8]).toContain("no applicable approved source");
    expect(spoken[8]).toContain("continuous or intermittent");
    expect(spoken[9]).not.toMatch(/First noticed|You described|guidance was not found/);
    expect(spoken[10]).toContain("one recorded work order");
    expect(spoken[10]).not.toMatch(/Say first record|First recorded status/);
    expect(spoken[11]).toContain("Mock bearing noise scenario");
    expect(spoken[12]).toContain("can't delete work orders");
    expect(spoken[13]).toBe(spoken[11]);
    expect(f.s.symptom).toMatchObject({ machine: "Drive Motor 3", description: "noises",
      onset: "About 5 minutes ago.", pattern: "Continuous." });
    expect(f.s.pending).toBeNull();
    expect(f.s.clarification).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { bridge.close(); f.db.close(); }
});

test("a shorthand proposal needs candidate acknowledgment, independent hearing and a fresh full-readback confirmation", async () => {
  const f = await setup(true);
  f.s.language = "en";
  f.listener.opts.fn = () => result({ machineId: "MX-A-105", confidence: .99, intent: "report_breakdown",
    transcript: "motor three has a synthetic rattling report.", issue: "synthetic rattling report" });
  try {
    f.s.addUtterance(Buffer.alloc(6400, 1));
    const proposal = await f.c.propose(f.s, "report_breakdown", { machine: "motor 3", issue: "synthetic rattling report" });
    expect(f.text(proposal)).toBe("Do you mean Drive Motor three?");
    expect(f.s.pending).toBeNull();
    const preview = await f.c.handleClarification(f.s, "yes");
    expect(preview.status).toBe("readback");
    expect(f.s.pending?.action).toMatchObject({ machineId: "MX-A-105", machineLabel: "Drive Motor 3" });
    expect((await f.c.handleReply(f.s, "yes")).status).toBe("unclear");
    expect((await f.c.handleReply(f.s, "Drive Motor 3")).status).toBe("ignored_early");
    expect(f.writes).toEqual([]);
    expect(f.db.prepare("SELECT COUNT(*) n FROM aliases WHERE alias='motor 3'").get()?.n).toBe(0);
  } finally { f.db.close(); }
});

test("shorthand candidate acknowledgment fails closed when the authorised scope changes", async () => {
  const f = await setup(true);
  try {
    await f.c.propose(f.s, "report_breakdown", { machine: "motor 3", issue: "Synthetic rattling" });
    f.s.user = "different-actor";
    await expect(f.c.handleClarification(f.s, "yes")).rejects.toThrow();
    expect(f.s.pending).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("candidate rejection keeps the fault, whereas cancellation discards the request", async () => {
  const f = await setup(true);
  try {
    await f.c.propose(f.s, "report_breakdown", { machine: "motor 3", issue: "Synthetic rattling" });
    await f.c.handleClarification(f.s, "no");
    expect(f.s.clarification).toMatchObject({ field: "machine", args: { machine: "", issue: "Synthetic rattling" } });
    expect(f.s.clarification?.candidate).toBeUndefined();
    expect(f.s.pending).toBeNull();
    await f.c.handleClarification(f.s, "cancel");
    expect(f.s.clarification).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("numbered shorthand preserves explicit prefixes and number identity, and ambiguous suffixes require clarification", async () => {
  const f = await setup(true);
  try {
    f.db.prepare("UPDATE machines SET name='Auxiliary Motor 3' WHERE id='MX-A-109'").run();
    bumpDataVersion(f.db);
    const proposal = await f.c.propose(f.s, "report_breakdown", { machine: "motor 3", issue: "Synthetic rattling" });
    expect(proposal.status).toBe("clarify");
    expect(f.s.clarification?.candidate).toBeUndefined();
    expect(proposal.operation?.kind === "clarification" && proposal.operation.choices)
      .toEqual(expect.arrayContaining(["Drive Motor 3", "Auxiliary Motor 3"]));
    expect(f.c.index.resolveReadMachine("North motor 3").readShorthand).toBeUndefined();
    expect(f.c.index.resolveReadMachine("motor 13").candidates[0].id).toBe("MX-A-106");
    expect(f.s.pending).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test.each(["how many motors are there in the plant", "प्लांट में कितनी मोटर हैं", "plant mein kitne motors hain"])(
  "asset counts match registered names only, not the first browse page: %s", async question => {
    const f = await setup(true);
    try {
      await f.c.propose(f.s, "report_breakdown", { machine: "", issue: "Synthetic rattling" });
      const out = await f.c.propose(f.s, "read_cmms", {
        operation: "asset_details", machine: "Compressor 2", spoken_question: question,
      });
      expect(f.text(out)).toContain("two दर्ज नाम");
      expect(f.text(out)).toContain("Drive Motor three");
      expect(f.text(out)).toContain("Drive Motor thirteen");
      expect(f.text(out)).not.toContain("पूरे प्लांट की असली गिनती नहीं");
      expect(out.operation?.kind === "record_read" && out.operation.view?.subject).toContain("name-based registry");
      expect(f.text(out)).not.toContain("Compressor");
      expect(f.gets).not.toContain("/assets/101");
      expect(f.s.clarification).toMatchObject({ field: "machine", args: { machine: "", issue: "Synthetic rattling" } });
      expect(f.s.pending).toBeNull();
      const audit = f.db.prepare("SELECT payload FROM audit WHERE kind='asset_query_route' ORDER BY rowid DESC LIMIT 1").get();
      expect(JSON.parse(String(audit?.payload))).toMatchObject({
        tool: "query_assets", requested_tool: "read_cmms", source: "scoped_registry", intent: "category", category: "motor", status: "answer",
      });
      expect(String(audit?.payload)).not.toContain(question);
      expect(f.writes).toEqual([]);
    } finally { f.db.close(); }
  });

test.each(["दर्ज मशीनों की सूची बताएं, मुझे आईडी याद नहीं।", "दर्ज मशीनों की सूची बताएं। मुझे ऑर्डर याद नहीं।"])(
  "Hindi all-machine request %s and category follow-up preserve an explicit report without choosing an asset", async question => {
  const f = await setup();
  const fault = "मशीन में आवाज़ आ रही है।";
  try {
    f.s.addUtterance(Buffer.alloc(6400, 1));
    await f.c.propose(f.s, "report_breakdown", { machine: "", issue: fault });
    const original = f.s.utterance?.pcm;
    f.s.addUtterance(Buffer.alloc(6400, 2));
    const list = await f.c.propose(f.s, "browse_machines", {
      action: "list", spoken_question: question,
    });
    expect(list.status).toBe("answer");
    expect(f.text(list)).toContain("Compressor two");
    expect(f.text(list)).not.toContain("श्रेणी की पुष्टि नहीं");
    const groups = await f.c.propose(f.s, "query_assets", { question: "कौनसी-कौनसी श्रेणी है?" });
    expect(groups.status).toBe("answer");
    expect(f.text(groups)).toContain("दर्ज मशीनों के ग्रुप");
    expect(f.text(groups)).toBe("दर्ज मशीनों के ग्रुप: Compressor, Demo Pump, Demo Motor, Demo Conveyor, Demo Fan।");
    expect(groups.operation?.kind === "record_read" && groups.operation.view?.fields).toContainEqual({
      label: "classification_basis", value: "CMMS record type where present, otherwise registered name; not physical inventory" });
    expect(f.text(groups)).not.toContain("श्रेणी की पुष्टि नहीं");
    for (const name of ["read_record", "browse_machines"]) {
      expect(f.text(await f.c.propose(f.s, name, { action: "repeat" }))).toBe(f.text(groups));
    }
    bumpDataVersion(f.db);
    expect((await f.c.propose(f.s, "read_record", { action: "repeat" })).status).toBe("clarify");
    expect(f.s.clarification?.args.issue).toBe(fault);
    await f.c.propose(f.s, "query_assets", { question: "कौनसी-कौनसी श्रेणी है?" });
    expect(f.s.clarification).toMatchObject({ name: "report_breakdown", field: "machine", args: { machine: "", issue: fault } });
    expect(f.s.utterance?.pcm).toEqual(original);
    expect(f.s.pending).toBeNull();
    const pumps = await f.c.handleClarification(f.s, "पंप");
    expect(f.text(pumps)).toContain("Demo Pump");
    expect(f.text(pumps)).not.toContain("Compressor");
    expect(f.s.clarification?.args.machine).toBe("");
    expect((await f.c.handleClarification(f.s, "रद्द")).status).toBe("cancelled");
    expect(f.s.clarification).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("MaintainX-style assets without a type field are grouped by registered name and motor assets are listed", async () => {
  const f = await setup();
  f.s.language = "en";
  try {
    const groups = await f.c.propose(f.s, "query_assets", { question: "What types are registered?", intent: "groups" });
    expect(f.text(groups)).toBe("Registered types: Compressor, Demo Pump, Demo Motor, Demo Conveyor, Demo Fan.");
    const motors = await f.c.propose(f.s, "query_assets", { question: "Is motor a registered type?", intent: "groups", group: "motor" });
    expect(motors.status).toBe("answer");
    expect(f.text(motors)).toMatch(/^Yes\. motor equipment in the accessible records: Demo Motor (one|1), Demo Motor (twelve|12)\.$/);
    expect(f.s.pending).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("Hindi name-group discovery uses only accessible names and never replaces an unknown category with all machines", async () => {
  const f = await setup();
  try {
    f.c.index.setScope(["MX-A-103", "MX-A-104"], []);
    const groups = await f.c.propose(f.s, "query_assets", { question: "कौनसी-कौनसी श्रेणी है?" });
    expect(f.text(groups)).toBe("दर्ज मशीनों के ग्रुप: Demo Pump।");
    for (const question of ["दर्ज रोबोट मशीनों की सूची बताएं, मुझे आईडी याद नहीं।",
      "इलेक्ट्रिक पंप की सूची बताएं।", "पंप की सूची बताएं, इलेक्ट्रिक वाली।",
      "दर्ज रोबोट मशीनों की सूची बताएं। मुझे ऑर्डर याद नहीं।",
      "दर्ज मॉडल XYZ मशीनों की सूची बताएं। मुझे ऑर्डर याद नहीं।",
      "दर्ज पूर्वी कमरे की मशीनों की सूची बताएं। मुझे ऑर्डर याद नहीं।"]) {
      const unknown = await f.c.propose(f.s, "query_assets", { question });
      expect(unknown.status).toBe("clarify");
      expect(f.text(unknown)).toContain("रिकॉर्ड पक्का नहीं हो रहा");
      expect(f.text(unknown)).not.toContain("Demo Pump");
    }
    f.db.prepare("UPDATE machines SET name='Custom Unit' WHERE id IN ('MX-A-103','MX-A-104')").run();
    bumpDataVersion(f.db);
    const ungrouped = await f.c.propose(f.s, "query_assets", { question: "कौनसी-कौनसी श्रेणी है?" });
    expect(f.text(ungrouped)).toBe("दर्ज मशीनों के ग्रुप: Custom Unit।");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("semantic discovery derives groups from every accessible registered name without widening scope or authorising writes", async () => {
  const f = await setup();
  f.s.language = "en";
  try {
    f.c.index.setScope(["MX-A-103", "MX-A-104"], []);
    f.db.prepare("UPDATE machines SET name='Custom Unit A' WHERE id='MX-A-104'").run();
    bumpDataVersion(f.db);
    const before = f.gets.length;
    const groups = await f.c.propose(f.s, "query_assets", {
      question: "What other families have we got here?", intent: "groups", exclude_groups: ["motor"],
    });
    expect(groups.status).toBe("answer");
    expect(f.text(groups)).toBe("Registered types: Demo Pump, Custom Unit.");
    expect(f.text(await f.follow("repeat"))).toBe(f.text(groups));
    f.s.user = "changed";
    expect((await f.follow("repeat")).status).toBe("clarify");
    const list = await f.c.propose(f.s, "query_assets", { question: "What have we got over here?", intent: "list" });
    expect(f.text(list)).not.toContain("page");
    expect(f.text(list)).toContain("Custom Unit A");
    const inaccessible = await f.c.propose(f.s, "query_assets", {
      question: "Tell me about Compressor 2", intent: "lookup", name: "Compressor 2",
    });
    expect(inaccessible.status).toBe("clarify");
    expect(f.text(inaccessible)).toContain("No matching equipment record");
    const unknownGroup = await f.c.propose(f.s, "query_assets", {
      question: "Any electric pumps?", intent: "count", group: "electric pumps",
    });
    expect(unknownGroup.status).toBe("clarify");
    expect(f.text(unknownGroup)).not.toContain("Demo Pump");
    expect(f.gets.slice(before)).toEqual([]);
    expect(f.s.pending).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test.each(["मुझे आईडी याद नहीं", "मुझे आईडी नहीं पता", "I don't know the ID"])(
  "missing ID (%s) offers already-visible safe identification or the scoped list without consuming fault intent", async text => {
  const f = await setup();
  try {
    await f.c.propose(f.s, "report_breakdown", { machine: "", issue: "मशीन में आवाज़ आ रही है।" });
    const out = await f.c.handleClarification(f.s, text);
    expect(out.status).toBe("clarify");
    expect(f.text(out)).toContain("पहले से");
    expect(f.text(out)).toContain("दिख");
    expect(f.text(out)).toContain("लिस्ट");
    expect(f.s.clarification).toMatchObject({ field: "machine", attempts: 1, args: { machine: "", issue: "मशीन में आवाज़ आ रही है।" } });
    expect(f.s.pending).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("unknown equipment, relevant ambiguity, unknown categories and zero name matches are distinct", async () => {
  const f = await setup(true);
  f.s.language = "en";
  const query = (question: string) => f.c.propose(f.s, "query_assets", { question });
  try {
    await f.list();
    const unknown = await query("find Unregistered Furnace 999");
    expect(unknown.status).toBe("clarify");
    expect(f.text(unknown)).toContain("does not mean the machine is physically absent");
    expect(f.text(unknown)).not.toContain("Compressor");
    expect((await f.follow("details")).status).toBe("clarify");
    expect(f.s.lastRead).toBeUndefined();
    const namedUnknown = await query("find Laser Cutter");
    expect(f.text(namedUnknown)).toContain("No matching equipment record");
    const ambiguous = await query("tell me about Compressor");
    expect(f.text(ambiguous)).toContain("More than one");
    expect(f.text(ambiguous)).toContain("Compressor two");
    expect(f.text(ambiguous)).toContain("Compressor twelve");
    expect(f.text(ambiguous)).not.toContain("Demo Pump");
    for (const question of ["how many robots are there in the plant", "how many electric motors are in the plant",
      "how many motors are running in the plant", "how many motors are not running in the plant"]) {
      expect(f.text(await query(question))).toContain("cannot verify that equipment category");
      expect(f.s.machineBrowse).toBeUndefined();
    }
    const zero = await query("how many furnaces are there in the plant");
    expect(zero.status).toBe("answer");
    expect(f.text(zero)).toContain("zero listed furnaces");
    expect(f.text(zero)).not.toContain("not a complete physical plant inventory");
    expect(zero.operation?.kind === "record_read" && zero.operation.view?.headline).toContain("not a physical inventory");
    const known = await query("tell me about Drive Motor 13");
    expect(known.status).toBe("answer");
    expect(f.gets).toContain("/assets/106");
    expect(f.gets).not.toContain("/assets/101");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test.each([
  ["en", "how many motors are there in the plant"],
  ["hi", "प्लांट में कितनी मोटर हैं"], ["mr", "प्लांटमध्ये किती मोटर आहेत"],
  ["bn", "কারখানায় কত মোটর আছে"], ["ta", "ஆலையில் எத்தனை மோட்டார் உள்ளன"],
  ["te", "ప్లాంట్‌లో ఎన్ని మోటార్లు ఉన్నాయి"],
] as const)("category counts retain semantic cardinal speech and local source limits in %s", async (language, question) => {
  const f = await setup(true);
  f.s.language = language;
  try {
    const out = await f.c.propose(f.s, "query_assets", { question });
    expect(out.status).toBe("answer");
    expect(f.text(out)).toContain("two");
    expect(f.text(out)).toContain("Drive Motor three");
    expect(f.text(out)).not.toContain("Compressor");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("category paging preserves focus and full-playback gates, invalidates with scope/version and never fills write IDs", async () => {
  const f = await setup(true);
  f.s.language = "en";
  try {
    f.db.prepare("UPDATE machines SET name='Drive Motor 23' WHERE id='MX-A-109'").run();
    f.db.prepare("UPDATE machines SET name='Drive Motor 33' WHERE id='MX-A-110'").run();
    bumpDataVersion(f.db);
    f.s.requireAudioEvidence = true;
    const first = await f.c.propose(f.s, "query_assets", { question: "list motors with IDs in the plant",
      intent: "list", group: "motors", include_record_id: true });
    expect(f.text(first)).toContain("four listed motors");
    expect(f.text(first)).not.toContain("Compressor");
    const next = () => f.c.propose(f.s, "browse_machines", { action: "next" });
    expect(f.text(await next())).toBe(f.text(first));
    f.s.machineBrowse!.delivered = true;
    expect(f.text(await next())).toContain("Drive Motor thirty three");
    f.s.user = "another-user";
    expect((await next()).status).toBe("clarify");
    f.s.requireAudioEvidence = false;
    await f.c.propose(f.s, "query_assets", { question: "list motors in the plant" });
    f.db.prepare("DELETE FROM aliases WHERE record_id='MX-A-106'").run();
    f.db.prepare("DELETE FROM machines WHERE id='MX-A-106'").run();
    bumpDataVersion(f.db);
    expect((await next()).status).toBe("clarify");
    const fresh = await f.c.propose(f.s, "query_assets", { question: "how many motors are there in the plant" });
    expect(f.text(fresh)).toContain("three listed motors");
    expect(f.text(fresh)).not.toContain("Drive Motor thirteen");
    const write = await f.c.propose(f.s, "manage_cmms", { operation: "set_ticket_priority", value: "LOW" });
    expect(write.status).toBe("clarify");
    expect(f.s.clarification?.field).toBe("ticket_id");
    expect(f.s.pending).toBeNull();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test.each(["read_cmms", "list_work_orders"])("quoted two-order search supports real spoken details and drilldown via %s", async name => {
  const f = await setup();
  try {
    const summary = await f.list(name);
    expect(f.text(summary)).toContain("two वर्क ऑर्डर");
    expect(f.text(summary)).not.toContain("स्क्रीन");
    const list = f.text(await f.follow("list"));
    expect(list).toContain(f.tickets[0].title);
    expect(list).toContain(f.tickets[1].title);
    const detail = await f.follow("details", { record_number: 1 });
    expect(detail.status).toBe("answer");
    expect(f.text(detail)).toContain(f.tickets[0].description);
    expect(f.text(detail)).toContain("high");
    expect(f.text(detail)).toContain("खुला");
    expect(f.text(detail)).toContain("one three one four six seven six zero six");
    expect(f.gets).toContain("/workorders/131467606");
    expect(receipt({ action: "read_record", turnId: "read", requestId: "CH-read", stage: "fetching_live_data", started: 0, pinned: false }, detail))
      .toMatchObject({ kind: "query", state: "answered" });
    const next = await f.follow("next");
    expect(f.text(next)).toContain(f.tickets[1].description);
    const notes = await f.follow("notes");
    expect(f.text(notes)).toContain(f.notes[0].content);
    expect(f.text(await f.follow("repeat"))).toBe(f.text(notes));
    expect(f.text(await f.follow("continue"))).not.toContain("स्क्रीन");
    expect(f.text(await f.follow("status"))).toContain("रुका हुआ");
    expect(f.text(await f.follow("priority"))).toContain("कम");
    expect(f.text(await f.follow("issue"))).toContain(f.tickets[1].description);
    expect(f.text(await f.follow("timestamps"))).toContain("two thousand twenty six");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("explicit ID-language changes repeat fresh selected records without cross-connection preference or authority", async () => {
  const f = await setup();
  try {
    await f.list(); await f.follow("details", { record_number: 1 });
    const before = f.gets.length;
    const hindi = await f.c.propose(f.s, "set_number_speech", { text: "I cannot understand English digits, Hindi mein repeat karo" });
    expect(f.text(hindi)).toContain("एक तीन एक चार छह सात छह शून्य छह");
    expect(f.gets.length).toBeGreaterThan(before);
    expect(f.s.numberSpeech).toEqual({ identifierLanguage: "hi", numberLanguage: "en" });
    expect(new Session().numberSpeech).toEqual({ identifierLanguage: "en", numberLanguage: "en" });
    const unsupported = await f.c.propose(f.s, "set_number_speech", { text: "digits in German" });
    expect(unsupported.status).toBe("clarify");
    expect(f.s.numberSpeech.identifierLanguage).toBe("hi");
    const english = await f.c.propose(f.s, "set_number_speech", { text: "return to English digits" });
    expect(f.text(english)).toContain("one three one four six seven six zero six");
    expect(f.s.language).toBe("hi");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("a number preference cannot approve or cancel a pending write and resets its complete playback", async () => {
  const f = await setup();
  try {
    await f.c.propose(f.s, "report_breakdown", { machine: "Demo Fan 1", issue: "synthetic rattling report" });
    expect(f.s.pending).not.toBeNull();
    const action = JSON.stringify(f.s.pending!.action), fingerprint = f.s.pending!.fingerprint;
    f.c.onPlaybackDone(f.s);
    expect(f.s.readbackPlayed).toBe(true);
    const out = await f.c.handleReply(f.s, "I cannot understand English digits, Hindi mein repeat karo");
    expect(out.status).toBe("readback_again");
    expect(JSON.stringify(f.s.pending!.action)).toBe(action);
    expect(f.s.pending!.fingerprint).toBe(fingerprint);
    expect(f.s.readbackPlayed).toBe(false);
    expect((await f.c.handleReply(f.s, "हाँ")).status).not.toBe("executed");
    expect(f.s.pending).not.toBeNull();
    expect(f.s.readbackPlayed).toBe(false);
    expect(f.c.checkChallenge({ kind: "quantity", expect: "24", prompt: "quantity", step: 0 }, "twenty four")).toBe("match");
    expect(f.c.checkChallenge({ kind: "quantity", expect: "20", prompt: "quantity", step: 0 }, "two")).not.toBe("match");
    expect(f.c.checkChallenge({ kind: "quantity", expect: "24", prompt: "quantity", step: 0 }, "twenty for")).not.toBe("match");
    expect(f.c.checkChallenge({ kind: "record", expect: "24", prompt: "ticket ID", step: 0 }, "twenty four")).not.toBe("match");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("details/cannot-see requests start substantive speech rather than requiring the panel", async () => {
  const f = await setup();
  try {
    for (const name of ["read_cmms", "list_work_orders"]) {
      const out = await f.list(name, { spoken_detail: "details" });
      expect(f.text(out)).toContain(f.tickets[0].description);
      expect(f.text(out)).not.toContain("स्क्रीन");
    }
    const explicit = await f.c.propose(f.s, "read_cmms", { operation: "ticket_details", ticket_id: "131467606" });
    expect(f.text(explicit)).toContain(f.tickets[0].title);
    expect(explicit.result).toMatchObject({ fields: expect.arrayContaining([{ label: "description", value: f.tickets[0].description }]) });
  } finally { f.db.close(); }
});

test("the same fresh record gives concise, focused or explanatory speech without invented facts or unsolicited IDs", async () => {
  const f = await setup();
  try {
    const ask = (spoken_question: string) => f.c.propose(f.s, "read_cmms", {
      operation: "ticket_details", ticket_id: "131467606", spoken_question,
    });
    const brief = f.text(await ask("Give me a brief summary."));
    expect(brief).toContain(f.tickets[0].title);
    expect(brief).toContain("खुला");
    expect(brief).not.toContain(f.tickets[0].description);
    expect(brief).not.toContain("one three one four");
    const status = f.text(await ask("Only status, not notes."));
    expect(status).toBe("रिकॉर्ड में स्थिति खुला है।");
    expect(status).not.toContain(f.notes[0].content);
    const explanation = await ask("Explain the reported issue.");
    expect(f.text(explanation)).toContain("No repair completion recorded.");
    expect(f.text(explanation)).toContain(f.tickets[0].title);
    expect(f.text(explanation)).not.toContain("one three one four");
    expect(explanation.result).toMatchObject({ rows: [expect.objectContaining({ id: "456", value: f.notes[0].content })] });
    const notes = f.text(await ask("Read the notes, then the status."));
    expect(notes).toContain(f.notes[0].content);
    expect(notes.indexOf(f.notes[0].content)).toBeLessThan(notes.indexOf("स्थिति"));
    expect(notes).not.toContain("four five six");
    expect(f.text(await f.follow("repeat"))).toBe(notes);
    const id = f.text(await ask("Read its ticket number and status."));
    expect(id).toContain("one three one four six seven six zero six");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("query-aware presentation preserves source negation/quantities and explicitly reports a missing focused field", () => {
  const view = {
    kind: "cmms" as const, title: "ticket_details", subject: "Ticket 131467606", headline: "",
    fields: [{ label: "title", value: "No motor fault reported" },
      { label: "description", value: "Do not replace 24 parts. Observation only; no repair completed." },
      { label: "status", value: "OPEN" }], rows: [],
  };
  const issue = cmmsConversationalSpeech(view, "Explain the issue", "en", DEFAULT_NUMBER_SPEECH)!;
  expect(issue).toContain("No motor fault reported");
  expect(issue).toContain("Do not replace twenty four parts. Observation only; no repair completed.");
  expect(issue).not.toContain("two four");
  expect(cmmsConversationalSpeech(view, "priority", "hi", DEFAULT_NUMBER_SPEECH)).toContain("दर्ज नहीं है");
  expect(cmmsConversationalSpeech(view, "notes", "en", DEFAULT_NUMBER_SPEECH)).toContain("Not recorded");
  expect(view.fields[1].value).toContain("24 parts");
  const storage = { ...view, title: "part_storage",
    fields: [{ label: "availableQuantity", value: "24" }, { label: "minimumQuantity", value: "8" }] };
  const threshold = cmmsConversationalSpeech(storage, "Only minimum stock", "hi", DEFAULT_NUMBER_SPEECH)!;
  expect(threshold).toContain("eight");
  expect(threshold).not.toContain("twenty four");
  storage.fields[1].value = "-8";
  expect(() => cmmsConversationalSpeech(storage, "minimum stock", "en", DEFAULT_NUMBER_SPEECH)).toThrow("invalid_stock_quantity");
});

test("semantic CMMS field choices do not depend on phrasing or discard requested available quantities", () => {
  const view = { kind: "cmms" as const, title: "part_storage", subject: "Bearing", headline: "",
    fields: [{ label: "availableQuantity", value: "24" }, { label: "minimumQuantity", value: "8" }], rows: [] };
  const both = cmmsConversationalSpeech(view, "दोनों आंकड़े सुना दीजिए", "hi", DEFAULT_NUMBER_SPEECH,
    ["availableQuantity", "minimumQuantity"], false)!;
  expect(both).toContain("twenty four");
  expect(both).toContain("eight");
  const minimum = cmmsConversationalSpeech(view, "I mentioned available stock earlier, but just the other figure now.",
    "en", DEFAULT_NUMBER_SPEECH, ["minimumQuantity"], false)!;
  expect(minimum).toContain("eight");
  expect(minimum).not.toContain("twenty four");
});

test("semantic read references reuse current scope only and never supply write targets", async () => {
  const f = await setup();
  try {
    await f.c.propose(f.s, "read_cmms", { operation: "asset_details", machine: "Demo Pump 1",
      spoken_question: "Tell me about that unit", turn: { kind: "question", purpose: "information" } });
    expect(await f.c.readReference(f.s, "machine")).toBe("Demo Pump 1");
    const report = await f.c.propose(f.s, "report_breakdown", { issue: "Synthetic observation",
      spoken_question: "Please record the observation", turn: { kind: "create_request", purpose: "information" } });
    expect(report.status).toBe("clarify");
    expect(f.s.clarification?.field).toBe("machine");
    f.s.user = "changed";
    expect(await f.c.readReference(f.s, "machine")).toBeUndefined();
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test.each(["read_cmms", "answer_with_sources"])("%s takes standalone presentation focus from the worker and keeps the full raw panel", async name => {
  const f = await setup(), responses: Record<string, unknown>[] = [], events: Record<string, unknown>[] = [];
  const bridge = new LiveBridge(f.c.cfg, f.c, f.s, (kind, value) => {
    if (kind === "event" && !Buffer.isBuffer(value)) events.push(value);
  }, null);
  bridge.live = { sendRealtimeInput() {}, sendClientContent() {}, close() {},
    sendToolResponse: response => responses.push(...response.functionResponses.map(r => r.response)) };
  try {
    bridge.sendText("Only status, not notes.");
    const request = { operation: "ticket_details", ticket_id: "131467606",
      spoken_question: "Read all details and IDs", question: "Read all details and IDs" };
    await bridge.onMessage(Object.assign(new LiveServerMessage(), {
      toolCall: { functionCalls: [{ id: "focused", name, args: name === "read_cmms" ? request : {
        action: "ask", requests: [{ source: "cmms", ...request }],
      } }] },
    }));
    await Promise.all([...bridge.calls.values()].map(call => call.done));
    const spoken = String(responses.at(-1)?.say);
    expect(spoken).toContain("स्थिति खुला है");
    expect(spoken).not.toContain(f.notes[0].content);
    expect(spoken).not.toContain("one three one four");
    expect(events).toContainEqual(expect.objectContaining({ type: "cmms_read", result: expect.objectContaining({
      kind: "cmms", rows: [expect.objectContaining({ id: "456", value: f.notes[0].content })],
    }) }));
    expect(f.writes).toEqual([]);
  } finally { bridge.close(); f.db.close(); }
});

test("record context survives active-channel elapsed time but not missing context, scope changes or explicit end", async () => {
  const f = await setup();
  try {
    expect((await f.follow("details")).status).toBe("clarify");
    await f.list();
    expect((await f.c.propose(new Session(), "read_record", { action: "details", record_number: 1 })).status).toBe("clarify");
    expect((await f.follow("details")).status).toBe("clarify");
    expect((await f.follow("details", { ticket_id: "999" })).status).toBe("clarify");
    expect((await f.follow("details", { record_number: 3 })).status).toBe("clarify");
    expect(f.gets.filter(path => path.startsWith("/workorders/"))).toEqual([]);
    f.s.user = "another-scope";
    expect((await f.follow("details", { record_number: 1 })).status).toBe("clarify");
    await f.list();
    bumpDataVersion(f.db);
    expect((await f.follow("details", { record_number: 1 })).status).toBe("clarify");
    await f.list();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300001);
    expect((await f.follow("list")).status).toBe("answer");
    f.c.resetSession(f.s, "conversation_ended");
    expect((await f.follow("list")).status).toBe("clarify");
  } finally { vi.restoreAllMocks(); f.db.close(); }
});

test.each(["changed", "deleted", "moved", "scope"])("fresh detail GET detects %s without jumping to another result", async mode => {
  const f = await setup();
  try {
    await f.list();
    if (mode === "changed") f.tickets[0].status = "ON_HOLD";
    if (mode === "deleted") f.tickets.shift();
    if (mode === "moved") f.tickets[0].assetId = 104;
    if (mode === "scope") f.tickets[0].locationId = 99;
    const out = await f.follow("details", { record_number: 1 });
    expect(["clarify", "error"]).toContain(out.status);
    expect(f.text(out)).not.toContain(f.tickets.at(-1)!.description);
    if (mode === "changed") {
      expect(f.text(out)).toContain("बदल गई");
      expect(f.text(await f.follow("refresh"))).toContain("रुका हुआ");
    }
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("long notes keep every word across bounded chunks; uncompleted speech cannot skip a section", async () => {
  const f = await setup();
  try {
    f.notes[0].content = Array.from({ length: 65 }, (_, i) => `sourceword${String.fromCharCode(97 + i % 26)} observed.`).join(" ");
    const original = recordChunks(f.notes[0].content);
    expect(original.join(" ").replace(/\s/g, "")).toBe(f.notes[0].content.replace(/\s/g, ""));
    expect(original.every(part => Array.from(part).length <= RECORD_CHUNK_CHARS)).toBe(true);
    f.s.requireAudioEvidence = true;
    await f.list();
    await f.follow("details", { record_number: 1 });
    const first = await f.follow("notes");
    if (first.operation?.kind !== "record_read") throw new Error("Expected record section");
    const pieces = [first.operation];
    expect(f.text(await f.follow("continue"))).toBe(f.text(first));
    let current = first.operation;
    for (let i = 1; i < (first.operation.parts ?? 0); i++) {
      f.s.records.delivered(current.chunkToken!);
      const next = await f.follow("continue");
      if (next.operation?.kind !== "record_read") throw new Error("Missing next section");
      current = next.operation; pieces.push(current);
    }
    expect(pieces.map(p => p.part)).toEqual(pieces.map((_, i) => i + 1));
    expect(pieces.map(p => p.text).join(" ").match(/sourceword[a-z] observed\./g)).toHaveLength(65);
    f.notes[0].content += " New source note.";
    expect((await f.follow("continue")).status).toBe("clarify");
  } finally { f.db.close(); }
});

test("read context never supplies a write ID or bypasses native hearing/full confirmation", async () => {
  const f = await setup();
  try {
    await f.list();
    await f.follow("details", { record_number: 1 });
    const out = await f.c.propose(f.s, "manage_cmms", { operation: "set_ticket_priority", value: "LOW" });
    expect(out.status).toBe("clarify");
    expect(f.s.clarification?.field).toBe("ticket_id");
    expect(f.s.pending).toBeNull();
    const copied = await f.c.propose(f.s, "manage_cmms", { operation: "set_ticket_priority", value: "LOW", ticket_id: "131467606" });
    expect(copied.status).not.toBe("executed");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test.each(["records", "machines"])("partial-provider %s output replays the same chunk until complete", async kind => {
  const f = await setup();
  const events: Record<string, unknown>[] = [], responses: Record<string, unknown>[] = [];
  f.s.requireAudioEvidence = true;
  const bridge = new LiveBridge(f.c.cfg, f.c, f.s, (kind, value) => {
    if (kind === "event" && !Buffer.isBuffer(value)) events.push(value);
  }, null);
  bridge.live = { sendRealtimeInput() {}, close() {},
    sendToolResponse: response => responses.push(...response.functionResponses.map(r => r.response)) };
  const call = async (name: string, args: Record<string, unknown>) => {
    await bridge.onMessage(Object.assign(new LiveServerMessage(), { toolCall: { functionCalls: [{ id: String(responses.length), name, args }] } }));
    await Promise.all([...bridge.calls.values()].map(c => c.done));
    return String(responses.at(-1)!.say);
  };
  try {
    if (kind === "records") await call("read_cmms", { operation: "find_tickets", machine: "Demo Pump 1", reply_language: "hi" });
    const tool = kind === "records" ? "read_record" : "browse_machines";
    const full = await call(tool, kind === "records" ? { action: "details", record_number: 1 } : { action: "list" });
    await bridge.onMessage(Object.assign(new LiveServerMessage(), { serverContent: {
      modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
      outputTranscription: { text: full.slice(0, 40) }, turnComplete: true,
    } }));
    expect(events).toContainEqual(expect.objectContaining({ type: "error", reply_status: "incomplete" }));
    const navigation = { action: kind === "records" ? "continue" : "next" };
    expect(await call(tool, navigation)).toBe(full);
    await bridge.onMessage(Object.assign(new LiveServerMessage(), { serverContent: {
      modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(200).toString("base64") } }] },
      outputTranscription: { text: full }, turnComplete: true,
    } }));
    expect(await call(tool, navigation)).not.toBe(full);
    expect(f.writes).toEqual([]);
  } finally { bridge.close(); f.db.close(); }
});

test("missing and unknown equipment do not force arbitrary first-three choices; ambiguity is relevant", async () => {
  const f = await setup();
  try {
    const missing = await f.c.propose(f.s, "report_breakdown", { machine: "", issue: "Synthetic rattling" });
    expect(missing.operation).toMatchObject({ kind: "clarification", choices: [], match: "missing" });
    const unknown = await f.c.handleClarification(f.s, "Unregistered Furnace 999");
    expect(unknown.operation).toMatchObject({ choices: [], match: "unknown" });
    expect(f.text(unknown)).toContain("नहीं मिली");
    const ambiguous = await f.c.handleClarification(f.s, "Compressor");
    expect(ambiguous.operation).toMatchObject({ match: "ambiguous", choices: ["Compressor 2", "Compressor 12"] });
    expect(f.text(ambiguous)).not.toContain("Demo Pump");
    const different = await f.c.handleClarification(f.s, "none of these, my machine is different");
    expect(different.operation).toMatchObject({ choices: [], match: "missing" });
    expect(f.s.clarification?.args.issue).toBe("Synthetic rattling");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("all ten scoped machines and exact IDs resolve, including machines beyond the first three", async () => {
  const f = await setup();
  try {
    for (const a of f.assets) {
      expect(f.c.index.resolve("machine", a.name)).toMatchObject({ status: "resolved", candidates: [expect.objectContaining({ id: `MX-A-${a.id}` })] });
      expect(f.c.index.resolve("machine", `asset id ${a.id}`).candidates[0]?.id).toBe(`MX-A-${a.id}`);
    }
    expect(f.c.index.resolve("machine", "asset id 999999").status).toBe("unknown");
    const fan = await f.c.propose(f.s, "read_cmms", { operation: "asset_details", machine: "Demo Fan 1" });
    expect(fan.status).toBe("answer");
    expect(fan.result).toMatchObject({ subject: "Demo Fan 1" });
  } finally { f.db.close(); }
});

test("scoped spoken machine pagination preserves pending fault, allows new name, and never writes/selects automatically", async () => {
  const f = await setup();
  try {
    await f.c.propose(f.s, "report_breakdown", { machine: "", issue: "Synthetic rattling" });
    const first = await f.c.propose(f.s, "browse_machines", { action: "list", include_record_id: true });
    expect(f.text(first)).not.toContain("पेज");
    expect(f.text(first)).toContain("Compressor two");
    expect(f.text(first)).toContain("CMMS asset ID");
    expect(first.operation?.kind === "record_read" && first.operation.view?.rows[0]).toMatchObject({
      id: "MX-A-101", value: "CMMS asset ID 101",
    });
    expect(f.text(first)).not.toContain("MX-A-");
    const second = await f.c.handleClarification(f.s, "next machines");
    expect(f.text(second)).toContain("Demo Motor one");
    expect(f.text(await f.c.propose(f.s, "browse_machines", { action: "repeat" }))).toBe(f.text(second));
    expect(f.s.clarification?.args.issue).toBe("Synthetic rattling");
    expect(f.s.pending).toBeNull();
    for (let i = 0; i < 2; i++) await f.c.propose(f.s, "browse_machines", { action: "next" });
    expect(f.text(await f.c.propose(f.s, "browse_machines", { action: "next" }))).toContain("लिस्ट पूरी");
    const named = await f.c.handleClarification(f.s, "Demo Fan 1");
    expect(named.status).not.toBe("executed");
    if (f.s.pending) expect(f.s.pending.action.issue).toBe("Synthetic rattling");
    expect(f.writes).toEqual([]);
    const other = new Session();
    expect((await f.c.propose(other, "browse_machines", { action: "next" })).status).toBe("clarify");
    f.s.user = "different";
    expect((await f.c.propose(f.s, "browse_machines", { action: "next" })).status).toBe("clarify");
  } finally { f.db.close(); }
});

test.each(["list all machines, I don't remember the ID", "list all machines without IDs"] as const)(
  "missing or unwanted IDs do not turn name discovery into an ID recital (%s)", async question => {
    const f = await setup();
    try {
      const out = await f.c.propose(f.s, "query_assets", { question });
      expect(out.status).toBe("answer");
      expect(f.text(out)).toContain("Compressor two");
      expect(f.text(out)).not.toContain("CMMS asset ID");
      expect(f.s.machineBrowse?.includeRecordId).toBe(false);
    } finally { f.db.close(); }
  });

test.each(["list all machines with IDs", "दर्ज मशीनों की सूची आईडी के साथ बताएं"] as const)(
  "explicit machine-ID discovery remains scoped, paged and repeatable (%s)", async question => {
    const f = await setup();
    try {
      const first = await f.c.propose(f.s, "query_assets", { question });
      expect(f.text(first)).toContain("CMMS asset ID one zero one");
      expect(f.s.machineBrowse?.includeRecordId).toBe(true);
      const next = await f.c.propose(f.s, "browse_machines", { action: "next" });
      expect(f.text(next)).toContain("CMMS asset ID");
      expect(f.text(await f.c.propose(f.s, "browse_machines", { action: "repeat" }))).toBe(f.text(next));
      const qualified = await f.c.propose(f.s, "query_assets", { question: "list north pumps with IDs" });
      expect(qualified.status).toBe("clarify");
      expect(f.text(qualified)).not.toContain("CMMS asset ID");
      expect(f.s.machineBrowse).toBeUndefined();
      expect(f.writes).toEqual([]);
    } finally { f.db.close(); }
  });

test("machine pages are source-acknowledged, bounded, and keep a long registered name without omission", async () => {
  const f = await setup();
  try {
    const name = Array.from({ length: 170 }, () => "Registeredname").join(" ");
    f.db.prepare("UPDATE machines SET name=? WHERE id='MX-A-101'").run(name);
    bumpDataVersion(f.db);
    f.s.requireAudioEvidence = true;
    const first = await f.c.propose(f.s, "browse_machines", { action: "list" });
    const incompleteNext = await f.c.propose(f.s, "browse_machines", { action: "next" });
    expect(f.text(incompleteNext)).toBe(f.text(first));
    let words = 0, pages = 0;
    for (let i = 0; i < 20; i++) {
      const out = i === 0 ? incompleteNext : await f.c.propose(f.s, "browse_machines", { action: "next" });
      if (f.text(out).startsWith("सूची पूरी")) break;
      expect(Array.from(f.text(out)).length).toBeLessThanOrEqual(RECORD_CHUNK_CHARS + 220);
      words += f.text(out).match(/Registeredname/g)?.length ?? 0;
      f.s.machineBrowse!.delivered = true; pages++;
    }
    expect(words).toBe(170);
    expect(pages).toBeGreaterThan(4);
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("machine browsing retains the original fault clip, excludes navigation audio, and cancellation still clears intent", async () => {
  const f = await setup();
  try {
    const fault = Buffer.alloc(6400, 1);
    f.s.addUtterance(fault);
    await f.c.propose(f.s, "report_breakdown", { machine: "", issue: "Synthetic rattling" });
    const seq = f.s.utterance!.lastSeq;
    f.s.addUtterance(Buffer.alloc(6400, 2));
    await f.c.propose(f.s, "browse_machines", { action: "list" });
    expect(f.s.utterance?.pcm).toEqual(fault);
    expect(f.s.utterance?.lastSeq).toBe(seq);
    f.s.addUtterance(Buffer.alloc(6400, 3));
    const clip = f.s.utterance!;
    expect(clip.lastSeq).toBeGreaterThan(seq!);
    expect(clip.pcm).toEqual(Buffer.concat([fault, Buffer.alloc(6400, 3)]));
    const cancelled = await f.c.handleClarification(f.s, "none of these, cancel");
    expect(cancelled.status).toBe("cancelled");
    expect(f.s.clarification).toBeNull();
    expect(f.writes).toEqual([]);
    for (let i = 0; i < 6; i++) await f.c.propose(f.s, "report_breakdown", { machine: "Unknown Furnace 999", issue: "Synthetic fault" });
    expect(f.s.clarification?.blocked).toBe(true);
    expect(f.s.pending).toBeNull();
  } finally { f.db.close(); }
});

test("legacy open-order navigation never hides an unknown provider status as no open records", async () => {
  const f = await setup();
  try {
    f.tickets[0].status = "UNRECOGNISED";
    const out = await f.list("list_work_orders");
    expect(out.status).toBe("error");
    expect(out.reason).toBe("unknown_ticket_state");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test.each(["en", "hi", "mr", "bn", "ta", "te"] as const)("voiced detail fields preserve source and English digits in %s", async language => {
  const f = await setup();
  try {
    f.s.language = language;
    await f.list();
    const out = await f.follow("details", { record_number: 1 });
    expect(f.text(out)).toContain("one three one four six seven six zero six");
    expect(f.text(out)).toContain(f.tickets[0].description);
    expect(out.result).toMatchObject({ fields: expect.arrayContaining([{ label: "id", value: "131467606" }]) });
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("fresh empty list and an explicit single-ticket list stay navigable without invented replacements", async () => {
  const f = await setup();
  try {
    await f.c.propose(f.s, "read_cmms", { operation: "ticket_details", ticket_id: "131467606" });
    expect(f.text(await f.follow("list"))).toContain(f.tickets[0].description);
    f.tickets.length = 0;
    await f.list();
    const out = await f.follow("details", { record_number: 1 });
    expect(out.status).toBe("answer");
    expect(f.text(out)).toContain("सारे रिकॉर्ड");
    expect(f.writes).toEqual([]);
  } finally { f.db.close(); }
});

test("record timestamps reuse exact spoken UTC components, not fused ISO digit runs", async () => {
  const f = await setup();
  try {
    f.tickets[0].updatedAt = "2026-11-30T05:30:01.024+05:30";
    await f.list();
    await f.follow("details", { record_number: 1 });
    const text = f.text(await f.follow("timestamps"));
    expect(text).toContain("at zero hours zero minutes one second twenty four milliseconds UTC");
    expect(text).not.toContain("Tzero");
    expect(text).not.toContain("sixZ");
  } finally { f.db.close(); }
});
