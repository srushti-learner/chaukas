import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, test } from "vitest";

const html = readFileSync(new URL("../client/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
const controller = readFileSync(new URL("../client/playback-queue.js", import.meta.url), "utf8") + "\n" + script.slice(0, script.lastIndexOf("\ninitLocalApp().catch"));
type ResponseValue = { status?: number; body: unknown };
type Route = (url: string, init: RequestInit) => ResponseValue | undefined | Promise<ResponseValue | undefined>;
class Element {
  private text = "";
  children: Element[] = [];
  value = "";
  checked = false;
  selected = false;
  disabled = false;
  hidden = false;
  open = false;
  inert = false;
  tagName: string;
  className = "";
  files: File[] = [];
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  style = { setProperty: () => {} };
  onclick?: () => unknown;
  onchange?: () => unknown;
  onkeydown?: (event: unknown) => unknown;
  classList = { add: () => {} };
  constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(text: string) { this.text = text; this.children = []; }
  get options() { return this.children; }
  get selectedOptions() { return this.children.filter(child => child.selected); }
  append(...children: Element[]) { this.children.push(...children); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  focus() {}
}
function fixture(role: "worker" | "engineer" | "admin" = "worker", engineer = role === "engineer") {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const plant = { role, engineer, tenant: "plant-a", site: "site-a",
    assets: [{ id: "MCH-1", name: "Press <one>" }], parts: [{ id: "PART-1", name: "Bearing" }],
    permissions: { requestsCreate: role === "worker", requestsReview: engineer, documentsUpload: engineer,
      documentsApprove: engineer, peopleManage: role === "admin", cmmsRead: engineer },
    admissionNotice: "Separate operator admission required." };
  const config = { mode: "cloud-run", plantDemoEnabled: true, documentsEnabled: true, voiceEnabled: true, weatherLocationEnabled: false };
  const enterpriseStatus = { status: "unconfigured", syntheticOnly: true, draftOnly: true, message: "Enterprise review not configured." };
  const writeStatus = { enabled: false, mode: "synthetic", syntheticOnly: true, singleAccountSyntheticDemo: false, operations: ["set_ticket_priority"] };
  const requestStatus = { prototypeSelfApprovalEnabled: false };
  const knowledge = { tenant: "plant-a", site: "site-a", groups: ["engineers"], assets: ["MCH-1"] };
  const requests = [{ id: 8, kind: "maintenance", asset: "MCH-1", requester: "worker@example.test",
    status: "pending", reason: null as string | null, decided_by: null as string | null, created_at: 1700000000, decided_at: null as number | null,
    payload: { issue: "<img src=x onerror=alert(1)>" }, version: 3, notice_status: "unannounced", vendor_ticket_id: null as number | null,
    cmms: null as { state: string; receipt: { say: string; ok?: boolean } | null } | null,
    decisionEligibility: { approve: true, reject: true, message: "An engineer reason is required." },
    enterpriseReview: { eligible: false, message: "Not eligible for the current synthetic qualification." },
    demoSelfReviewEligible: false, prototypeSelfApprovalEligible: false, reviewMode: "independent" }];
  const person = { id: "person/1", email: "worker@example.test", role: "worker", engineer: false,
    assets: ["MCH-1"], parts: ["PART-1"], enabled: true, version: 6, status: "pending_admission",
    admission: "pending", admissionError: null as string | null };
  const manifest = { title: "Plant <manual>", revision: "2", documentId: "manual" };
  const reviewed = { id: "doc-1", manifest, checksum: "sha256-reviewed", status: "awaiting_approval",
    chunks: [{ page: 1, text: "<script>unsafe()</script> extracted plant text" }] };
  const calls: { url: string; init: RequestInit; body?: Record<string, unknown> }[] = [];
  let override: Route | undefined;
  const context = vm.createContext({
    document: { getElementById: element, createElement: (tag: string) => new Element(tag), body: new Element("body") },
    fetch: async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const result = (override ? await override(url, init) : undefined) ?? {
        body: url === "/config" ? config : url === "/api/v1/plant/context" ? plant
          : url === "/api/v1/knowledge/context" ? knowledge
          : url.startsWith("/api/v1/plant/requests?") ? { requests, ...requestStatus }
          : url === "/api/v1/plant/enterprise/status" ? enterpriseStatus
          : url === "/api/v1/plant/cmms/write/status" ? writeStatus
          : url === "/api/v1/plant/people" ? { people: [person], admissionNotice: plant.admissionNotice }
          : url === "/api/v1/knowledge/documents" ? { documents: [{ ...reviewed, document_id: "doc-1" }] }
          : url === "/api/v1/knowledge/documents/doc-1" ? reviewed : { status: "indexing" },
      };
      return { status: result.status || 200, ok: (result.status || 200) < 400, json: async () => JSON.parse(JSON.stringify(result.body)) };
    },
    AbortController, AbortSignal, URL, URLSearchParams, Date, setTimeout, clearTimeout, btoa,
    location: { protocol: "https:", host: "plant.test" }, WebSocket: { OPEN: 1 },
  });
  vm.runInContext(controller, context);
  return { context, element, calls, plant, config, requests, person, reviewed, enterpriseStatus, writeStatus, requestStatus,
    run: (source: string) => vm.runInContext(source, context),
    route: (route: Route) => { override = route; },
    init: () => vm.runInContext("cloudMode = plantDemoEnabled = true; initPlantBoard({documentsEnabled:true});", context) };
}
const buttons = (element: Element) => element.children.filter(child => child.tagName === "BUTTON");
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("voice shows a recorded internal request, not missing input or a vendor ticket, and retains it on stop", async () => {
  const client = fixture("worker"); await client.init();
  client.run(`onServer({data:JSON.stringify({type:"work_status",request_id:"CH-internal",turn_id:"confirm",
    sequence:1,stage:"recorded_for_review",elapsed_ms:12})});
    onServer({data:JSON.stringify({type:"receipt",request_id:"CH-internal",turn_id:"confirm",
    kind:"internal_request",provider:"Chaukas",state:"recorded_for_review",internal_request_id:21,timestamp:"2026-12-03T00:00:00Z"})})`);
  expect(client.element("work-stage").textContent).toBe("Internal request recorded; engineer decision is separate");
  expect(client.element("receipts").textContent).toContain("internal request 21 recorded for engineer review");
  expect(client.element("receipts").textContent).toContain("not approval, a CMMS ticket or physical clearance");
  expect(client.element("receipts").textContent).not.toMatch(/needs_input|Verified MaintainX/);
  client.run("stop()");
  expect(client.element("work-stage").textContent).toBe("Internal request recorded; engineer decision is separate");
  await tick();
});

test("ordinary voice clarifications and reads do not accumulate technical request receipts", () => {
  const client = fixture();
  client.run(`onServer({data:JSON.stringify({type:"work_status",request_id:"CH-private",turn_id:"private",
    sequence:1,stage:"fetching_live_data",elapsed_ms:2000})})`);
  expect(client.element("work-detail").textContent).toBe("2s elapsed");
  expect(client.element("work-detail").textContent).not.toContain("CH-private");
  client.element("receipts").hidden = true;
  for (const [kind, state] of [["request", "needs_input"], ["query", "answered"]]) {
    client.run(`onServer({data:JSON.stringify({type:"receipt",request_id:"CH-private",turn_id:"private",
      kind:${JSON.stringify(kind)},state:${JSON.stringify(state)},timestamp:"private"})})`);
  }
  expect(client.element("receipts").textContent).toBe("");
  expect(client.element("receipts").hidden).toBe(true);
  client.run(`onServer({data:JSON.stringify({type:"work_status",request_id:"CH-private",turn_id:"private",
    sequence:2,stage:"needs_input",elapsed_ms:2000})})`);
  expect(client.element("work-status").hidden).toBe(true);
  expect(client.element("trace").textContent).toContain("CH-private");
});

test("an uncertain submission stays visible without a technical ID dump or a false success", () => {
  const client = fixture();
  client.run(`onServer({data:JSON.stringify({type:"receipt",request_id:"CH-private",turn_id:"private",
    kind:"request",state:"unknown",timestamp:"private"})})`);
  expect(client.element("receipts").textContent).toContain("Submission not confirmed");
  expect(client.element("receipts").textContent).toContain("Check its status before trying again");
  expect(client.element("receipts").textContent).not.toMatch(/CH-private|Trace|private/);
});

test("verified vendor receipts still show the business record without correlation IDs", () => {
  const client = fixture();
  client.run(`onServer({data:JSON.stringify({type:"receipt",request_id:"CH-private",turn_id:"private",
    kind:"work_order",state:"confirmed",provider:"MaintainX",record_id:123,vendor_status:"OPEN",timestamp:"private"})})`);
  expect(client.element("receipts").hidden).toBe(false);
  expect(client.element("receipts").textContent).toContain("Verified MaintainX work order 123 (OPEN)");
  expect(client.element("receipts").textContent).toContain("Not engineer approval");
  expect(client.element("receipts").textContent).not.toMatch(/CH-private|Trace|private/);
});
test("self-approval is labelled naturally only from server-owned status and per-request eligibility", async () => {
  const client = fixture("admin", true);
  client.writeStatus.enabled = client.writeStatus.singleAccountSyntheticDemo = true;
  client.requests[0].demoSelfReviewEligible = true;
  await client.init();
  expect(client.element("board-demo-self-review").hidden).toBe(false);
  expect(client.element("board-demo-self-review").textContent).toContain("not independent review");
  expect(client.element("board-request-list").textContent).toContain("Self-approval: not independent review");
  expect(client.element("board-request-list").textContent).not.toMatch(/synthetic demo/i);
  expect(buttons(client.element("board-request-list").children[0]).map(button => button.textContent))
    .toContain("Approve own request");
  client.requests[0].demoSelfReviewEligible = false;
  await client.element("board-requests-refresh").onclick?.();
  expect(buttons(client.element("board-request-list").children[0]).map(button => button.textContent))
    .toContain("Approve request");
  expect(client.element("board-request-list").textContent).not.toContain("Approve own request");
  client.requests[0].status = "approved"; client.requests[0].reviewMode = "single-account-synthetic-demo";
  await client.element("board-requests-refresh").onclick?.();
  expect(client.element("board-reviewed-list").textContent).toContain("Self-approval: not independent review");
  client.run("clearPlantBoard()");
  expect(client.element("board-demo-self-review").hidden).toBe(true);
  expect(client.element("board-demo-self-review").textContent).toBe("");
  const ordinary = fixture("engineer"); ordinary.writeStatus.enabled = true;
  await ordinary.init();
  expect(ordinary.element("board-demo-self-review").hidden).toBe(true);
});

test("prototype self-approval is labelled independently of CMMS writes and never enables self-rejection or transfer", async () => {
  const client = fixture("engineer");
  client.requestStatus.prototypeSelfApprovalEnabled = true;
  client.requests[0].prototypeSelfApprovalEligible = true;
  client.requests[0].decisionEligibility = { approve: true, reject: false, message: "Prototype self-approval only; not independent review." };
  await client.init();
  const row = client.element("board-request-list").children[0];
  expect(row.textContent).toContain("Self-approval: not independent review");
  expect(buttons(row).find(button => button.textContent === "Approve own request")?.disabled).toBe(false);
  expect(buttons(row).find(button => button.textContent === "Reject request")?.disabled).toBe(true);
  expect(client.element("board-cmms-writes").hidden).toBe(true);
  expect(client.element("enterprise-prepare").disabled).toBe(true);
  expect(client.element("board-prototype-self-approval").hidden).toBe(false);
  expect(client.element("board-prototype-self-approval").textContent).toContain("does not enable CMMS dispatch or Enterprise transfer");
  client.writeStatus.enabled = client.writeStatus.singleAccountSyntheticDemo = true;
  await client.run("refreshCmmsWriteStatus()");
  expect(client.element("board-demo-self-review").textContent).toContain("does not widen CMMS rights");
  expect(client.element("board-demo-self-review").textContent).not.toContain("Normal requests and self-rejection still require");
  client.requests[0].prototypeSelfApprovalEligible = false;
  client.requests[0].status = "approved"; client.requests[0].reviewMode = "prototype-self-approval";
  await client.element("board-requests-refresh").onclick?.();
  expect(client.element("board-reviewed-list").textContent).toContain("Self-approval: not independent review");
  expect(client.element("board-reviewed-list").textContent).not.toContain("Single-account synthetic demo");
  client.requests[0].status = "pending"; client.requests[0].reviewMode = "independent";
  client.requestStatus.prototypeSelfApprovalEnabled = false;
  client.requests[0].decisionEligibility.approve = false;
  await client.element("board-requests-refresh").onclick?.();
  expect(buttons(client.element("board-request-list").children[0]).find(button => button.textContent === "Approve request")?.disabled).toBe(true);
  expect(client.element("board-prototype-self-approval").hidden).toBe(true);
  client.run("clearPlantBoard()");
  expect(client.element("board-prototype-self-approval").textContent).toBe("");
});

test("engineer CMMS controls require an exact preview and explicit confirmation, not internal-request approval", async () => {
  const client = fixture("engineer"); client.writeStatus.enabled = true;
  await client.init();
  client.run('boardTab("cmms")');
  expect(client.element("workspace-description").textContent).toContain("Engineer writes are separately gated");
  expect(client.element("workspace-description").textContent).not.toContain("No vendor writes");
  client.route(url => ({ body: url.endsWith("/preview")
    ? { input: { operation: "set_ticket_priority", ticketId: "123", value: "HIGH" }, digest: "server-digest",
      preview: { operation: "set_ticket_priority", before: "LOW", after: "HIGH" }, message: "Preview only" }
    : url.endsWith("/submit") ? { ok: false, kind: "unknown", externalId: "chaukas-edit-marker", say: "Outcome unknown. Do not retry." }
    : { operations: [], message: "Recorded outcomes only." } }));
  expect(client.element("board-cmms-writes").hidden).toBe(false);
  client.element("board-write-operation").value = "set_ticket_priority";
  client.element("board-write-id").value = "123"; client.element("board-write-value").value = "HIGH";
  await client.element("board-write-preview").onclick?.();
  expect(client.element("board-write-result").textContent).toContain("before: LOW");
  await client.element("board-write-submit").onclick?.();
  expect(client.calls.filter(call => call.url.endsWith("/write/submit"))).toHaveLength(0);
  client.element("board-write-confirmed").checked = true;
  await client.element("board-write-submit").onclick?.();
  expect(client.calls.find(call => call.url.endsWith("/write/submit"))?.body).toMatchObject({ digest: "server-digest", confirmed: true });
  expect(client.calls.some(call => call.url.endsWith("/write/requests") || call.url.endsWith("/decision"))).toBe(false);
  expect(client.element("board-write-result").textContent).toContain("No verified success");
  client.run("clearPlantBoard()");
  expect(client.element("board-cmms-writes").hidden).toBe(true);
  expect(client.element("board-write-result").textContent).toBe("");
  expect(client.run("boardWritePreview")).toBeUndefined();
});

test.each(["worker", "admin"] as const)("%s never gets engineer vendor-edit controls", async role => {
  const client = fixture(role); client.writeStatus.enabled = true;
  await client.init();
  expect(client.run("boardWritesEnabled")).toBe(false);
  expect(client.calls.some(call => call.url.includes("/cmms/write"))).toBe(false);
});

test("worker board keeps voice, transcript and safe request proposals, without maintenance or admin controls", async () => {
  const client = fixture();
  await client.init();
  expect(client.element("board-tabs").textContent).toBe("ConversationMy requests");
  expect(client.element("assistant-panel").hidden).toBe(false);
  expect(client.element("workspace-plant").textContent).toBe("plant-a / site-a");
  client.run('boardTab("history")');
  expect(client.element("workspace-view").textContent).toBe("Conversation");
  expect(client.element("transcript-panel").open).toBe(true);
  expect(client.element("board-request-list").textContent).toContain("<img src=x onerror=alert(1)>");
  expect(client.element("board-request-list").textContent).toContain("Approving doesn't create a MaintainX work order or clear anyone to start work");
  expect(buttons(client.element("board-request-list").children[0])).toHaveLength(0);
  expect(client.calls.map(call => call.url)).not.toContain("/api/v1/plant/people");
  expect(client.calls.every(call => !call.init.method)).toBe(true);
  expect(html).toContain('id="start"');
  expect(html).toContain('id="knowledge-ask"');
  expect(html).toContain('id="knowledge-sources"');
});

test("workspace navigation follows the available role tabs and switches the redesigned view", async () => {
  const worker = fixture();
  await worker.init();
  expect(worker.element("nav-conversation").hidden).toBe(false);
  expect(worker.element("upload-link").hidden).toBe(true);
  expect(worker.element("mobile-advanced").hidden).toBe(true);
  expect(worker.element("application").dataset.boardView).toBe("false");
  worker.run('boardTab("requests")');
  expect(worker.element("application").dataset.boardView).toBe("true");
  worker.run('boardTab("conversation")');
  expect(worker.element("application").dataset.boardView).toBe("false");

  const admin = fixture("admin");
  await admin.init();
  expect(admin.element("nav-conversation").hidden).toBe(true);
  expect(admin.element("mobile-keyboard").hidden).toBe(true);
  expect(admin.element("application").dataset.boardView).toBe("true");

  const engineer = fixture("engineer");
  await engineer.init();
  expect(engineer.element("upload-link").hidden).toBe(false);
  expect(engineer.element("feature-documents").hidden).toBe(false);
});

test("plain admin only receives People / Plant access, and engineer authority is explicit for admin", async () => {
  const client = fixture("admin");
  await client.init();
  expect(client.element("board-tabs").textContent).toBe("People / Plant access");
  expect(client.element("assistant-panel").hidden).toBe(true);
  client.run('boardTab("conversation")');
  expect(client.element("assistant-panel").hidden).toBe(true);
  expect(client.calls.some(call => call.url.startsWith("/api/v1/plant/requests"))).toBe(false);
  expect(client.element("board-people-list").textContent).toContain("Separate Google/IAP operator admission required");
  expect(client.element("board-person-plant").textContent).toBe("Fixed plant: plant-a / site-a");
  client.element("board-person-email").value = "new@example.test";
  client.element("board-person-role").value = "admin";
  client.element("board-person-role").onchange?.();
  expect(client.element("board-person-engineer").checked).toBe(false);
  await client.element("board-person-save").onclick?.();
  const create = client.calls.find(call => call.init.method === "POST")!;
  expect(create.body).toEqual({ email: "new@example.test", role: "admin", engineer: false });
  expect(create.body).not.toHaveProperty("tenant");
  expect(html).not.toMatch(/board-person-assets|board-person-parts/);
  expect(client.element("board-people-list").textContent).toContain("Plant-wide access according to role");
  const dual = fixture("admin", true);
  await dual.init();
  expect(dual.element("board-tabs").textContent).toBe("ConversationEngineer reviewCMMSDocumentsPeople / Plant access");
  dual.run('boardTab("conversation")');
  expect(dual.element("assistant-panel").hidden).toBe(false);
});

test("request and history dates convert API epoch seconds to contemporary local dates", async () => {
  const client = fixture("engineer");
  const created = Date.UTC(2026, 11, 2, 12, 30) / 1000, decided = created + 120;
  client.requests[0].created_at = created;
  await client.init();
  const createdText = `Created ${new Date(created * 1000).toLocaleString()}`;
  expect(client.element("board-request-list").textContent).toContain(createdText);
  expect(client.element("board-request-list").textContent).not.toContain("1970");
  client.requests[0].status = "approved";
  client.requests[0].decided_at = decided;
  await client.run("refreshBoardRequests()");
  expect(client.element("board-reviewed-list").textContent)
    .toContain(`${createdText} · Decided ${new Date(decided * 1000).toLocaleString()}`);
  expect(client.element("board-reviewed-list").textContent).not.toContain("1970");
});

test("engineer decisions send exact version and reason, with conflicts and self-approval errors visible", async () => {
  const client = fixture("engineer");
  await client.init();
  expect(client.element("board-tabs").textContent).toBe("ConversationEngineer reviewCMMSDocuments");
  const row = client.element("board-request-list").children[0], approve = buttons(row)[0];
  await approve.onclick?.();
  expect(client.calls.some(call => call.init.method === "POST")).toBe(false);
  expect(client.element("board-status").textContent).toContain("reason");
  row.children.find(child => child.tagName === "LABEL")!.children[0].value = "Reviewed scope and issue";
  client.route(() => ({ status: 409, body: { message: "Self approval prohibited or revision changed." } }));
  await approve.onclick?.();
  expect(client.calls.find(call => call.url.endsWith("/decision"))?.body).toEqual({ decision: "approved", reason: "Reviewed scope and issue", version: 3 });
  expect(client.element("board-status").textContent).toContain("Self approval prohibited or revision changed");
  expect(approve.disabled).toBe(false);
});

test("approval stays visible on Engineer review, and CMMS dispatch still needs its own fresh preview and confirmation", async () => {
  const client = fixture("engineer"); client.writeStatus.enabled = true;
  client.writeStatus.operations.push("create_work_order");
  await client.init();
  client.route((url, init) => {
    if (url.endsWith("/decision")) {
      Object.assign(client.requests[0], { status: "approved", version: 4, reason: "Human reviewed", decided_by: "engineer", decided_at: 1700000020 });
      return { body: { id: 8, status: "approved", message: "Internal review only. No CMMS change." } };
    }
    if (url.endsWith("/cmms/preview")) return { body: { preview: { name: "create_work_order" }, digest: "fresh-exact-digest", message: "Preview only" } };
    if (url.endsWith("/cmms/submit")) {
      client.requests[0].cmms = { state: "verified", receipt: { ok: true, say: "MaintainX work order 123 verified" } };
      client.requests[0].vendor_ticket_id = 123;
      return { body: { ok: true, say: "MaintainX work order 123 verified" } };
    }
    if (url.startsWith("/api/v1/plant/cmms?")) return { body: { title: "Ticket", subject: "123", headline: "ON_HOLD; HIGH", rows: [],
      fields: [{ label: "status", value: "ON_HOLD" }, { label: "priority", value: "HIGH" }, { label: "type", value: "PREVENTIVE" }] } };
    return undefined;
  });
  const pending = client.element("board-request-list").children[0];
  pending.children.find(child => child.tagName === "LABEL")!.children[0].value = "Human reviewed";
  await buttons(pending)[0].onclick?.();
  expect(client.element("workspace-view").textContent).toBe("Engineer review");
  expect(client.element("board-request-list").textContent).not.toContain("Request 8");
  expect(client.element("board-reviewed-list").textContent).toContain("Approved");
  expect(client.element("board-reviewed-list").textContent).toContain("CMMS dispatch: Not dispatched");
  expect(client.element("board-reviewed-list").textContent).toContain("Request 8 approved.");
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(1);
  const row = client.element("board-reviewed-list").children[0];
  await buttons(row).find(button => button.textContent.includes("Preview approved"))!.onclick?.();
  const controls = row.children.find(child => child.tagName === "DIV")!;
  await buttons(controls)[0].onclick?.();
  expect(client.calls.filter(call => call.url.endsWith("/cmms/submit"))).toHaveLength(0);
  controls.children.find(child => child.tagName === "LABEL")!.children[0].checked = true;
  await buttons(controls)[0].onclick?.();
  expect(client.calls.find(call => call.url.endsWith("/cmms/submit"))?.body).toEqual({ digest: "fresh-exact-digest", confirmed: true });
  expect(client.element("board-reviewed-list").textContent).toContain("CMMS dispatch: Verified");
  expect(client.element("board-reviewed-list").textContent).toContain("MaintainX work order 123 verified");
  const linked = buttons(client.element("board-reviewed-list").children[0]).find(button => button.textContent.includes("Read linked"))!;
  await linked.onclick?.();
  expect(client.element("board-cmms-state").children[0].className).toContain("state-pending");
  expect(client.element("board-cmms-state").textContent).toBe("CMMS ticket: On hold");
  expect(client.element("board-cmms-result").textContent).toContain("priority: HIGH");
  expect(client.element("board-cmms-result").textContent).toContain("type: PREVENTIVE");
});

test("an enabled edit policy does not advertise work-order dispatch when create_work_order is absent", async () => {
  const client = fixture("engineer"); client.writeStatus.enabled = true;
  Object.assign(client.requests[0], { status: "approved", reason: "Reviewed", decided_by: "engineer" });
  await client.init();
  const row = client.element("board-reviewed-list").children[0];
  expect(row.textContent).toContain("unavailable in the current write configuration");
  expect(buttons(row).some(button => button.textContent.includes("Preview approved"))).toBe(false);
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(0);
});

test("denied decisions remain visibly pending with persistent server feedback after refresh; self-review is disabled from server advice", async () => {
  const client = fixture("engineer");
  await client.init();
  client.route(url => url.endsWith("/decision") ? { status: 403, body: { message: "A different engineer must decide your request" } } : undefined);
  const row = client.element("board-request-list").children[0];
  row.children.find(child => child.tagName === "LABEL")!.children[0].value = "Requested review";
  await buttons(row)[0].onclick?.();
  await client.run("refreshBoardRequests()");
  expect(client.element("board-request-list").textContent).toContain("Pending review");
  expect(client.element("board-request-list").textContent).toContain("decision not saved: A different engineer");
  expect(client.element("board-reviewed-list").textContent).not.toContain("Request 8");
  client.requests[0].decisionEligibility = { approve: false, reject: false, message: "Your own request is not eligible for synthetic self-review." };
  await client.run("refreshBoardRequests()");
  expect(client.element("board-request-list").textContent).toContain("not eligible for synthetic self-review");
  expect(buttons(client.element("board-request-list").children[0]).every(button => button.disabled)).toBe(true);
  const posts = client.calls.filter(call => call.init.method === "POST").length;
  await buttons(client.element("board-request-list").children[0])[0].onclick?.();
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(posts);
});

test("a saved decision with a failed refresh reports the saved state without repeating the decision", async () => {
  const client = fixture("engineer"); await client.init();
  client.route(url => url.endsWith("/decision") ? { body: { status: "rejected", message: "Internal decision saved" } }
    : url.startsWith("/api/v1/plant/requests?") ? { status: 503, body: { message: "List unavailable" } } : undefined);
  const row = client.element("board-request-list").children[0];
  row.children.find(child => child.tagName === "LABEL")!.children[0].value = "Need more evidence";
  const reject = buttons(row)[1];
  await reject.onclick?.(); await reject.onclick?.();
  expect(client.element("board-status").textContent).toContain("decision saved as rejected, but the list could not refresh");
  expect(reject.disabled).toBe(true);
  expect(client.calls.filter(call => call.url.endsWith("/decision"))).toHaveLength(1);
});

test.each(["not_dispatched", "dispatching", "verified", "unknown", "failed"])("labelled workflow badges render %s separately from internal approval and type", async state => {
  const client = fixture("engineer");
  client.requests[0].status = "approved";
  if (state !== "not_dispatched") client.requests[0].cmms = { state, receipt: null };
  await client.init();
  const row = client.element("board-reviewed-list").children[0], badges = row.children.filter(child => child.tagName === "SPAN");
  expect(badges[0].textContent).toBe("Request: Approved");
  expect(badges[0].className).toContain("state-approved");
  expect(badges[1].textContent).toContain("CMMS dispatch:");
  expect(badges[1].className).toContain(`state-${state === "not_dispatched" ? "neutral" : state}`);
});

test("request type chips count kinds within the status and toggle off to show every type", async () => {
  const client = fixture("engineer");
  client.requests[0].kind = "report_breakdown";
  client.requests.push({ ...client.requests[0], id: 9, kind: "request_part" });
  await client.init();
  const chips = () => client.element("board-request-filter").children;
  expect(chips().map(chip => chip.textContent)).toEqual(["Maintenance1", "Parts1"]);
  const [maintenance, parts] = client.element("board-request-list").children;
  expect(maintenance.textContent).toContain("Request 8 · Maintenance");
  await chips().find(chip => chip.textContent.startsWith("Parts"))!.onclick?.();
  expect([maintenance.hidden, parts.hidden]).toEqual([true, false]);
  await chips().find(chip => chip.textContent.startsWith("Parts"))!.onclick?.();
  expect([maintenance.hidden, parts.hidden]).toEqual([false, false]);
});

test("request cards start collapsed and stay open across refresh once expanded", async () => {
  const client = fixture("engineer");
  await client.init();
  const row = () => client.element("board-request-list").children[0];
  expect(row().dataset.open).toBe("false");
  await row().children[0].onclick?.();
  expect(row().dataset.open).toBe("true");
  await client.element("board-requests-refresh").onclick?.();
  expect(row().dataset.open).toBe("true");
});

test("ineligible Enterprise choices are labelled/disabled and cannot POST even if selected programmatically", async () => {
  const client = fixture("engineer");
  client.enterpriseStatus.status = "synthetic_qualification";
  await client.init();
  expect(client.element("enterprise-request").children[1].disabled).toBe(true);
  expect(client.element("enterprise-request").children[1].textContent).toContain("not eligible");
  expect(client.element("enterprise-status").textContent).toContain("No eligible request");
  expect(client.element("board-request-list").textContent).toContain("Not eligible for the current synthetic qualification");
  client.element("enterprise-request").value = "8";
  client.element("enterprise-request").onchange?.();
  await client.element("enterprise-prepare").onclick?.();
  expect(client.element("enterprise-prepare").disabled).toBe(true);
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(0);
});

test("compact engineer review keeps request details collapsed, raw payloads hidden, and prototype wording honest", async () => {
  const client = fixture("engineer");
  client.requestStatus.prototypeSelfApprovalEnabled = true;
  await client.init();
  expect(client.element("workspace-heading").textContent).toBe("Engineer review");
  expect(client.element("board-review-mode").textContent).toContain("not independent review");
  const row = client.element("board-request-list").children[0];
  expect(row.dataset.open).toBe("false");
  expect(row.textContent).toContain("Reported by");
  expect(row.textContent).not.toContain('"issue"');
  expect(html.match(/<details[^>]*id="knowledge-admin"[^>]*>/)?.[0]).not.toMatch(/\sopen(?:[=>\s])/);
  client.requests[0].status = "rejected"; client.requests[0].reason = "Need the exact inspection result";
  await client.run("refreshBoardRequests()");
  const reviewed = client.element("board-reviewed-list").children[0];
  expect(reviewed.textContent).toContain(client.requests[0].reason);
});

test("normal CMMS and Enterprise modes expose real controls without skipping exact transfer consent", async () => {
  const client = fixture("engineer");
  Object.assign(client.writeStatus, { enabled: true, mode: "normal", syntheticOnly: false });
  Object.assign(client.enterpriseStatus, { status: "normal_pinned", syntheticOnly: false });
  client.requests[0].enterpriseReview.eligible = true;
  await client.init();
  expect(client.element("board-cmms-writes").hidden).toBe(false);
  expect(client.element("board-write-mode").textContent).toBe("Operator-pinned scope");
  expect(client.element("enterprise-integration-status").textContent).toBe("Draft only");
  client.route(url => url.endsWith("/review/preview") ? { body: { requestId: 8, digest: "exact-input",
    context: { request: { reportedIssue: "Private inspection report" }, evidence: [{ quote: "Approved source text" }] }, message: "Exact transfer" } }
    : url.endsWith("/review") ? { status: 503, body: { message: "Provider unavailable; no draft." } } : undefined);
  await client.element("enterprise-prepare").onclick?.();
  expect(client.element("enterprise-transfer").hidden).toBe(false);
  expect(client.element("enterprise-preview").textContent).toContain("Private inspection report");
  expect(client.element("enterprise-preview").textContent).toContain("Approved source text");
  await client.element("enterprise-send").onclick?.();
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(0);
  client.element("enterprise-confirmed").checked = true;
  client.element("enterprise-confirmed").onchange?.();
  await client.element("enterprise-send").onclick?.();
  expect(client.calls.find(call => call.url.endsWith("/review"))?.body).toEqual({ digest: "exact-input", confirmed: true });
  expect(client.element("enterprise-status").textContent).toContain("Provider unavailable");
  expect(client.element("enterprise-preview").textContent).toBe("");
  expect(client.element("enterprise-transfer").hidden).toBe(true);
});

test("plant weather controls follow explicit server capability and clear location sharing on logout", async () => {
  const client = fixture("engineer"); client.config.weatherLocationEnabled = true;
  await client.run("initLocalApp()");
  expect(client.run("weatherLocationEnabled")).toBe(true);
  expect(client.element("weather-location-controls").hidden).toBe(false);
  client.run("stopForLogout()");
  expect(client.run("weatherLocation")).toBeUndefined();
});

test("successful assignment creation resets the form and keeps pending-admission feedback instead of a formatter exception or duplicate save", async () => {
  const client = fixture("admin"); await client.init();
  client.route((url, init) => {
    if (url === "/api/v1/plant/people" && init.method === "POST") {
      client.person.email = "new@example.test";
      return { status: 201, body: { id: "new-person", admissionJob: "not_started", admissionError: "operator approval needed" } };
    }
    return undefined;
  });
  client.element("board-person-email").value = "new@example.test";
  await client.element("board-person-save").onclick?.();
  expect(client.element("board-person-status").textContent).toContain("Plant assignment saved");
  expect(client.element("board-person-status").textContent).toContain("Admission job not confirmed");
  expect(client.element("board-person-status").textContent).not.toContain("not defined");
  expect(client.element("board-person-email").value).toBe("");
  expect(client.element("board-person-heading").textContent).toBe("Add plant assignment");
  expect(client.element("board-people-list").textContent).toContain("new@example.test");
  expect(client.element("board-people-list").textContent).toContain("Separate Google/IAP operator admission required");
  await client.element("board-person-save").onclick?.();
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(1);
});

test("duplicate create points to explicit Edit and stale selected versions disable save until reselected", async () => {
  const client = fixture("admin"); await client.init();
  client.route((url, init) => url === "/api/v1/plant/people" && init.method === "POST"
    ? { status: 409, body: { message: "This email already has a plant membership." } } : undefined);
  client.element("board-person-email").value = client.person.email;
  await client.element("board-person-save").onclick?.();
  expect(client.element("board-person-status").textContent).toContain("Select Edit assignment");
  expect(client.element("board-person-email").value).toBe("");
  expect(client.calls.some(call => call.init.method === "PATCH")).toBe(false);
  await buttons(client.element("board-people-list").children[0])[0].onclick?.();
  client.person.version = 7;
  await client.element("board-people-refresh").onclick?.();
  expect(client.element("board-person-save").disabled).toBe(true);
  expect(client.element("board-person-status").textContent).toContain("selected assignment changed");
  await client.element("board-person-save").onclick?.();
  expect(client.calls.some(call => call.init.method === "PATCH")).toBe(false);
  await buttons(client.element("board-people-list").children[0])[0].onclick?.();
  expect(client.element("board-person-save").disabled).toBe(false);
});

test("assignment save is single-flight and all local feedback is cleared on logout", async () => {
  const client = fixture("admin"); await client.init();
  let release!: (value: ResponseValue) => void;
  client.route((url, init) => url === "/api/v1/plant/people" && init.method === "POST"
    ? new Promise(resolve => { release = resolve; }) : undefined);
  client.element("board-person-email").value = "new@example.test";
  const first = client.element("board-person-save").onclick?.();
  await client.element("board-person-save").onclick?.();
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(1);
  release({ status: 201, body: { admissionJob: "requested" } }); await first;
  expect(client.element("board-person-status").textContent).toContain("not proof of a completed IAP grant");
  client.run("stopForLogout()");
  expect(client.element("board-person-status").textContent).toBe("");
  expect(client.element("board-reviewed-list").textContent).toBe("");
  expect(client.run("boardRequestMessages.size + enterpriseEligibility.size")).toBe(0);
});

test("a failed in-flight assignment save does not re-enable a version invalidated by refresh", async () => {
  const client = fixture("admin"); await client.init();
  await buttons(client.element("board-people-list").children[0])[0].onclick?.();
  let release!: (value: ResponseValue) => void;
  client.route((url, init) => url.startsWith("/api/v1/plant/people/") && init.method === "PATCH"
    ? new Promise(resolve => { release = resolve; }) : undefined);
  const save = client.element("board-person-save").onclick?.();
  client.person.version++;
  await client.element("board-people-refresh").onclick?.();
  release({ status: 503, body: { message: "Save unavailable; refresh before retrying." } }); await save;
  expect(client.element("board-person-save").disabled).toBe(true);
  expect(client.element("board-person-status").textContent).toContain("choose Edit assignment");
  await client.element("board-person-save").onclick?.();
  expect(client.calls.filter(call => call.init.method === "PATCH")).toHaveLength(1);
});

test("engineer conversation is the same voice layer and navigation never fabricates an Enterprise invocation", async () => {
  const client = fixture("engineer");
  await client.init();
  expect(client.element("workspace-view").textContent).toBe("Engineer review");
  expect(client.element("assistant-panel").hidden).toBe(true);
  expect(client.element("developer-tools").hidden).toBe(true);
  expect(client.element("enterprise-prepare").disabled).toBe(true);
  const start = client.element("start"), before = client.calls.length;
  client.run('voiceEnabled = true; boardTab("conversation")');
  expect(client.element("assistant-panel").hidden).toBe(false);
  expect(client.element("developer-tools").hidden).toBe(true);
  expect(client.element("plant-board").hidden).toBe(true);
  expect(client.element("workspace-view").textContent).toBe("Conversation");
  client.run('boardTab("requests")');
  expect(client.run("voiceEnabled")).toBe(true);
  expect(client.element("start")).toBe(start);
  expect(client.calls).toHaveLength(before);
  expect(html).not.toMatch(/Atlas Works|DEMO-1042|DOC-DEMO-017|LK-200|data-scenario|data-view=/);
});
test.each(["worker", "engineer"] as const)("cloud %s workspace never reveals prototype weather or developer panels", async role => {
  const client = fixture(role);
  await client.run("initLocalApp()");
  expect(client.run("weatherLocationEnabled")).toBe(false);
  expect(client.element("weather-location-controls").hidden).toBe(true);
  expect(client.element("developer-tools").hidden).toBe(true);
  const start = client.element("start");
  client.run('boardTab("conversation"); updateWeatherLocationControls()');
  expect(client.element("weather-location-controls").hidden).toBe(true);
  expect(client.element("developer-tools").hidden).toBe(true);
  expect(client.element("start")).toBe(start);
  expect(client.element("start").disabled).toBe(false);
});

test("Enterprise review sends only a request ID, renders a synthetic-only draft as text and never performs a decision", async () => {
  const client = fixture("engineer");
  client.enterpriseStatus.status = "synthetic_qualification";
  client.requests[0].enterpriseReview.eligible = true;
  await client.init();
  expect(client.element("enterprise-prepare").disabled).toBe(false);
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(0);
  client.element("enterprise-request").value = "8";
  client.route(() => ({ body: { draftOnly: true, scope: "synthetic_qualification", requestId: 8, reviewedAt: "2026-12-02T15:00:00Z",
    draft: { status: "no_evidence", summary: "<script>not executable</script>", reportedFacts: ["Worker report only"],
      supportedFacts: [{ text: "Blue synthetic label", evidenceIds: ["chunk-1"] }],
      missingEvidence: ["No compatible bearing evidence"], conflicts: [], cautions: ["Not authority to work"] },
    evidence: [{ id: "chunk-1", documentId: "synthetic-label", revision: "1-synthetic", page: 1, sha256: "a".repeat(64), quote: "<b>Exact quoted input</b>" }],
    limitations: ["Stock not fetched"] } }));
  await client.element("enterprise-prepare").onclick?.();
  expect(client.calls.at(-1)).toMatchObject({ url: "/api/v1/plant/requests/8/review", body: {}, init: { method: "POST" } });
  expect(client.element("enterprise-draft").textContent).toContain("AI DRAFT - request 8 - no_evidence");
  expect(client.element("enterprise-draft").textContent).toContain("<script>not executable</script>");
  expect(client.element("enterprise-draft").textContent).toContain("No compatible bearing evidence");
  expect(client.element("enterprise-draft").textContent).toContain("synthetic-label - revision 1-synthetic - page 1 - SHA256");
  expect(client.element("enterprise-status").textContent).toContain("Stock not fetched; compatibility unverified");
  expect(client.calls.filter(call => call.init.method === "POST").every(call => call.url.endsWith("/review"))).toBe(true);
  client.run("stopForLogout()");
  expect(client.element("enterprise-draft").textContent).toBe("");
  expect(client.element("enterprise-request").textContent).toBe("");
  expect(client.element("enterprise-prepare").disabled).toBe(true);
});

test("Enterprise errors and late logout results cannot retain or reveal a stale draft", async () => {
  const client = fixture("engineer");
  client.enterpriseStatus.status = "synthetic_qualification";
  client.requests[0].enterpriseReview.eligible = true;
  await client.init();
  client.element("enterprise-request").value = "8";
  client.element("enterprise-draft").textContent = "stale draft";
  client.route(() => ({ status: 403, body: { message: "Synthetic transfer not approved" } }));
  await client.element("enterprise-prepare").onclick?.();
  expect(client.element("enterprise-draft").textContent).toBe("");
  expect(client.element("enterprise-status").textContent).toContain("Synthetic transfer not approved");
  let release!: (response: ResponseValue) => void;
  client.route(() => new Promise(resolve => { release = resolve; }));
  const pending = client.element("enterprise-prepare").onclick?.();
  client.run("stopForLogout()");
  release({ body: { private: "late draft" } });
  await pending;
  expect(client.element("enterprise-draft").textContent).toBe("");
  expect(client.element("enterprise-status").textContent).toBe("");
});

test("engineer review switches between Active and Closed requests", async () => {
  const client = fixture("engineer");
  client.requests.push({ ...client.requests[0], id: 9, status: "approved", reason: "Checked on site", decided_by: "engineer-b", decided_at: 1700000020 },
    { ...client.requests[0], id: 10, status: "rejected", reason: "More evidence required", decided_by: "engineer-c", decided_at: 1700000030 });
  await client.init();
  const status = () => client.element("board-status-filter").children;
  expect(status().map(chip => chip.textContent)).toEqual(["Active1", "Closed2"]);
  const [active] = client.element("board-request-list").children;
  const closed = client.element("board-reviewed-list").children;
  expect(active.textContent).toContain("Request 8");
  expect(client.element("board-reviewed-list").textContent).toContain("Checked on site");
  expect([active.hidden, ...closed.map(row => row.hidden)]).toEqual([false, true, true]);
  await status().find(chip => chip.textContent.startsWith("Closed"))!.onclick?.();
  expect([active.hidden, ...closed.map(row => row.hidden)]).toEqual([true, false, false]);
  await status().find(chip => chip.textContent.startsWith("Active"))!.onclick?.();
  expect([active.hidden, ...closed.map(row => row.hidden)]).toEqual([false, true, true]);
  expect(client.element("board-filter-empty").hidden).toBe(true);
  client.requests.splice(0, 1);
  await client.element("board-requests-refresh").onclick?.();
  expect(client.element("board-filter-empty").hidden).toBe(false);
  expect(client.element("board-filter-empty").textContent).toBe("No active requests.");
  client.run("stopForLogout()");
  for (const id of ["workspace-plant", "workspace-role", "board-request-list", "board-reviewed-list"]) {
    expect(client.element(id).textContent).toBe("");
  }
  expect(client.element("workspace-sidebar").hidden).toBe(true);
});

test("people updates use plant role and versioned PATCH without individual grants, and surface last-admin failures", async () => {
  const client = fixture("admin");
  await client.init();
  await buttons(client.element("board-people-list").children[0])[0].onclick?.();
  expect(client.element("board-person-email").disabled).toBe(true);
  client.element("board-person-role").value = "admin";
  client.element("board-person-engineer").checked = true;
  client.route(() => ({ status: 409, body: { message: "Cannot suspend or remove the last admin." } }));
  await client.element("board-person-save").onclick?.();
  const patch = client.calls.find(call => call.init.method === "PATCH")!;
  expect(patch.url).toBe("/api/v1/plant/people/person%2F1");
  expect(patch.body).toEqual({ role: "admin", engineer: true, enabled: true, version: 6 });
  expect(client.element("board-status").textContent).toContain("last admin");
});

test("admission notice is prominent without inventing OAuth testing or publication blockers, and IAM-only rows stay pending", async () => {
  const client = fixture("admin");
  client.plant.admissionNotice = "IAM + membership readiness required; account/Workspace restrictions and second-account qualification are unverified.";
  client.person.admission = "granted";
  await client.init();
  expect(client.element("board-admission-notice").textContent).toBe(client.plant.admissionNotice);
  expect(client.element("board-people-list").textContent).toContain("Waiting for Google access");
  expect(client.element("board-people-list").textContent).toContain("first verified Google entry with matching email/subject");
  expect(client.element("board-people-list").textContent).not.toContain("active ·");
  expect(html).not.toMatch(/PLANT_GOOGLE_ADMISSION_READY|test-user|External\/Testing|publish the OAuth/i);
});

test("admission retry sends only the exact person endpoint and empty JSON, surfacing provisioner errors without claiming admission", async () => {
  const client = fixture("admin");
  client.person.admissionError = "<operator job unavailable>";
  await client.init();
  expect(client.element("board-people-list").textContent).toContain("Admission error: <operator job unavailable>");
  const retry = buttons(client.element("board-people-list").children[0]).find(button => button.textContent === "Retry Google/IAP admission")!;
  client.route(url => ({ body: url.endsWith("/admission") ? { admissionJob: "not_started", admissionError: "admission_job_unavailable",
    message: "Retry or contact operator." } : { people: [client.person], admissionNotice: client.plant.admissionNotice } }));
  await retry.onclick?.();
  const call = client.calls.find(value => value.url.endsWith("/admission"))!;
  expect(call.url).toBe("/api/v1/plant/people/person%2F1/admission");
  expect(call.body).toEqual({});
  expect(call.init.method).toBe("POST");
  expect(client.element("board-status").textContent).toContain("admission_job_unavailable");
  expect(client.element("board-status").textContent).toContain("not confirmed");
  expect(client.element("board-people-list").textContent).toContain("Waiting for Google access");
  expect(retry.disabled).toBe(false);
});

test("suspended assignments expose grant-removal retry until backend confirms removal", async () => {
  const client = fixture("admin");
  client.person.enabled = false; client.person.status = "suspended"; client.person.admission = "pending";
  await client.init();
  const retry = buttons(client.element("board-people-list").children[0]).find(button => button.textContent === "Retry Google/IAP grant removal")!;
  expect(client.element("board-people-list").textContent).toContain("grant removal is not yet confirmed");
  client.route(url => ({ body: url.endsWith("/admission") ? { admissionJob: "requested" }
    : { people: [client.person], admissionNotice: client.plant.admissionNotice } }));
  await retry.onclick?.();
  expect(client.element("board-status").textContent).toContain("not proof");
  expect(client.element("board-people-list").textContent).toContain("suspended");
  client.person.admission = "removed";
  await client.element("board-people-refresh").onclick?.();
  expect(client.element("board-people-list").textContent).toContain("Backend reports the Google/IAP grant removed");
  expect(buttons(client.element("board-people-list").children[0]).some(button => button.textContent.startsWith("Retry"))).toBe(false);
});

test("workspace error clears when switching tabs or dismissing it", async () => {
  const client = fixture("engineer");
  await client.init();
  client.element("board-cmms-operation").value = "ticket_details";
  await client.element("board-cmms-read").onclick?.();
  expect(client.element("board-status").textContent).toContain("Error:");
  const tabs = client.element("board-tabs").children;
  tabs.find((tab: { dataset: Record<string, string> }) => tab.dataset.panel === "documents")?.onclick?.();
  expect(client.element("board-status").textContent).toBe("");
  await client.element("board-cmms-read").onclick?.();
  client.element("board-status-dismiss").onclick?.();
  expect(client.element("board-status").textContent).toBe("");
});

test("CMMS reads require explicit scoped IDs and safely display ticket details/comments", async () => {
  const client = fixture("engineer");
  await client.init();
  client.element("board-cmms-operation").value = "ticket_details";
  await client.element("board-cmms-read").onclick?.();
  expect(client.element("board-status").textContent).toContain("exact positive ticket ID");
  client.element("board-cmms-ticket").value = "123";
  client.route(() => ({ body: { kind: "cmms", title: "ticket_details", subject: "Ticket 123", headline: "Open",
    fields: [{ label: "Comment", value: "<script>not executable</script>" }], rows: [] } }));
  await client.element("board-cmms-read").onclick?.();
  expect(client.calls.at(-1)?.url).toBe("/api/v1/plant/cmms?operation=ticket_details&ticketId=123");
  expect(client.calls.at(-1)?.init.method).toBeUndefined();
  expect(client.element("board-cmms-result").textContent).toContain("<script>not executable</script>");
  client.element("board-cmms-operation").value = "part_storage"; client.element("board-cmms-part").value = "PART-1";
  await client.element("board-cmms-read").onclick?.();
  expect(client.calls.at(-1)?.url).toBe("/api/v1/plant/cmms?operation=part_storage&partId=PART-1");
  client.element("board-cmms-operation").value = "pm_schedules"; client.element("board-cmms-asset").value = "MCH-1";
  await client.element("board-cmms-read").onclick?.();
  expect(client.calls.at(-1)?.url).toBe("/api/v1/plant/cmms?operation=pm_schedules&assetId=MCH-1");
});

test("Index needs no review form and never claims an incomplete backend index is ready", async () => {
  const client = fixture("engineer");
  await client.init();
  await buttons(client.element("board-document-list").children[0]).find(button => button.textContent === "Details / advanced")!.onclick?.();
  expect(client.element("board-extracted-text").textContent).toContain("<script>unsafe()</script>");
  expect(client.element("board-reviewed-meta").textContent).toContain("sha256-reviewed");
  await buttons(client.element("board-document-list").children[0]).find(button => button.textContent === "Index")!.onclick?.();
  const decision = client.calls.find(call => call.url.endsWith("/index"))!;
  expect(decision.body).toEqual({});
  expect(client.calls.some(call => call.url.endsWith("/decision"))).toBe(false);
  expect(client.element("board-status").textContent).toContain("indexing");
  expect(client.element("board-status").textContent).toContain("not ready");
  expect(html).not.toContain('id="board-doc-reviewed"');
  expect(html).not.toContain('id="board-doc-reason"');
});

test("cloud uploads send only the PDF filename and selected equipment, then Index makes it ready", async () => {
  const client = fixture("engineer");
  await client.init();
  client.element("board-doc-asset").value = "MCH-1";
  client.element("board-doc-pdf").files = [new File(["%PDF-1.4 synthetic text"], "manual.pdf")];
  client.route((url, init) => {
    if (url.endsWith("/index")) { client.reviewed.status = "ready"; return { body: { status: "ready" } }; }
    return { body: url === "/api/v1/knowledge/documents" && init.method === "POST"
      ? { document_id: "doc-1", checksum: "sha256-reviewed", status: "awaiting_approval" }
      : url === "/api/v1/knowledge/documents" ? { documents: [{ ...client.reviewed, document_id: "doc-1" }] } : client.reviewed };
  });
  await client.element("board-document-upload").onclick?.();
  const writes = client.calls.filter(call => call.init.method === "POST");
  expect(writes.map(call => call.url)).toEqual(["/api/v1/knowledge/documents"]);
  expect(writes[0].body).toEqual({ asset: "MCH-1", filename: "manual.pdf", pdfBase64: btoa("%PDF-1.4 synthetic text") });
  expect(client.element("board-status").textContent).toContain("Select Index");
  expect(client.calls.filter(call => call.url === "/api/v1/knowledge/documents/doc-1")).toHaveLength(0);
  await buttons(client.element("board-document-list").children[0]).find(button => button.textContent === "Index")!.onclick?.();
  expect(client.element("board-status").textContent).toBe("Ready for answers.");
  expect(client.element("board-document-list").textContent).toContain("Ready for answers");
  expect(buttons(client.element("board-document-list").children[0]).map(button => button.textContent)).not.toContain("Index");
  client.element("board-doc-pdf").files = [new File([new Uint8Array(4 * 1024 * 1024 + 1)], "large.pdf")];
  const count = client.calls.length;
  await client.element("board-document-upload").onclick?.();
  expect(client.calls).toHaveLength(count);
  expect(client.element("board-status").textContent).toContain("4 MiB");
});

test("failed Index exposes Retry index and does not show Ready until the retry succeeds", async () => {
  const client = fixture("engineer"); await client.init();
  let fail = true;
  client.route(url => {
    if (url.endsWith("/index")) {
      client.reviewed.status = fail ? "failed" : "ready";
      return fail ? { status: 503, body: { status: "failed", message: "Synthetic embedding failure" } } : { body: { status: "ready" } };
    }
    return undefined;
  });
  await buttons(client.element("board-document-list").children[0]).find(button => button.textContent === "Index")!.onclick?.();
  expect(client.element("board-status").textContent).toContain("Error: Synthetic embedding failure");
  expect(client.element("board-document-list").textContent).toContain("Not ready for answers");
  expect(client.element("board-document-list").textContent).not.toContain("Ready for answers");
  fail = false;
  await buttons(client.element("board-document-list").children[0]).find(button => button.textContent === "Retry index")!.onclick?.();
  expect(client.element("board-document-list").textContent).toContain("Ready for answers");
});

test("upload-only UI cannot publish and multiple equipment choices require an explicit selection", async () => {
  const client = fixture("engineer");
  client.plant.permissions.documentsApprove = false;
  client.plant.assets.push({ id: "MCH-2", name: "Press two" });
  client.route(url => url === "/api/v1/knowledge/context" ? { body: {
    tenant: "plant-a", site: "site-a", groups: ["engineers"], assets: ["MCH-1", "MCH-2"],
  } } : undefined);
  await client.init();
  expect(buttons(client.element("board-document-list").children[0]).some(button => button.textContent === "Index")).toBe(false);
  expect(client.element("board-document-decisions").hidden).toBe(true);
  expect(client.element("board-doc-asset").children[0].textContent).toBe("Choose equipment");
  client.element("board-doc-pdf").files = [new File(["%PDF-synthetic"], "manual.pdf")];
  await client.element("board-document-upload").onclick?.();
  expect(client.element("board-status").textContent).toContain("Choose the equipment");
  expect(client.calls.some(call => call.init.method === "POST")).toBe(false);
});

test("the existing synthetic role preview accepts the same manifest-free Upload / Index client contract", async () => {
  const client = fixture("engineer");
  client.context.Response = Response;
  client.run(`document.head = { append() {} }; document.documentElement = { dataset: {} }; document.addEventListener = () => {};
    location.pathname = "/"; location.search = "?preview=engineer";
    location.origin = "https://plant.test"; location.href = "https://plant.test/?preview=engineer";`);
  vm.runInContext(readFileSync(new URL("../client/preview.js", import.meta.url), "utf8"), client.context);
  await client.init();
  client.element("board-doc-asset").value = "pump-p101";
  client.element("board-doc-pdf").files = [new File(["%PDF-synthetic"], "Synthetic label.pdf")];
  await client.element("board-document-upload").onclick?.();
  const row = client.element("board-document-list").children.find(row => row.textContent.includes("Synthetic label"))!;
  expect(row.textContent).toContain("Not ready for answers");
  await buttons(row).find(button => button.textContent === "Index")!.onclick?.();
  expect(client.element("board-status").textContent).toBe("Ready for answers.");
  expect(client.calls.filter(call => call.init.method === "POST")).toHaveLength(0);
});

test("document indexing polls backend status only while Documents is visible and stops on terminal status or teardown", async () => {
  const client = fixture("engineer");
  await client.init();
  const scheduled = new Map<number, () => Promise<void>>();
  let sequence = 0;
  client.context.setTimeout = (handler: () => Promise<void>) => { scheduled.set(++sequence, handler); return sequence; };
  client.context.clearTimeout = (id: number) => { scheduled.delete(id); };
  client.reviewed.status = "indexing";
  await client.run('boardTabName = "documents"; refreshBoardDocuments()');
  expect(scheduled.size).toBe(1);
  expect(client.element("board-document-list").textContent).toContain("Not ready for answers");
  client.reviewed.status = "ready";
  const [id, poll] = [...scheduled.entries()][0]; scheduled.delete(id); await poll();
  expect(client.calls.at(-2)?.url).toBe("/api/v1/knowledge/documents/doc-1");
  expect(client.element("board-document-list").textContent).toContain("Backend reports ready");
  expect(scheduled.size).toBe(0);
  client.reviewed.status = "indexing";
  await client.run("refreshBoardDocuments()");
  expect(scheduled.size).toBe(1);
  client.run('boardTab("requests")');
  expect(scheduled.size).toBe(0);
  await client.run('boardTabName = "documents"; refreshBoardDocuments()');
  client.run("stopForLogout()");
  expect(scheduled.size).toBe(0);
});

test.each(["stopForLogout()", 'authenticationBlocked = true; clearPlantBoard(); pageAbort?.abort()'])(
  "teardown aborts requests, clears all new sensitive state, and suppresses late people results: %s", async teardown => {
    const client = fixture("admin");
    await client.init();
    let resolve!: (value: ResponseValue) => void;
    client.route(() => new Promise<ResponseValue>(done => { resolve = done; }));
    const pending = client.run("refreshBoardPeople()");
    client.element("board-person-email").value = "secret@example.test";
    const signal = client.calls.at(-1)!.init.signal!;
    client.run(teardown);
    expect(signal.aborted).toBe(true);
    resolve({ body: { people: [client.person], admissionNotice: "private admission" } });
    await pending;
    expect(client.element("board-people-list").textContent).toBe("");
    expect(client.element("board-person-email").value).toBe("");
    expect(client.element("plant-board").hidden).toBe(true);
    expect(client.run("boardContext || boardPerson || boardKnowledge || boardReview")).toBeUndefined();
  });

test("blocked authentication clears board and prevents new requests even for a successful late response", async () => {
  const client = fixture("engineer");
  await client.init();
  client.route(() => ({ status: 401, body: { code: "authentication_required", message: "Sign in again." } }));
  await client.element("board-documents-refresh").onclick?.();
  expect(client.run("authenticationBlocked")).toBe(true);
  expect(client.element("board-document-list").textContent).toBe("");
  expect(client.element("board-request-list").textContent).toBe("");
  expect(client.element("plant-board").hidden).toBe(true);
  expect(client.element("assistant-panel").hidden).toBe(false);
  expect(client.element("workspace-sidebar").hidden).toBe(true);
  const count = client.calls.length;
  await expect(client.run('requestJson("/api/v1/plant/context")')).rejects.toThrow("ended");
  expect(client.calls).toHaveLength(count);
});

test("websocket access denial tears down sensitive board state without allowing late callbacks", async () => {
  const client = fixture("admin");
  await client.init();
  const edit = buttons(client.element("board-people-list").children[0])[0];
  client.run('onServer({data:JSON.stringify({type:"access_denied",message:"Session access ended"})})');
  expect(client.element("board-people-list").textContent).toBe("");
  expect(client.element("board-person-email").value).toBe("");
  expect(client.run("boardContext")).toBeUndefined();
  await edit.onclick?.();
  expect(client.element("board-person-email").value).toBe("");
});

test("feature disabled keeps legacy local document controls and does not request plant board APIs", async () => {
  const client = fixture();
  client.config.mode = "local"; client.config.plantDemoEnabled = false;
  client.config.weatherLocationEnabled = true;
  await client.run("initLocalApp()");
  expect(client.calls.some(call => call.url.startsWith("/api/v1/plant/"))).toBe(false);
  expect(client.element("knowledge-admin").hidden).toBe(false);
  expect(client.element("developer-tools").hidden).toBe(false);
  expect(client.element("weather-location-controls").hidden).toBe(false);
  expect(client.run("weatherLocationEnabled")).toBe(true);
  expect(client.run("boardContext")).toBeUndefined();
  await tick();
});
