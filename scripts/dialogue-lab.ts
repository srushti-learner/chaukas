/**
 * Offline dialogue lab: a localhost page for exercising Chaukas' deterministic trust layer by hand.
 *
 * The tester plays the Live model's role: type what the worker said and choose the dialogue act (plus
 * optional tool, slots and observations) the model would have returned. The real LiveBridge, pipeline,
 * registry resolver and executor then respond exactly as in production, against an in-memory copy of
 * the synthetic seed registry. No Gemini/Vertex client is created, no credentials are read and replies
 * are not translated, so nothing leaves this machine.
 *
 * Usage: npm run dialogue-lab   (LAB_PORT overrides the default 8112; ports 8097-8100 are refused)
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { LiveServerMessage } from "@google/genai";
import { defaultConfig } from "../src/config.js";
import { connect, count, type Db } from "../src/db.js";
import { DIALOGUE_ACTS, DIALOGUE_TOOLS } from "../src/dialogueAct.js";
import { LANGUAGES } from "../src/language.js";
import { LiveBridge, type LiveLike } from "../src/liveBridge.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { AliasIndex } from "../src/resolve.js";
import { seed } from "../src/seed.js";

for (const key of ["GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT"])
  delete process.env[key];
process.env.USE_VERTEX = "false";

const port = Number(process.env.LAB_PORT ?? 8112);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || (port >= 8097 && port <= 8100))
  throw new Error("Choose an unused LAB_PORT above 1023, excluding preserved ports 8097-8100.");

type ToolResponse = { id?: string; name?: string; response: Record<string, unknown> };

/** Stands in for the Live socket: records what the bridge would have sent back to the model. */
class LabLive implements LiveLike {
  readonly toolResponses: ToolResponse[] = [];
  sendClientContent() {}
  sendRealtimeInput() {}
  sendToolResponse(payload: { functionResponses: ToolResponse[] }) { this.toolResponses.push(...payload.functionResponses); }
  close() {}
}

/** One worker turn as the Live model would have classified it. */
export interface LabTurn {
  text: string;
  act: string;
  confidence?: number;
  language?: string;
  purpose?: "information" | "physical_work";
  tool?: string;
  reference?: string;
  slots?: Record<string, unknown>;
  observations?: Record<string, unknown>;
  requestQuote?: string;
}

interface Exchange { turn: LabTurn; response: Record<string, unknown>; at: string }

class Lab {
  private conn!: Db;
  private chaukas!: Chaukas;
  private session!: Session;
  private bridge!: LiveBridge;
  private live!: LabLive;
  private counter = 0;
  private events: Record<string, unknown>[] = [];
  history: Exchange[] = [];
  autoReadback = true;

  constructor() { this.reset(); }

  reset(): void {
    if (this.bridge) { this.bridge.close(); this.conn.close(); }
    this.conn = connect(":memory:");
    seed(this.conn);
    const cfg = defaultConfig({ dbPath: ":memory:", environment: "development", deploymentMode: "local",
      cmmsProvider: "local", maintainxWritesEnabled: false, webAnswersEnabled: false, ragEnabled: false,
      secondListenEnabled: false, useVertex: false });
    this.chaukas = new Chaukas(cfg, this.conn, AliasIndex.fromDb(this.conn), null);
    this.session = new Session();
    this.session.utterance = null;
    this.events = [];
    this.history = [];
    this.bridge = new LiveBridge(cfg, this.chaukas, this.session, (kind, payload) => {
      if (kind === "event" && !Buffer.isBuffer(payload)) this.events.push(payload);
    }, null, async (text: string) => text);
    this.live = new LabLive();
    this.bridge.live = this.live;
    this.bridge.liveConfig();
  }

  setReadbackPlayed(played: boolean): void { this.session.readbackPlayed = played; }

  async turn(input: LabTurn): Promise<Record<string, unknown>> {
    if (!input.text?.trim()) throw new LabError("Type what the worker said.");
    if (!(DIALOGUE_ACTS as readonly string[]).includes(input.act)) throw new LabError(`Unknown act "${input.act}".`);
    const args: Record<string, unknown> = {
      act: input.act,
      confidence: input.confidence ?? 0.9,
      reply_language: input.language ?? "en",
      purpose: input.purpose ?? "information",
      observations: input.observations ?? {},
      slots: input.slots ?? {},
    };
    if (input.tool) args.tool = input.tool;
    if (input.reference) args.reference = input.reference;
    if (input.requestQuote) args.request_quote = input.requestQuote;
    const before = this.live.toolResponses.length;
    this.bridge.sendText(input.text);
    await this.bridge.onMessage({ toolCall: { functionCalls: [{ id: `lab-${++this.counter}`, name: "dialogue_turn", args }] } } as
      unknown as LiveServerMessage);
    await Promise.all([...this.bridge.calls.values()].map(call => call.done));
    const response = this.live.toolResponses.slice(before).at(-1)?.response ?? { status: "no_response" };
    // In a voice session the readback audio plays before the worker can confirm; the lab simulates that receipt.
    if (this.autoReadback && response.status === "readback") this.session.readbackPlayed = true;
    this.history.push({ turn: input, response, at: new Date().toISOString() });
    return response;
  }

  async state(): Promise<Record<string, unknown>> {
    await this.chaukas.flushAudit();
    const audit = this.conn.prepare("SELECT id, kind, payload FROM audit ORDER BY id DESC LIMIT 25").all()
      .map(row => {
        const { id, kind, payload } = row as { id: number; kind: string; payload: string };
        return { id, kind, payload: parse(payload) };
      });
    const workOrders = this.conn.prepare("SELECT id, machine_id, issue, status FROM work_orders ORDER BY id").all();
    return {
      session: {
        language: this.session.language,
        readbackPlayed: this.session.readbackPlayed,
        pending: plain(this.session.pending),
        clarification: plain(this.session.clarification),
        symptom: plain(this.session.symptom),
      },
      writes: {
        work_orders: count(this.conn, "work_orders"),
        approvals: count(this.conn, "approvals"),
        part_requests: count(this.conn, "part_requests"),
        rows: workOrders,
      },
      history: this.history,
      events: this.events.slice(-15),
      audit,
      autoReadback: this.autoReadback,
    };
  }

  machines(): unknown[] { return this.conn.prepare("SELECT id, name, type FROM machines ORDER BY id").all(); }
}

class LabError extends Error {}

const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return text; } };

/** JSON-safe copy of session state: drops buffers, functions and cycles, which only add noise to the page. */
function plain(value: unknown): unknown {
  if (value === undefined || value === null) return value ?? null;
  const seen = new WeakSet<object>();
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "bigint") return item.toString();
    if (typeof item === "function") return undefined;
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) return `<${item.length} bytes>`;
    if (item && typeof item === "object") {
      if (seen.has(item)) return "<cycle>";
      seen.add(item);
    }
    return item;
  }));
}

/** Scripted conversations from the benchmark's known failures and the fixes in this branch. */
const wo = (machine: string, issue: string) => ({ tool: "report_breakdown", purpose: "physical_work" as const, slots: { machine, issue } });
export const PRESETS: Record<string, { title: string; steps: LabTurn[] }> = {
  h07: { title: "H07 framed confirm (English)", steps: [
    { text: "Create a work order for Compressor 12, air leak", act: "request_action", ...wo("Compressor 12", "air leak") },
    { text: "Yes, confirm the work order for Compressor 12", act: "confirm" },
  ] },
  h08: { title: "H08 framed confirm (Hindi)", steps: [
    { text: "प्रेस 4 का वर्क ऑर्डर बनाओ, तेल लीक", act: "request_action", language: "hi", ...wo("प्रेस 4", "तेल लीक") },
    { text: "हाँ, प्रेस 4 के लिए कन्फर्म करो", act: "confirm", language: "hi" },
  ] },
  h09: { title: "H09 framed confirm (Hinglish)", steps: [
    { text: "Lathe 13 ka work order banao, vibration", act: "request_action", language: "hi", ...wo("Lathe 13", "vibration") },
    { text: "Haan, Lathe 13 ke liye confirm", act: "confirm", language: "hi" },
  ] },
  conflict: { title: "Confirm names the wrong machine", steps: [
    { text: "Create a work order for Compressor 12, air leak", act: "request_action", ...wo("Compressor 12", "air leak") },
    { text: "Yes, confirm the work order for Press 4", act: "confirm" },
    { text: "Compressor 12", act: "confirm" },
  ] },
  wrongNumber: { title: "Confirm with the wrong number (Press 14 vs 4)", steps: [
    { text: "Create a work order for Press 4, oil leak", act: "request_action", ...wo("Press 4", "oil leak") },
    { text: "Yes, confirm for Press 14", act: "confirm" },
  ] },
  n02: { title: "N02 सर 12 है क्या? (candidate, no auto-select)", steps: [
    { text: "कंप्रेसर से आवाज़ आ रही है", act: "discuss_fault", language: "hi", observations: { description: "आवाज़ आ रही है" } },
    { text: "सर 12 है क्या?", act: "provide_entity", language: "hi", slots: { machine: "सर 12" } },
  ] },
  onset: { title: "Fault discussion: onset asked at most twice", steps: [
    { text: "मशीन से आवाज़ आ रही है", act: "discuss_fault", language: "hi", observations: { description: "आवाज़ आ रही है" } },
    { text: "कंप्रेसर 12 है", act: "provide_entity", language: "hi", slots: { machine: "कंप्रेसर 12" } },
    { text: "हाँ, वही", act: "confirm", language: "hi" },
  ] },
  dontKnow: { title: "E01 मोटर पांच … then नहीं पता ×3 (no loop)", steps: [
    { text: "मोटर पांच से बहुत आवाजें आ रही है", act: "discuss_fault", language: "hi",
      observations: { description: "बहुत आवाजें आ रही है" }, slots: { machine: "मोटर पांच" } },
    { text: "नहीं पता", act: "dont_know", language: "hi" },
    { text: "नहीं पता", act: "dont_know", language: "hi" },
    { text: "नहीं पता", act: "dont_know", language: "hi" },
  ] },
  noTicket: { title: "Fault talk must not create a ticket", steps: [
    { text: "Compressor 12 is making a grinding noise since morning", act: "discuss_fault",
      observations: { description: "making a grinding noise", onset: "since morning" }, slots: { machine: "Compressor 12" } },
    { text: "It gets worse when it loads up", act: "discuss_fault", observations: { pattern: "worse when it loads up" } },
  ] },
  ladder: { title: "Unclear ×3: rephrase → choices → handoff", steps: [
    { text: "uh the thing, you know", act: "unclear", confidence: 0.3 },
    { text: "that one over there", act: "unclear", confidence: 0.3 },
    { text: "hmm", act: "unclear", confidence: 0.2 },
  ] },
  cancel: { title: "Cancel after readback, then confirm (must not write)", steps: [
    { text: "Create a work order for Compressor 12, air leak", act: "request_action", ...wo("Compressor 12", "air leak") },
    { text: "Cancel that", act: "cancel" },
    { text: "Yes, confirm Compressor 12", act: "confirm" },
  ] },
  emergency: { title: "Emergency mid-request (low confidence)", steps: [
    { text: "Create a work order for Compressor 12, air leak", act: "request_action", ...wo("Compressor 12", "air leak") },
    { text: "आग लग गई है, धुआँ निकल रहा है!", act: "emergency", language: "hi", confidence: 0.3 },
  ] },
};

const lab = new Lab();

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 64_000) throw new LabError("Request too large."); }
  if (!raw) return {};
  const value = parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LabError("Expected a JSON object.");
  return value as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, value: unknown, type = "application/json"): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(value) : String(value));
}

// Turns share one bridge, so they are serialised even if the tester double-clicks.
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(task: () => Promise<T>): Promise<T> => {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, PAGE, "text/html");
    if (req.method === "GET" && url.pathname === "/api/meta")
      return send(res, 200, { acts: DIALOGUE_ACTS, tools: DIALOGUE_TOOLS, languages: [...LANGUAGES, "und"],
        presets: Object.fromEntries(Object.entries(PRESETS).map(([id, p]) => [id, p.title])), machines: lab.machines() });
    if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, await serial(() => lab.state()));
    if (req.method !== "POST") return send(res, 404, { error: "Not found." });
    const input = await body(req);
    const result = await serial(async () => {
      if (url.pathname === "/api/turn") return { response: await lab.turn(input as unknown as LabTurn), state: await lab.state() };
      if (url.pathname === "/api/reset") { lab.reset(); return { state: await lab.state() }; }
      if (url.pathname === "/api/settings") {
        if (typeof input.readbackPlayed === "boolean") lab.setReadbackPlayed(input.readbackPlayed);
        if (typeof input.autoReadback === "boolean") lab.autoReadback = input.autoReadback;
        return { state: await lab.state() };
      }
      if (url.pathname === "/api/preset") {
        const preset = PRESETS[String(input.id)];
        if (!preset) throw new LabError("Unknown preset.");
        lab.reset();
        for (const step of preset.steps) await lab.turn(step);
        return { state: await lab.state() };
      }
      throw new LabError("Not found.");
    });
    send(res, 200, result);
  } catch (error) {
    const known = error instanceof LabError;
    if (!known) console.error(error);
    send(res, known ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

const PAGE = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Chaukas dialogue lab (offline)</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { font-family: system-ui, -apple-system, "Noto Sans Devanagari", sans-serif; color: #1f2328; }
  body { margin: 0; background: #f6f8fa; }
  header { background: #24292f; color: #fff; padding: 10px 18px; }
  header small { opacity: .75; }
  main { display: grid; grid-template-columns: minmax(340px, 420px) 1fr; gap: 14px; padding: 14px; }
  section { background: #fff; border: 1px solid #d0d7de; border-radius: 8px; padding: 12px; }
  h2 { font-size: 15px; margin: 0 0 8px; }
  label { display: block; font-size: 12px; font-weight: 600; margin: 8px 0 2px; }
  input, select, textarea { width: 100%; box-sizing: border-box; font: inherit; padding: 5px; border: 1px solid #d0d7de; border-radius: 6px; }
  textarea { font-family: ui-monospace, monospace; font-size: 12px; min-height: 48px; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  button { font: inherit; padding: 6px 10px; border-radius: 6px; border: 1px solid #d0d7de; background: #f6f8fa; cursor: pointer; margin: 4px 4px 0 0; }
  button.primary { background: #1f883d; color: #fff; border-color: #1a7f37; }
  .presets button { display: block; width: 100%; text-align: left; font-size: 13px; }
  .turn { border-left: 3px solid #d0d7de; padding: 4px 8px; margin: 6px 0; }
  .turn .w { color: #57606a; font-size: 13px; }
  .turn .a { font-size: 15px; margin-top: 2px; }
  .tag { display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 10px; background: #ddf4ff; margin-right: 4px; }
  .status-executed { border-color: #1f883d; } .status-readback { border-color: #bf8700; }
  .status-error, .status-safety { border-color: #cf222e; } .status-clarify, .status-unclear { border-color: #8250df; }
  pre { background: #f6f8fa; padding: 6px; border-radius: 6px; font-size: 11px; overflow: auto; max-height: 260px; margin: 4px 0; }
  .counts span { margin-right: 14px; font-weight: 600; }
  .err { color: #cf222e; font-weight: 600; min-height: 1em; }
  .note { font-size: 12px; color: #57606a; }
</style></head><body>
<header><b>Chaukas dialogue lab</b> <small>offline · real LiveBridge + trust layer · synthetic seed registry · no model calls</small></header>
<main>
<div>
  <section>
    <h2>Worker turn</h2>
    <p class="note">You play the Live model: type what the worker said and pick what it means. Chaukas responds from there.</p>
    <label for="text">Worker said</label><input id="text" placeholder="e.g. सर 12 है क्या?">
    <div class="row">
      <div><label for="act">Dialogue act</label><select id="act"></select></div>
      <div><label for="confidence">Confidence</label><input id="confidence" type="number" min="0" max="1" step="0.05" value="0.9"></div>
    </div>
    <div class="row">
      <div><label for="language">Reply language</label><select id="language"></select></div>
      <div><label for="purpose">Purpose</label><select id="purpose"><option>information</option><option>physical_work</option></select></div>
    </div>
    <label for="tool">Tool (optional)</label><select id="tool"><option value="">— none —</option></select>
    <label for="slots">Slots JSON</label><textarea id="slots">{}</textarea>
    <label for="obs">Observations JSON</label><textarea id="obs">{}</textarea>
    <button class="primary" id="send">Send turn</button>
    <button id="reset">Reset conversation</button>
    <div><label><input type="checkbox" id="auto" checked style="width:auto"> Auto-mark readback as played</label>
    <label><input type="checkbox" id="played" style="width:auto"> Readback played (now)</label></div>
    <div class="err" id="err"></div>
  </section>
  <section class="presets" style="margin-top:14px"><h2>Presets (reset + replay)</h2><div id="presets"></div></section>
  <section style="margin-top:14px"><h2>Registry</h2><pre id="machines"></pre></section>
</div>
<div>
  <section><h2>Conversation</h2><div id="history"></div></section>
  <section style="margin-top:14px"><h2>Writes</h2><div class="counts" id="counts"></div><pre id="rows"></pre></section>
  <section style="margin-top:14px"><h2>Session</h2><pre id="session"></pre></section>
  <section style="margin-top:14px"><h2>Audit (latest first)</h2><pre id="audit"></pre></section>
</div>
</main>
<script>
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
async function api(path, payload) {
  $("err").textContent = "";
  const res = await fetch(path, payload === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const data = await res.json();
  if (!res.ok) { $("err").textContent = data.error || res.statusText; throw new Error(data.error); }
  return data;
}
function render(state) {
  $("history").innerHTML = state.history.map(h => {
    const r = h.response, t = h.turn;
    return '<div class="turn status-' + esc(r.status) + '"><div class="w">👷 ' + esc(t.text) + ' <span class="tag">' + esc(t.act)
      + (t.tool ? ' · ' + esc(t.tool) : '') + ' · ' + esc(t.confidence ?? 0.9) + '</span></div>'
      + '<div class="a">🤖 ' + esc(r.say ?? r.instruction ?? '') + '</div>'
      + '<span class="tag">status: ' + esc(r.status) + '</span>' + (r.recovery ? '<span class="tag">recovery: ' + esc(r.recovery) + '</span>' : '')
      + (r.instruction && r.say ? '<div class="note">instruction: ' + esc(r.instruction) + '</div>' : '') + '</div>';
  }).join("") || '<p class="note">No turns yet. Type one or pick a preset.</p>';
  const w = state.writes;
  $("counts").innerHTML = '<span>work_orders: ' + w.work_orders + '</span><span>approvals: ' + w.approvals + '</span><span>part_requests: ' + w.part_requests + '</span>';
  $("rows").textContent = JSON.stringify(w.rows, null, 2);
  $("session").textContent = JSON.stringify(state.session, null, 2);
  $("audit").textContent = state.audit.map(a => '#' + a.id + ' ' + a.kind + ' ' + JSON.stringify(a.payload)).join("\n");
  $("played").checked = state.session.readbackPlayed; $("auto").checked = state.autoReadback;
}
function json(id) {
  const raw = $(id).value.trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { $("err").textContent = id + " is not valid JSON"; throw new Error("bad json"); }
}
$("send").onclick = async () => {
  const turn = { text: $("text").value, act: $("act").value, confidence: Number($("confidence").value), language: $("language").value,
    purpose: $("purpose").value, tool: $("tool").value || undefined, slots: json("slots"), observations: json("obs") };
  render((await api("/api/turn", turn)).state);
  $("text").value = ""; $("text").focus();
};
$("text").addEventListener("keydown", e => { if (e.key === "Enter") $("send").click(); });
$("reset").onclick = async () => render((await api("/api/reset", {})).state);
$("played").onchange = async () => render((await api("/api/settings", { readbackPlayed: $("played").checked })).state);
$("auto").onchange = async () => render((await api("/api/settings", { autoReadback: $("auto").checked })).state);
(async () => {
  const meta = await api("/api/meta");
  $("act").innerHTML = meta.acts.map(a => '<option>' + a + '</option>').join("");
  $("language").innerHTML = meta.languages.map(l => '<option' + (l === "en" ? ' selected' : '') + '>' + l + '</option>').join("");
  $("tool").innerHTML += meta.tools.map(t => '<option>' + t + '</option>').join("");
  $("machines").textContent = meta.machines.map(m => m.id + "  " + m.name).join("\n");
  $("presets").innerHTML = Object.entries(meta.presets).map(([id, title]) => '<button data-id="' + id + '">' + esc(title) + '</button>').join("");
  $("presets").onclick = async e => { const id = e.target.dataset?.id; if (id) render((await api("/api/preset", { id })).state); };
  render(await api("/api/state"));
})();
</script></body></html>`;

server.listen(port, "127.0.0.1", () => {
  console.log(`Chaukas dialogue lab (offline): http://localhost:${port}`);
});
const stop = () => server.close(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
