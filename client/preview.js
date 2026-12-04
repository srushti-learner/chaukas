// Shared role chooser and browser-only walkthrough. Full-platform sign-in returns
// before any walkthrough API or voice handlers are installed.
(() => {
  "use strict";
  const publicDemo = document.documentElement.dataset.publicDemo === "true";
  const liveVoice = document.documentElement.dataset.prototypeVoice === "true";
  const fullPlatform = document.documentElement.dataset.prototypePlatform === "true";
  const ROLES = {
    worker: { label: "Worker", email: "worker@plant.example", blurb: "Talk to Chaukas and follow your own requests." },
    engineer: { label: "Engineer", email: "engineer@plant.example", blurb: "Review requests, read CMMS records, hand over shifts, approve documents." },
    admin: { label: "Admin", email: "admin@plant.example", blurb: "Manage plant documents and who can access the plant." },
  };
  const style = document.createElement("style");
  style.textContent = `
    .preview-bar { position: fixed; z-index: 70; left: 50%; bottom: max(14px, env(safe-area-inset-bottom)); transform: translateX(-50%);
      display: flex; align-items: center; gap: 6px; max-width: calc(100vw - 24px); padding: 6px 6px 6px 16px; border: 1px solid rgba(255,255,255,.16);
      border-radius: 999px; background: rgba(8,10,28,.82); backdrop-filter: blur(14px) saturate(.9); color: #d3d3d7;
      font: 500 12px/1.3 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; box-shadow: inset 0 1px 0 rgba(255,255,255,.06); }
    .preview-bar strong { color: #ffb595; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; font-size: 10.5px; white-space: nowrap; }
    .preview-bar span { white-space: nowrap; }
    .preview-bar nav { display: flex; gap: 2px; margin-left: 6px; }
    .preview-bar a { padding: 7px 11px; border-radius: 999px; color: #b9b8bb; text-decoration: none; white-space: nowrap; }
    .preview-bar a:hover { color: #fff; background: rgba(255,255,255,.06); }
    .preview-bar a[aria-current="true"] { color: #fff; background: linear-gradient(110deg,#1f2a8f,#3a48c9); }
    .preview-bar a:focus-visible, .preview-roles a:focus-visible { outline: 2px solid #ff7a4d; outline-offset: 3px; }
    body.preview-active { padding-bottom: 76px; }
    @media (max-width: 640px) {
      .preview-bar { left: 12px; right: 12px; transform: none; flex-wrap: wrap; justify-content: space-between; border-radius: 18px; padding: 10px 10px 8px 14px; }
      .preview-bar .preview-note { display: none; }
      .preview-bar nav { margin: 0; width: 100%; justify-content: space-between; }
      .preview-bar a { flex: 1; text-align: center; padding: 9px 4px; }
      body.preview-active { padding-bottom: 118px; }
    }
    .preview-roles { display: grid; gap: 10px; margin: 22px 0 6px; }
    .preview-roles a { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 4px 14px; padding: 16px 18px; border: 1px solid rgba(255,255,255,.16);
      border-radius: 16px; background: rgba(255,255,255,.02); color: #fff; text-decoration: none; transition: border-color .25s ease, background .25s ease, transform .35s cubic-bezier(.16,1,.3,1); }
    .preview-roles a:hover { border-color: rgba(255,122,77,.55); background: rgba(58,72,201,.10); transform: translateY(-1px); }
    .preview-roles b { font-weight: 550; font-size: 16px; }
    .preview-roles small { grid-column: 1; color: #d3d3d7; font-size: 13px; line-height: 1.5; }
    .preview-roles i { grid-row: 1 / span 2; grid-column: 2; font-style: normal; color: #ff7a4d; font-size: 20px; }
    .preview-sheet { position: fixed; inset: 0; z-index: 60; display: grid; place-items: end center; padding: 16px; background: rgba(4,5,16,.62); backdrop-filter: blur(10px); animation: sheet-fade .3s ease; }
    .preview-sheet[hidden] { display: none; }
    .preview-panel { position: relative; width: min(100%, 460px); padding: 28px 22px calc(22px + env(safe-area-inset-bottom)); border: 1px solid rgba(255,255,255,.16); border-radius: 24px;
      background: #0d1030; box-shadow: 0 30px 80px -20px rgba(0,0,0,.8); animation: sheet-up .5s cubic-bezier(.16,1,.3,1); }
    .preview-panel h2 { margin: 0; font-size: 26px; font-weight: 500; letter-spacing: -.03em; }
    .preview-panel > p { margin: 10px 0 0; color: #c9cad3; font-size: 14.5px; }
    .preview-panel .preview-sheet-note { font-size: 13px; }
    .preview-close { position: absolute; top: 14px; right: 14px; width: 40px; height: 40px; border: 1px solid rgba(255,255,255,.16); border-radius: 50%; background: transparent; color: #fff; font-size: 22px; line-height: 1; cursor: pointer; }
    @media (min-width: 640px) { .preview-sheet { place-items: center; } .preview-panel { padding: 34px 30px 28px; } }
    @keyframes sheet-up { from { transform: translateY(40px); opacity: 0; } }
    @keyframes sheet-fade { from { opacity: 0; } }
    @media (prefers-reduced-motion: reduce) { .preview-roles a { transition: none; } .preview-sheet, .preview-panel { animation: none; } }`;
  document.head.append(style);

  if (location.pathname === "/preview/workspace" || document.documentElement.dataset.sampleHome === "true") {
    const sheet = document.createElement("div"); sheet.className = "preview-sheet"; sheet.hidden = true;
    sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-modal", "true"); sheet.setAttribute("aria-labelledby", "preview-sheet-title");
    const panel = document.createElement("div"); panel.className = "preview-panel";
    const eyebrow = document.createElement("p"); eyebrow.className = "eyebrow"; eyebrow.textContent = "Chaukas";
    const title = document.createElement("h2"); title.id = "preview-sheet-title"; title.textContent = "Choose a role";
    const intro = document.createElement("p"); intro.textContent = "Choose your role to continue.";
    const roles = document.createElement("nav"); roles.className = "preview-roles"; roles.setAttribute("aria-label", "Preview role");
    const note = document.createElement("p"); note.className = "preview-sheet-note";
    const signIn = async (alias) => {
      try {
        note.textContent = "Signing in…";
        const response = await fetch("/auth/prototype", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ alias }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || "Sign-in failed. Try again.");
        location.assign("/");
      } catch (error) { note.textContent = error instanceof Error ? error.message : "Sign-in failed. Try again."; }
    };
    for (const [id, role] of Object.entries(ROLES)) {
      const link = document.createElement("a"); link.href = fullPlatform ? "#" : `/?preview=${id}`;
      if (fullPlatform) link.addEventListener("click", event => { event.preventDefault(); void signIn(role.email); });
      const name = document.createElement("b"); name.textContent = `Sign in as ${role.label}`;
      const blurb = document.createElement("small"); blurb.textContent = `${role.email} · ${role.blurb}`;
      const arrow = document.createElement("i"); arrow.setAttribute("aria-hidden", "true"); arrow.textContent = "→";
      link.append(name, arrow, blurb); roles.append(link);
    }
    if (fullPlatform) {
      const aliases = document.createElement("details"), label = document.createElement("summary");
      label.textContent = "Another sample alias";
      const input = document.createElement("input"); input.type = "email"; input.placeholder = "name@plant.example";
      input.setAttribute("aria-label", "Sample alias");
      const button = document.createElement("button"); button.type = "button"; button.textContent = "Sign in";
      button.addEventListener("click", () => { void signIn(input.value.trim()); });
      aliases.append(label, input, button); roles.append(aliases);
    }
    note.textContent = fullPlatform ? "Open the full workspace. Voice and AI assistance use Google."
      : liveVoice ? "Voice sends your audio and questions to Gemini. No real plant systems are connected."
      : "Nothing in this preview is saved or sent.";
    const close = document.createElement("button"); close.type = "button"; close.className = "preview-close"; close.setAttribute("aria-label", "Close"); close.textContent = "×";
    panel.append(close, eyebrow, title, intro, roles, note); sheet.append(panel); document.body.append(sheet);
    const open = () => { sheet.hidden = false; roles.querySelector("a").focus(); };
    const shut = () => { sheet.hidden = true; document.getElementById("sign-in")?.focus(); };
    close.onclick = shut;
    sheet.onclick = (event) => { if (event.target === sheet) shut(); };
    document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !sheet.hidden) shut(); });
    for (const id of ["sign-in", "sign-in-hero", "sign-in-again"]) { const button = document.getElementById(id); if (button) button.onclick = open; }
    document.title = "Chaukas — Home";
    return;
  }

  const roleId = new URLSearchParams(location.search).get("preview");
  if (!Object.hasOwn(ROLES, roleId)) {
    // Signed-out visitors land on the home page; developers can still open the raw local console with /?console.
    if (location.pathname === "/" && !new URLSearchParams(location.search).has("console")) { location.replace("/preview/workspace"); return; }
    for (const id of ["nav-preview", "mobile-preview"]) { const link = document.getElementById(id); if (link) link.hidden = false; }
    return;
  }
  const role = ROLES[roleId];
  document.documentElement.dataset.samplePreview = liveVoice ? "false" : "true";

  const addBar = () => {
    const bar = document.createElement("div"); bar.className = "preview-bar"; bar.setAttribute("role", "region"); bar.setAttribute("aria-label", "Preview");
    const title = document.createElement("strong"); title.textContent = "Preview";
    const note = document.createElement("span"); note.className = "preview-note";
    note.textContent = liveVoice ? "Voice uses Gemini · No plant connection" : "Nothing is saved or sent";
    const nav = document.createElement("nav"); nav.setAttribute("aria-label", "Switch preview role");
    for (const [id, entry] of Object.entries(ROLES)) {
      const link = document.createElement("a"); link.href = `/?preview=${id}`; link.textContent = entry.label;
      if (id === roleId) link.setAttribute("aria-current", "true");
      nav.append(link);
    }
    const exit = document.createElement("a"); exit.href = publicDemo ? "/?home" : "/"; exit.textContent = "Exit"; nav.append(exit);
    bar.append(title, note, nav);
    document.body.append(bar); document.body.classList.add("preview-active");
  };
  if (document.body) addBar(); else document.addEventListener("DOMContentLoaded", addBar);

  if (!liveVoice) {
  // Simulated hands-free session: no microphone, network or Gemini call is made.
  const exchanges = [
    { you: "What should I check before replacing the seal on pump P-101?",
      reply: "Isolate and lock out P-101, then drain the casing. The approved manual, revision C page 14, says never run the pump dry after fitting the new seal." },
    { you: "Is there an open work order for compressor C-201?",
      reply: "Yes. WO-5296, inspect discharge temperature, is open and assigned to maintenance crew A. The last panel reading was 92 °C." },
    { you: "Do we have a mechanical seal kit M12 in stock?",
      reply: "The record shows 4 on hand and 1 reserved, in Store B, rack 2. That is the recorded stock, not a physical count." },
  ];
  let sim = { on: false, timers: [], ticker: 0, turn: 0 };
  const el = id => document.getElementById(id);
  const later = (ms, fn) => sim.timers.push(setTimeout(fn, ms));
  const setState = (state, status, help) => {
    el("voice-orb").dataset.state = state;
    el("status").textContent = status;
    if (help) el("voice-help").textContent = help;
  };
  const typeOut = (text, ms, done) => {
    const words = text.split(" "); let i = 0;
    const step = () => { if (!sim.on) return; el("voice-caption").textContent = words.slice(0, ++i).join(" ");
      if (i < words.length) later(ms, step); else if (done) done(); };
    step();
  };
  const addMessage = (who, text) => {
    if (typeof say === "function") { say(who, text); if (who === "chaukas") lastMessage = undefined; }
  };
  const runTurn = () => {
    if (!sim.on) return;
    const { you, reply } = exchanges[sim.turn++ % exchanges.length];
    setState("listening", "Conversation playback", "Microphone off.");
    el("voice-caption").textContent = "";
    later(1600, () => {
      setState("hearing", "I hear you");
      sim.ticker = setInterval(() => el("voice-orb").style.setProperty("--level", (0.25 + Math.random() * 0.75).toFixed(2)), 110);
      typeOut(you, 170, () => {
        clearInterval(sim.ticker); el("voice-orb").style.setProperty("--level", 0);
        addMessage("you", you);
        setState("thinking", "Thinking");
        later(1300, () => {
          setState("speaking", "Speaking");
          typeOut(reply, 150, () => { addMessage("chaukas", reply); later(2600, runTurn); });
        });
      });
    });
  };
  const stopSim = () => {
    sim.on = false; sim.timers.forEach(clearTimeout); sim.timers = []; clearInterval(sim.ticker);
    el("voice-orb").style.setProperty("--level", 0);
    setState("paused", "Playback paused", "Microphone off.");
    el("start").hidden = false; el("start").disabled = false; el("stop").hidden = true; el("stop").disabled = true;
  };
  document.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target.closest("#start, #stop") : null;
    if (!target) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (target.id === "stop") { stopSim(); return; }
    if (sim.on) return;
    sim.on = true;
    el("keyboard-fallback").open = false;
    el("start").hidden = true; el("stop").hidden = false; el("stop").disabled = false;
    setState("connecting", "Starting playback", "Microphone off.");
    later(900, runTurn);
  }, true);
  document.addEventListener("visibilitychange", () => { if (document.hidden && sim.on) stopSim(); });
  }

  const now = Math.floor(Date.now() / 1000), hours = h => now - h * 3600;
  const plant = { tenant: "Plant", site: "Unit 1" };
  const assets = [
    { id: "pump-p101", name: "Boiler feed pump P-101" },
    { id: "compressor-c204", name: "Air compressor C-204" },
    { id: "conveyor-cv3", name: "Conveyor CV-3" },
  ];
  const parts = [
    { id: "seal-kit-m12", name: "Mechanical seal kit M12" },
    { id: "belt-b52", name: "V-belt B-52" },
    { id: "bearing-6205", name: "Bearing 6205-2RS" },
  ];
  const admissionNotice = "Google/IAP admission is controlled separately by the plant operator.";
  const permissions = {
    worker: { requestsReview: false, cmmsRead: false, documentsUpload: false, documentsApprove: false, peopleManage: false },
    engineer: { requestsReview: true, cmmsRead: true, documentsUpload: true, documentsApprove: true, peopleManage: false },
    admin: { requestsReview: false, cmmsRead: false, documentsUpload: true, documentsApprove: true, peopleManage: true },
  }[roleId];
  const eligibility = { approve: true, reject: true, message: "A different engineer reported this request, so you can decide it." };
  const requests = [
    { id: 1042, kind: "report_breakdown", status: "pending", asset: "Boiler feed pump P-101", requester: ROLES.worker.email,
      created_at: hours(1.5), payload: { reported: "Seal leaking near the drive end; small puddle under the pump.", language: "hi", urgency: "this shift" } },
    { id: 1041, kind: "request_part", status: "pending", asset: "Conveyor CV-3", requester: "operator2@plant.example",
      created_at: hours(4), payload: { part: "V-belt B-52", quantity: 2, reported: "Belt slipping under load." } },
    { id: 1038, kind: "report_breakdown", status: "approved", asset: "Air compressor C-204", requester: ROLES.worker.email,
      created_at: hours(20), decided_at: hours(18), decided_by: ROLES.engineer.email, reason: "Discharge temperature trend confirmed on the panel; schedule inspection.",
      payload: { reported: "Compressor running hotter than usual." }, notice_status: "sent_to_voice" },
    { id: 1035, kind: "request_part", status: "rejected", asset: "Boiler feed pump P-101", requester: "operator2@plant.example",
      created_at: hours(30), decided_at: hours(27), decided_by: ROLES.engineer.email, reason: "Seal kit already reserved on an open work order.",
      payload: { part: "Mechanical seal kit M12", quantity: 1 }, notice_status: "sent_to_voice" },
  ].map(request => ({ version: 1, ...request }));
  let workOrder = 5301;
  const people = [
    { id: "p1", email: ROLES.admin.email, role: "admin", engineer: false, status: "active", enabled: true, admission: "granted", version: 1 },
    { id: "p2", email: ROLES.engineer.email, role: "engineer", engineer: true, status: "active", enabled: true, admission: "granted", version: 1 },
    { id: "p3", email: ROLES.worker.email, role: "worker", engineer: false, status: "active", enabled: true, admission: "granted", version: 1 },
    { id: "p4", email: "operator2@plant.example", role: "worker", engineer: false, status: "pending_admission", enabled: true, admission: "requested", version: 1 },
  ];
  const documents = [
    { document_id: "pump-p101-om", status: "ready", checksum: "sample-3f9a1c", manifest: { title: "P-101 operation and maintenance manual", revision: "C" },
      chunks: [{ page: 14, text: "Mechanical seal replacement: isolate and lock out the pump, drain the casing, then remove the coupling guard before withdrawing the seal cartridge." },
        { page: 15, text: "Tighten gland bolts evenly in a cross pattern. Do not run the pump dry after seal replacement." }] },
    { document_id: "compressor-c204-pm", status: "awaiting_approval", checksum: "sample-81be07", manifest: { title: "C-204 preventive maintenance checklist", revision: "2" },
      chunks: [{ page: 2, text: "Weekly: check discharge temperature, oil level and drain the condensate trap. Report temperatures above the panel alarm limit." }] },
  ];
  const writeOperations = [];

  const respond = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body),
    { status, headers: { "content-type": "application/json" } }));
  const fail = (message, status = 400) => respond({ message }, status);
  const visibleRequests = () => roleId === "worker" ? requests.filter(r => r.requester === role.email)
    : requests.map(r => ({ ...r, decisionEligibility: r.status === "pending" ? eligibility : undefined,
      enterpriseReview: r.status === "pending" ? { eligible: false, message: "Enterprise review is not configured in this preview." } : undefined }));
  const cmmsView = (operation, params) => {
    const asset = assets.find(a => a.id === params.get("assetId")), part = parts.find(p => p.id === params.get("partId"));
    const ticket = params.get("ticketId");
    const views = {
      asset_details: { title: "Equipment details", subject: asset?.name, headline: "Equipment record.",
        fields: [{ label: "status", value: "OPERATIONAL" }, { label: "location", value: "Unit 1 · Bay 3" }, { label: "criticality", value: "High" }], rows: [] },
      asset_history: { title: "Equipment history", subject: asset?.name, headline: "Last 3 recorded events.", fields: [],
        rows: [{ id: "WO-5288", label: "Seal inspection", value: "DONE", recordedAt: "3 weeks ago" },
          { id: "WO-5240", label: "Bearing lubrication", value: "DONE", recordedAt: "2 months ago" },
          { id: "WO-5197", label: "Vibration check", value: "DONE", recordedAt: "3 months ago" }] },
      find_tickets: { title: "Open work orders", subject: asset?.name, headline: "1 open work order.", fields: [],
        rows: [{ id: "WO-5296", label: "Inspect discharge temperature", value: "OPEN", recordedAt: "yesterday" }] },
      part_storage: { title: "Part stock and storage", subject: part?.name, headline: "Recorded stock, not a physical count.",
        fields: [{ label: "on hand", value: "4" }, { label: "reserved", value: "1" }, { label: "location", value: "Store B · Rack 2" }], rows: [] },
      ticket_details: { title: `Ticket ${ticket}`, subject: "Inspect discharge temperature", headline: "Assigned to maintenance crew A.",
        fields: [{ label: "status", value: "IN_PROGRESS" }, { label: "priority", value: "Medium" }],
        rows: [{ id: "c1", label: "Comment", value: "Panel reading 92 °C at 10:40.", recordedAt: "today" }] },
      pm_schedules: { title: "Preventive maintenance schedules", subject: asset?.name, headline: "2 active schedules.", fields: [],
        rows: [{ id: "PM-71", label: "Weekly condensate drain", value: "Every 7 days" }, { id: "PM-72", label: "Oil change", value: "Every 2,000 h" }] },
      checklist: { title: `Checklist for ticket ${ticket}`, subject: "Inspect discharge temperature", headline: "1 of 3 items recorded.", fields: [],
        rows: [{ id: "1", label: "Read panel temperature", value: "Done" }, { id: "2", label: "Check oil level", value: "Open" }, { id: "3", label: "Clean cooler fins", value: "Open" }] },
    };
    return views[operation];
  };

  const handle = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : {};
    const path = url.pathname;
    let match;
    if (path === "/auth/logout") return respond({ status: "signed_out" });
    if (path === "/api/v1/plant/context") return respond({ ...plant, email: role.email, role: roleId, engineer: roleId === "engineer", permissions, assets, parts, admissionNotice });
    if (path === "/api/v1/plant/requests") return respond({ requests: visibleRequests(), prototypeSelfApprovalEnabled: false });
    if ((match = path.match(/^\/api\/v1\/plant\/requests\/(\d+)\/decision$/))) {
      const request = requests.find(r => r.id === Number(match[1]));
      if (!request || request.status !== "pending") return fail("This request is no longer pending.", 409);
      Object.assign(request, { status: body.decision, reason: body.reason, decided_by: role.email, decided_at: Math.floor(Date.now() / 1000),
        version: request.version + 1, notice_status: "unannounced" });
      return respond({ status: request.status, message: "Saved in this preview only." });
    }
    if ((match = path.match(/^\/api\/v1\/plant\/requests\/(\d+)\/cmms(\/preview|\/submit|\/reconcile)$/))) {
      const request = requests.find(r => r.id === Number(match[1]));
      if (!request || request.status !== "approved") return fail("Only approved requests can be dispatched.", 409);
      if (match[2] === "/preview") return respond({ digest: `sample-${request.id}`, message: "Preview only. Confirming will not contact MaintainX.",
        preview: { operation: "create_work_order", asset: request.asset, title: `Request ${request.id}: ${request.payload.reported || request.payload.part}`, priority: "MEDIUM" } });
      if (match[2] === "/submit") {
        request.vendor_ticket_id = workOrder++;
        request.cmms = { state: "verified", receipt: { say: `Work order ${request.vendor_ticket_id} recorded in this session. Not submitted to MaintainX.` } };
        return respond({ ok: true, say: request.cmms.receipt.say });
      }
      return respond({ ok: true, say: "Recorded outcome unchanged. Not submitted to MaintainX." });
    }
    if (path === "/api/v1/plant/enterprise/status") return respond({ status: "not_configured", message: "Enterprise review is not configured in this preview." });
    if (path === "/api/v1/plant/cmms/write/status") return respond({ enabled: roleId === "engineer", syntheticOnly: true,
      operations: ["create_work_order", "add_ticket_note", "set_ticket_status", "set_ticket_priority", "assign_technician", "reserve_parts", "update_pm_schedule"] });
    if (path === "/api/v1/plant/cmms/write/preview") {
      return respond({ input: body, digest: "sample-write", message: "Preview only. Confirming will not contact MaintainX.",
        preview: { ...body, target: "CMMS", change: body.value ?? body.parts } });
    }
    if (path === "/api/v1/plant/cmms/write/submit") {
      const id = `op-${writeOperations.length + 1}`;
      writeOperations.unshift({ id, operation: body.input.operation, asset: assets[0].name, state: "verified", receiptId: `sample-${id}` });
      return respond({ ok: true, say: "Recorded in this preview only. Nothing was sent to MaintainX.", externalId: `sample-${id}` });
    }
    if (path === "/api/v1/plant/cmms/write/operations") return respond({ message: writeOperations.length ? "Preview operations this session:" : "No write operations yet in this preview.", operations: writeOperations });
    if (path === "/api/v1/plant/cmms/write/reconcile") return respond({ say: "Recorded outcome unchanged. Not submitted to MaintainX." });
    if (path === "/api/v1/plant/cmms") {
      const view = cmmsView(url.searchParams.get("operation"), url.searchParams);
      return view ? respond({ result: view }) : fail("Unknown read operation.");
    }
    if (path === "/api/v1/plant/people" && method === "GET") return respond({ people, admissionNotice });
    if (path === "/api/v1/plant/people" && method === "POST") {
      const email = String(body.email).toLowerCase();
      if (people.some(person => person.email === email)) return fail("An assignment for this email already exists.", 409);
      people.push({ id: `p${people.length + 1}`, email, role: body.role, engineer: body.engineer, status: "pending_admission", enabled: true, admission: "requested", version: 1 });
      return respond({ admissionJob: "requested" });
    }
    if ((match = path.match(/^\/api\/v1\/plant\/people\/([\w-]+)(\/admission)?$/))) {
      const person = people.find(p => p.id === match[1]);
      if (!person) return fail("Assignment not found.", 404);
      if (match[2]) return respond({ admissionJob: "requested" });
      if (body.version !== person.version) return fail("The assignment changed. Refresh and try again.", 409);
      Object.assign(person, { role: body.role, engineer: body.engineer, enabled: body.enabled, version: person.version + 1,
        status: body.enabled ? person.status === "suspended" ? "active" : person.status : "suspended" });
      return respond({ admissionJob: "requested" });
    }
    if (path === "/api/v1/knowledge/context") return respond({ ...plant, groups: ["maintenance", "operations"], assets: assets.map(a => a.id),
      assetModels: { "pump-p101": "Grundfos CR 32-4" } });
    if (path === "/api/v1/knowledge/assets") return respond({ ok: true });
    if (path === "/api/v1/knowledge/documents" && method === "GET") return respond({ documents });
    if (path === "/api/v1/knowledge/documents" && method === "POST") {
      const asset = assets.find(asset => asset.id === body.asset);
      if (!body.manifest && (!asset || !body.filename)) return fail("Choose equipment and a PDF.");
      const manifest = body.manifest || { documentId: `sample-${Date.now().toString(16)}`,
        title: body.filename.replace(/\.pdf$/i, ""), revision: "1", assets: [asset.id],
        ...plant, groups: ["maintenance", "operations"], source: "Browser session" };
      const entry = { document_id: manifest.documentId, status: "awaiting_approval", checksum: `sample-${Date.now().toString(16)}`,
        manifest, chunks: [{ page: 1, text: "This PDF was not parsed, stored or embedded. Use the local console for Upload / Index." }] };
      documents.unshift(entry);
      return respond(entry);
    }
    if ((match = path.match(/^\/api\/v1\/knowledge\/documents\/([^/]+)(\/decision|\/index)?$/))) {
      const entry = documents.find(d => d.document_id === decodeURIComponent(match[1]));
      if (!entry) return fail("Document not found.", 404);
      if (match[2] === "/index") entry.status = "ready";
      else if (match[2]) entry.status = { approved: "ready", reindex: "ready" }[body.decision] || body.decision;
      return respond(entry);
    }
    if (path === "/api/v1/knowledge/query") return respond({ status: "answered", message: "Answer ready",
      answer: "Before replacing the P-101 mechanical seal, isolate and lock out the pump and drain the casing. Do not run the pump dry afterwards.",
      evidence: [{ title: documents[0].manifest.title, revision: "C", page_start: 14, source: "P-101 operation and maintenance manual" }] });
    return fail("This action is not available in this workspace.", 404);
  };

  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (url.origin === location.origin && url.pathname === "/config") {
      const response = liveVoice || !publicDemo ? await realFetch(input, init) : undefined;
      if (response && !response.ok) return response;
      const config = response ? await response.json() : {};
      return respond({ ...config, mode: "cloud-run", role: roleId, plantDemoEnabled: true, documentsEnabled: true,
        voiceEnabled: liveVoice ? config.voiceEnabled === true : true,
        plant: plant, weatherLocationEnabled: false, geminiAnswers: liveVoice && config.geminiAnswers === true, conversationContinuityEnabled: false,
        denoisingCandidateEnabled: false, automaticProgressInterruption: false });
    }
    if (url.origin === location.origin && (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/"))) return handle(url, init);
    if (publicDemo) throw new Error("Network requests are disabled in this workspace.");
    return realFetch(input, init);
  };
})();
