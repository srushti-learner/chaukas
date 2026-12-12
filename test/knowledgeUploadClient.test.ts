import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, test, vi } from "vitest";
import { demoManifest } from "../scripts/ragFixtures.js";

const html = readFileSync(new URL("../client/index.html", import.meta.url), "utf8");
const source = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!source) throw new Error("Missing client script.");
const bootstrap = source.slice(source.lastIndexOf("\ninitLocalApp().catch"));
// The page loads playback-queue.js before its inline script.
const controller = readFileSync(new URL("../client/playback-queue.js", import.meta.url), "utf8") + "\n" + source.slice(0, source.lastIndexOf("\ninitLocalApp().catch"));
interface Plan {
  entries: { name: string; status: string; error?: string }[];
  assets: { tenant: string; site: string; asset: string; model: string }[];
  ignored: string[];
}
const plan: (files: File[]) => Promise<Plan> = vm.runInNewContext(controller + "\nplanDocumentFolder;", {
  document: { getElementById: () => ({}) },
  fetch: async () => ({ ok: true, json: async () => ({ enabled: false }) }),
  AbortController, AbortSignal,
});
function file(name: string, text: string): File {
  const result = new File([text], name.split("/").at(-1)!);
  Object.defineProperty(result, "webkitRelativePath", { value: name });
  return result;
}
const manifest = JSON.stringify(demoManifest());
const csv = "tenant_id,site_id,asset_id,display_name,manufacturer,model,line\n"
  + "demo-plant,demo-site,MCH-004,Press 4,SYNTHETIC,DEMO-A,demo-line-1\n";

interface Locator {
  getCurrentPosition(success: (position: { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number }) => void,
    failure: (error: { code: number }) => void, options: Record<string, unknown>): void;
}
function locationFixture() {
  let success: Parameters<Locator["getCurrentPosition"]>[0] = () => {};
  let failure: Parameters<Locator["getCurrentPosition"]>[1] = () => {};
  const requests: Record<string, unknown>[] = [];
  const locator: Locator = { getCurrentPosition: (ok, fail, options) => { success = ok; failure = fail; requests.push(options); } };
  return { locator, requests, grant: () => success({ coords: { latitude: 18.52041, longitude: 73.85671, accuracy: 20 }, timestamp: Date.now() }),
    deny: (code: number) => failure({ code }) };
}
function geminiClient(fail = false, geolocation?: Locator, voiceChangeResponse: "ack" | "close" = "ack",
  audioCapabilities: { denoisingCandidateEnabled?: boolean; automaticProgressInterruption?: boolean; conversationContinuityEnabled?: boolean } = {}) {
  class Element {
    private text = "";
    children: Element[] = [];
    parent?: Element;
    get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
    set textContent(value: string) { this.text = value; this.children = []; }
    value = "";
    files: File[] = [];
    disabled = false;
    hidden = false;
    open = false;
    ariaLabel = "";
    title = "";
    style = { display: "", setProperty(name: string, value: string | number) { Object.assign(this, { [name]: String(value) }); } };
    dataset: Record<string, string> = {};
    ariaSelected = "";
    onclick?: () => Promise<void>;
    onchange?: () => void;
    append(...children: Element[]) { children.forEach(child => { child.parent = this; }); this.children.push(...children); }
    prepend(child: Element) { child.parent = this; this.children.unshift(child); }
    get lastChild() { return this.children.at(-1); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  }
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const sockets: FakeSocket[] = [];
  let holdReady = false;
  const heldReady: (() => void)[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    constructor(readonly url: string) {
      sockets.push(this);
      if (audioCapabilities.conversationContinuityEnabled && new URL(url).searchParams.has("conversation")) queueMicrotask(() =>
        this.onmessage?.({ data: JSON.stringify({ type: "conversation", id: "a".repeat(48), expires_at: Date.now() + 100000,
          resumed: new URL(url).searchParams.get("conversation") !== "new", turns: [] }) }));
      const announce = () => this.onmessage?.({ data: JSON.stringify(fail
        ? { type: "error", message: "Gemini is unavailable." } : { type: "ready", model: "fake" }) });
      if (holdReady) heldReady.push(announce); else queueMicrotask(announce);
    }
    send(text: string) {
      this.sent.push(text);
      if (typeof text === "string" && JSON.parse(text).type === "pause_conversation")
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "conversation_paused", id: "a".repeat(48) }) }));
      if (typeof text === "string" && JSON.parse(text).type === "prepare_voice_change") {
        queueMicrotask(() => voiceChangeResponse === "close" ? this.close()
          : this.onmessage?.({ data: JSON.stringify({ type: "voice_change_ready" }) }));
      }
    }
    close() { this.readyState = 3; queueMicrotask(() => this.onclose?.()); }
  }
  const audio: FakeAudio[] = [];
  const playback: { buffer?: { duration: number }; onended?: () => void; connect(): void; start(): void; stop(): void }[] = [];
  class FakeAudio {
    state = "suspended";
    sampleRate = 16000;
    destination = {};
    currentTime = 0;
    audioWorklet = { addModule: async () => {} };
    constructor(options?: { sampleRate?: number }) { this.sampleRate = options?.sampleRate ?? 16000; audio.push(this); }
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createBuffer(_channels: number, samples: number, rate: number) { return { duration: samples / rate, copyToChannel() {} }; }
    createBufferSource() {
      const output = { connect() {}, start() {}, stop() {} };
      playback.push(output);
      return output;
    }
  }
  let microphoneRequests = 0;
  const stored = new Map<string, string>(), events = new Map<string, () => void>();
  const routes: string[] = [];
  const context = vm.createContext({
    document: { getElementById: (id: string) => {
      if (["rnnoise", "automatic-progress", "rnnoise-control", "automatic-progress-control", "audio-options"].includes(id))
        throw new Error(`Removed audio option accessed: ${id}`);
      return element(id);
    }, addEventListener: (event: string, handler: () => void) => events.set(event, handler), createElement: () => new Element(),
      createTextNode: (text: string) => { const node = new Element(); node.textContent = text; return node; }, head: { append() {} } },
    location: { protocol: "http:", host: "127.0.0.1:8083" },
    WebSocket: FakeSocket, AudioContext: FakeAudio, URL, URLSearchParams, AbortController, AbortSignal, setTimeout, clearTimeout, queueMicrotask, atob, btoa, performance: { now: () => 1000 },
    sessionStorage: { getItem: (key: string) => stored.get(key), setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key) },
    navigator: { geolocation, mediaDevices: { getUserMedia: async () => { microphoneRequests++; throw new Error("Unexpected microphone request."); } } },
    fetch: async (route: string) => {
      routes.push(route);
      return { ok: true, json: async () => route === "/config" ? { voiceEnabled: true, documentsEnabled: true, weatherLocationEnabled: true, ...audioCapabilities }
        : route === "/api/v1/knowledge/documents" ? { documents: [] }
        : { tenant: "demo-plant", site: "demo-site", groups: ["technicians", "engineers"], assets: ["MCH-004"] } };
    },
  });
  vm.runInContext(readFileSync(new URL("../client/progress-speech.js", import.meta.url), "utf8"), context);
  vm.runInContext(readFileSync(new URL("../client/voice-start-buffer.js", import.meta.url), "utf8"), context);
  vm.runInContext(controller + "\nvoiceEnabled = useGeminiAnswers = weatherLocationEnabled = true;", context);
  element("knowledge-machine").value = "press 14";
  element("knowledge-query").value = "Where is the inventory label?";
  return { context, element, sockets, audio, playback, routes, stored, events, microphoneRequests: () => microphoneRequests,
    failConnections: () => { fail = true; },
    holdReady: () => { holdReady = true; },
    releaseReady: (failure = false) => { holdReady = false; fail = failure; heldReady.splice(0).forEach(announce => announce()); } };
}

test("mixed source panels retain local document evidence and isolate public Search Suggestions", () => {
  const client = geminiClient();
  const result = { workflow: "mixed", status: "partial", components: [
    { source: "documents", status: "blocked", record: { status: "success", evidence: [
      { title: "Approved reference", revision: "2", page_start: 1, source: "authorised",
        source_ref: "/api/v1/knowledge/pdfs/reference-1#page=1", quote: "Private approved source quote <not HTML>." },
    ] } },
    { source: "web", status: "answer", citations: [{ title: "Public reference", url: "https://example.org/reference" }],
      search_suggestions: "<div>Google Search Suggestions</div>" },
  ] };
  vm.runInContext(`showAnswerSource(${JSON.stringify(result)});`, client.context);
  expect(client.element("knowledge-sources").textContent).toContain("Private approved source quote <not HTML>.");
  expect(client.element("knowledge-sources").textContent).toContain("revision 2, page 1");
  expect(client.element("knowledge-sources").textContent).toContain("Public reference");
  const frame = vm.runInContext('document.getElementById("knowledge-sources").lastChild;', client.context);
  expect(frame.srcdoc).toContain("default-src 'none'");
  expect(frame.srcdoc).toContain("Google Search Suggestions");
  expect(frame.sandbox).not.toContain("allow-scripts");
});

function syntheticMicrophone(client: ReturnType<typeof geminiClient>, options: {
  rate?: number; echoCancellation?: boolean; moduleFailure?: boolean; ready?: boolean;
} = {}) {
  let requests = 0, stopped = 0, time = 1000;
  const modules: string[] = [];
  const OriginalAudio = client.context.AudioContext;
  client.context.AudioContext = class extends OriginalAudio {
    constructor(settings?: { sampleRate?: number }) {
      super(settings);
      if (settings?.sampleRate === 48000 && options.rate) this.sampleRate = options.rate;
      this.audioWorklet.addModule = async (url: string) => {
        modules.push(url); if (options.moduleFailure) throw new Error("Worklet load failed.");
      };
    }
  };
  const track = { stop: () => { stopped++; }, getSettings: () => ({ sampleRate: 48000, echoCancellation: options.echoCancellation ?? true }) };
  const capture = { getTracks: () => [track], getAudioTracks: () => [track] };
  const nodes: { port: { onmessage?: ((event: { data: unknown }) => void) | null }; connect(): void }[] = [];
  class Tap {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(): void } =
      { onmessage: null, postMessage() {} };
    constructor(_context: unknown, name: string) {
      nodes.push(this);
      if (name === "rnnoise-capture" && options.ready !== false)
        queueMicrotask(() => this.port.onmessage?.({ data: { type: "ready", sample_rate: 48000 } }));
    }
    connect() {}
  }
  client.context.navigator.mediaDevices.getUserMedia = async () => { requests++; return capture; };
  client.context.AudioWorkletNode = Tap;
  client.context.URL = { createObjectURL: () => "blob:synthetic-audio", revokeObjectURL() {} };
  client.context.Blob = Blob;
  client.context.performance = { now: () => time };
  return { nodes, capture, modules, requests: () => requests, stopped: () => stopped, advance: (ms: number) => { time += ms; } };
}

const flushLocation = () => new Promise(resolve => setTimeout(resolve, 0));

test("Pause stops microphone immediately, Resume reuses its opaque ID, and End starts no new connection", async () => {
  const client = geminiClient(false, undefined, "ack", { conversationContinuityEnabled: true });
  const microphone = syntheticMicrophone(client);
  try {
    await vm.runInContext("initLocalApp();", client.context);
    client.element("keyboard-fallback").open = true;
    await client.element("start").onclick!();
    expect(client.element("keyboard-fallback").open).toBe(false);
    expect(client.element("stop").ariaLabel).toBe("Pause voice");
    const paused = client.element("stop").onclick!();
    expect(microphone.stopped()).toBe(1);
    await paused;
    expect(client.element("start").textContent).toBe("Resume voice");
    expect([...client.stored.values()]).toEqual(["a".repeat(48)]);
    await client.element("start").onclick!();
    expect(client.sockets).toHaveLength(2);
    expect(new URL(client.sockets[1].url).searchParams.get("conversation")).toBe("a".repeat(48));
    await client.element("conversation-end").onclick!();
    expect(client.routes).toContain(`/api/v1/conversations/${"a".repeat(48)}/end`);
    expect(client.stored.size).toBe(0);
    expect(client.element("start").textContent).toBe("Talk to Chaukas");
    expect(client.sockets).toHaveLength(2);
  } finally { vm.runInContext("stop();", client.context); }
});

test("Resume of a conversation the server no longer has forgets it instead of retrying it forever", async () => {
  const client = geminiClient(false, undefined, "ack", { conversationContinuityEnabled: true });
  syntheticMicrophone(client);
  try {
    await vm.runInContext("initLocalApp();", client.context);
    await client.element("start").onclick!();
    await client.element("stop").onclick!();
    expect(client.element("start").textContent).toBe("Resume voice");
    // The server restarted: resuming its old ID is refused with conversation_unavailable.
    vm.runInContext(`onServer({data: JSON.stringify({type: "conversation_error", code: "conversation_unavailable",
      message: "This conversation ended, expired, or its access/plant data changed."})});`, client.context);
    expect(client.stored.size).toBe(0);
    expect(client.element("start").textContent).toBe("Talk to Chaukas");
    expect(client.element("conversation-status").textContent).toContain("start a new one");
    // Any other lifecycle error keeps the conversation so a saved turn can still resume.
    await client.element("start").onclick!();
    vm.runInContext(`onServer({data: JSON.stringify({type: "conversation_error", code: "conversation_save_failed",
      message: "Conversation could not be saved."})});`, client.context);
    expect(client.stored.size).toBe(1);
  } finally { vm.runInContext("stop();", client.context); }
});

test("hidden-page pause retains context and returning to the page never restarts the mic", async () => {
  const client = geminiClient(false, undefined, "ack", { conversationContinuityEnabled: true }), mic = syntheticMicrophone(client);
  try {
    await vm.runInContext("initLocalApp();", client.context);
    await vm.runInContext("start();", client.context);
    vm.runInContext("document.visibilityState = 'hidden';", client.context);
    client.events.get("visibilitychange")!();
    await flushLocation();
    expect(mic.stopped()).toBe(1);
    expect(client.stored.size).toBe(1);
    vm.runInContext("document.visibilityState = 'visible';", client.context);
    client.events.get("visibilitychange")!();
    expect(mic.requests()).toBe(1);
    expect(client.element("start").textContent).toBe("Resume voice");
  } finally { vm.runInContext("stop();", client.context); }
});

test("two-minute idle pause excludes processing and playback, without treating ambient frames as activity", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const client = geminiClient(false, undefined, "ack", { conversationContinuityEnabled: true }), mic = syntheticMicrophone(client);
  try {
    await vm.runInContext("initLocalApp();", client.context); await vm.runInContext("start();", client.context);
    vm.runInContext("currentWork = {stage:'processing'};", client.context);
    mic.advance(130000); await vi.advanceTimersByTimeAsync(1000);
    expect(mic.stopped()).toBe(0);
    vm.runInContext("currentWork = undefined; sources.add({stop(){}});", client.context);
    mic.advance(130000); await vi.advanceTimersByTimeAsync(1000);
    expect(mic.stopped()).toBe(0);
    vm.runInContext("sources.clear();", client.context);
    mic.advance(119999); await vi.advanceTimersByTimeAsync(1000);
    expect(mic.stopped()).toBe(0);
    mic.advance(1); await vi.advanceTimersByTimeAsync(1000);
    expect(mic.stopped()).toBe(1);
    expect(client.element("conversation-status").textContent).toContain("two minutes");
    expect(client.stored.size).toBe(1);
  } finally { vm.runInContext("stop();", client.context); vi.useRealTimers(); }
});

test("CMMS read results are not rendered as a registry card in the worker UI", () => {
  expect(html).not.toContain('id="cmms-reads"');
  const client = geminiClient();
  client.context.readResult = { type: "cmms_read", provider: "maintainx", observed_at: "test timestamp", turn_id: "test",
    result: { kind: "cmms", title: "registered_machines", subject: "Authorised scoped registry", headline: "20 machines",
      fields: [{ label: "registry_version", value: "1" }], rows: [{ id: "MX-1", label: "Boiler 1", value: "MCH-001" }] } };
  vm.runInContext("onServer({data: JSON.stringify(readResult)});", client.context);
  expect(client.element("cmms-reads").textContent).toBe("");
  expect(client.sockets).toHaveLength(0);
});

test.each([
  { denoisingCandidateEnabled: false, automaticProgressInterruption: false },
  { denoisingCandidateEnabled: true, automaticProgressInterruption: false },
  { denoisingCandidateEnabled: false, automaticProgressInterruption: true },
  { denoisingCandidateEnabled: true, automaticProgressInterruption: true },
])("runtime audio capabilities start automatically with voice, without option controls: %j", async capabilities => {
  expect(html).not.toMatch(/id="(?:rnnoise|automatic-progress|rnnoise-control|automatic-progress-control|audio-options)"/);
  const client = geminiClient(false, undefined, "ack", capabilities), microphone = syntheticMicrophone(client);
  await vm.runInContext("initLocalApp();", client.context);
  expect(microphone.requests()).toBe(0);
  expect(client.sockets).toHaveLength(0);
  await vm.runInContext("activateHandsFree();", client.context);
  const processing = capabilities.denoisingCandidateEnabled || capabilities.automaticProgressInterruption;
  expect(microphone.modules).toEqual([processing ? "/audio/rnnoise-worklet.js" : "blob:synthetic-audio"]);
  expect(vm.runInContext("progressDetection", client.context)).toBe(capabilities.automaticProgressInterruption);
  if (!processing) {
    microphone.nodes[0].port.onmessage?.({ data: new Float32Array(320).fill(.1) });
    expect(typeof client.sockets[0].sent[0]).toBe("object");
    expect(vm.runInContext("ws.sent[0].byteLength", client.context)).toBe(640);
  }
  vm.runInContext("stop();", client.context);
  expect(microphone.stopped()).toBe(1);
  expect(client.audio.every(audio => audio.state === "closed")).toBe(true);
});

test("operator-enabled RNNoise capture automatically sends selected/raw pairs at 16 kHz and exposes actual capture settings", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  await flushLocation();
  vm.runInContext('denoisingAvailable = true;', client.context);
  await vm.runInContext("activateHandsFree();", client.context);
  expect(microphone.requests()).toBe(1);
  expect(client.audio.some(audio => audio.sampleRate === 48000)).toBe(true);
  expect(client.element("capture-settings").textContent).toContain("echoCancellation");
  vm.runInContext(`for (let i = 0; i < 2; i++) node.port.onmessage({data:{
    selected: new Float32Array(480).fill(.1), raw: new Float32Array(480).fill(.5), speech_probability:.9, processing_ms:.5}});`, client.context);
  const packet = client.sockets[0].sent.map(text => typeof text === "string" ? JSON.parse(text) : null)
    .find(value => value?.type === "audio_frame");
  expect(Buffer.from(packet.selected, "base64")).toHaveLength(640);
  expect(Buffer.from(packet.raw, "base64")).toHaveLength(640);
  expect(Buffer.from(packet.raw, "base64").readInt16LE(0)).toBeGreaterThan(Buffer.from(packet.selected, "base64").readInt16LE(0));
  vm.runInContext("stop();", client.context);
});

test.each([
  { rate: 44100, reason: "48 kHz" },
  { moduleFailure: true, reason: "Worklet load failed" },
  { echoCancellation: false, reason: "echo cancellation" },
])("processing setup failure is explicit and cleans up instead of claiming active capture: %j", async options => {
  const client = geminiClient(), microphone = syntheticMicrophone(client, options);
  vm.runInContext('automaticProgressAvailable = true;', client.context);
  await vm.runInContext("activateHandsFree();", client.context);
  expect(microphone.stopped()).toBe(1);
  expect(client.audio.every(audio => audio.state === "closed")).toBe(true);
  expect(client.element("audio-capture-status").textContent).toContain(options.reason);
  expect(client.element("audio-capture-status").textContent).not.toMatch(/disable/i);
  expect(vm.runInContext("!voiceWanted && !node && !stream && !progressDetection", client.context)).toBe(true);
});

test("stopping an uninitialised worklet cancels startup and ignores late ready/error events", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client, { ready: false });
  vm.runInContext('denoisingAvailable = true;', client.context);
  const starting = vm.runInContext("activateHandsFree();", client.context);
  await vi.waitFor(() => expect(microphone.nodes).toHaveLength(1));
  const stale = microphone.nodes[0].port.onmessage!;
  vm.runInContext("stop();", client.context);
  await starting;
  stale({ data: { type: "ready", sample_rate: 48000 } });
  expect(client.element("audio-capture-status").textContent).toBe("Voice paused");
  expect(microphone.stopped()).toBe(1);
  expect(client.audio.every(audio => audio.state === "closed")).toBe(true);
});

test("a missing speech detector or invalid processor frame cannot report active processing or silently use ordinary audio", async () => {
  const missing = geminiClient(), noMicrophone = syntheticMicrophone(missing);
  vm.runInContext('automaticProgressAvailable = true; delete globalThis.ProgressSpeechDetector;', missing.context);
  await vm.runInContext("activateHandsFree();", missing.context);
  expect(noMicrophone.requests()).toBe(0);
  expect(missing.element("audio-capture-status").textContent).toContain("could not load");
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  vm.runInContext('denoisingAvailable = true;', client.context);
  await vm.runInContext("activateHandsFree();", client.context);
  microphone.nodes[0].port.onmessage?.({ data: {
    selected: new Float32Array(480), raw: new Float32Array(480), speech_probability: NaN,
  } });
  expect(microphone.stopped()).toBe(1);
  expect(client.element("audio-capture-status").textContent).toContain("Invalid audio processor frame");
  expect(vm.runInContext("!voiceWanted && !node && !stream", client.context)).toBe(true);
});

async function automaticProgressClient() {
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  vm.runInContext('denoisingAvailable = automaticProgressAvailable = true;', client.context);
  await vm.runInContext("activateHandsFree();", client.context);
  const socket = client.sockets[0];
  const send = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  send({ type: "work_status", request_id: "CH-auto", sequence: 1, stage: "fetching_live_data", elapsed_ms: 6000 });
  send({ type: "progress_audio", request_id: "CH-auto", playback_id: "1", text: "Checking.", data: "AAAAAA==" });
  const feed = (probability = .99) => {
    microphone.advance(10);
    microphone.nodes[0].port.onmessage?.({ data: {
      raw: new Float32Array(480).fill(.1), selected: new Float32Array(480).fill(.05), speech_probability: probability,
    } });
  };
  const controls = () => socket.sent.filter(value => typeof value === "string").map(value => JSON.parse(value));
  return { client, microphone, socket, send, feed, controls };
}
test("speech stops progress, retains onset pairs until exact handshake and continues on the same socket without playback acknowledgment", async () => {
  const { client, microphone, socket, send, feed, controls } = await automaticProgressClient();
  const stopped = vi.spyOn(client.playback[0], "stop");
  for (let i = 0; i < 20; i++) feed();
  expect(stopped).toHaveBeenCalledOnce();
  expect(controls()).toEqual([{ type: "progress_interrupt", request_id: "CH-auto", playback_id: "1" }]);
  expect(vm.runInContext("progressSources.size === 0 && !turnDone", client.context)).toBe(true);
  send({ type: "progress_interrupted", request_id: "CH-auto", playback_id: "stale", accepted: true });
  expect(controls().filter(value => value.type === "audio_frame")).toHaveLength(0);
  send({ type: "progress_interrupted", request_id: "CH-auto", playback_id: "1", accepted: true });
  const pairs = controls().filter(value => value.type === "audio_frame");
  expect(pairs).toHaveLength(10);
  expect(Buffer.from(pairs[0].raw, "base64").readInt16LE(0)).toBe(3276);
  expect(Buffer.from(pairs[0].selected, "base64").readInt16LE(0)).toBe(1638);
  expect(controls().some(value => ["progress_done", "playback_done", "text_input"].includes(value.type))).toBe(false);
  expect(client.sockets).toHaveLength(1);
  expect(socket.readyState).toBe(1);
  feed(); feed();
  expect(controls().filter(value => value.type === "audio_frame")).toHaveLength(11);
  send({ type: "progress_audio", request_id: "CH-auto", playback_id: "1", text: "Stale update.", data: "AAAAAA==" });
  expect(client.playback).toHaveLength(1);
  const staleCapture = microphone.nodes[0].port.onmessage!;
  vm.runInContext("stop();", client.context);
  const count = socket.sent.length;
  staleCapture({ data: { raw: new Float32Array(480), selected: new Float32Array(480), speech_probability: 1 } });
  expect(socket.sent).toHaveLength(count);
});

test.each(["rejected", "overflow", "stop"])("retained progress audio is discarded on %s, never acknowledged or silently replayed", async reason => {
  const { client, send, feed, controls } = await automaticProgressClient();
  for (let i = 0; i < 20; i++) feed();
  if (reason === "rejected") send({ type: "progress_interrupted", request_id: "CH-auto", playback_id: "1", accepted: false });
  if (reason === "overflow") for (let i = 0; i < 251; i++) feed(.1);
  if (reason === "stop") vm.runInContext("stop();", client.context);
  send({ type: "progress_interrupted", request_id: "CH-auto", playback_id: "1", accepted: true });
  expect(controls().filter(value => value.type === "audio_frame")).toHaveLength(0);
  expect(controls().some(value => value.type === "playback_done")).toBe(false);
  expect(vm.runInContext("pendingProgressInterrupt === undefined && !authenticationBlocked", client.context)).toBe(true);
  vm.runInContext("stop();", client.context);
});

test("old primary bytes and turn completion before the interruption ACK cannot discard onset or acknowledge an undelivered reply", async () => {
  const { client, send, feed, controls } = await automaticProgressClient();
  for (let i = 0; i < 20; i++) feed();
  vm.runInContext("onServer({ data: new ArrayBuffer(4800) });", client.context);
  send({ type: "turn_complete" });
  expect(vm.runInContext("pendingProgressInterrupt.frames.length", client.context)).toBe(20);
  expect(client.playback).toHaveLength(1);
  send({ type: "interrupted" });
  send({ type: "progress_interrupted", request_id: "CH-auto", playback_id: "1", accepted: true });
  expect(controls().filter(value => value.type === "audio_frame")).toHaveLength(10);
  expect(controls().some(value => value.type === "playback_done")).toBe(false);
  expect(vm.runInContext("!authenticationBlocked && voiceWanted && liveReady", client.context)).toBe(true);
  vm.runInContext("stop();", client.context);
});

test("a superseded handshake makes dropped old reply audio explicitly recoverable without a false playback ACK", async () => {
  const { client, send, feed, controls } = await automaticProgressClient();
  for (let i = 0; i < 20; i++) feed();
  vm.runInContext("onServer({ data: new ArrayBuffer(4800) });", client.context);
  send({ type: "progress_interrupted", request_id: "CH-auto", playback_id: "1", accepted: false });
  vm.runInContext("onServer({ data: new ArrayBuffer(4800) });", client.context);
  send({ type: "turn_complete" });
  expect(client.element("progress-caption").textContent).toContain("Please repeat");
  expect(client.playback).toHaveLength(1);
  expect(controls().some(value => value.type === "playback_done")).toBe(false);
  expect(vm.runInContext("!suppressedPrimary && !authenticationBlocked", client.context)).toBe(true);
  vm.runInContext("stop();", client.context);
});

test("a missing interruption ACK expires retained audio explicitly and stop clears all capture/handshake timers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let client: ReturnType<typeof geminiClient> | undefined;
  try {
    const fixture = await automaticProgressClient(); client = fixture.client;
    for (let i = 0; i < 20; i++) fixture.feed();
    await vi.advanceTimersByTimeAsync(1501);
    expect(client.element("progress-caption").textContent).toContain("Please repeat");
    fixture.send({ type: "progress_interrupted", request_id: "CH-auto", playback_id: "1", accepted: true });
    expect(fixture.controls().filter(value => value.type === "audio_frame")).toHaveLength(0);
    expect(fixture.controls().some(value => value.type === "playback_done")).toBe(false);
    vm.runInContext("stop();", client.context);
    expect(vi.getTimerCount()).toBe(0);
  } finally { if (client) vm.runInContext("stop();", client.context); vi.useRealTimers(); }
});

test("voice samples never request a microphone, and enabling voice afterward opens a fresh operational connection", async () => {
  const client = geminiClient();
  client.element("live-voice").value = "Charon";
  client.element("voice-style").value = "steady";
  client.element("sample-language").value = "hi";
  await client.element("voice-sample").onclick?.();
  expect(client.microphoneRequests()).toBe(0);
  expect(client.sockets[0].url).toContain("audition=1");
  expect(client.sockets[0].sent.map(text => JSON.parse(text))).toContainEqual({ type: "voice_sample", language: "hi" });
  const microphone = syntheticMicrophone(client);
  await vm.runInContext("activateHandsFree();", client.context);
  expect(microphone.requests()).toBe(1);
  expect(microphone.nodes).toHaveLength(1);
  expect(client.sockets).toHaveLength(2);
  expect(client.sockets[0].readyState).toBe(3);
  expect(client.sockets[1].url).not.toContain("audition=1");
  expect(vm.runInContext("voiceWanted && voiceState === 'listening'", client.context)).toBe(true);
  vm.runInContext("stop();", client.context);
});

test("voice change rejects promptly when its socket closes without acknowledgement, without opening another socket or microphone", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const client = geminiClient(false, undefined, "close");
  try {
    await vm.runInContext("connectLive(true);", client.context);
    client.element("live-voice").value = "Sulafat";
    let rejected = false;
    const change = vm.runInContext("connectLive(true);", client.context);
    void change.catch(() => { rejected = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toBe(true);
    await expect(change).rejects.toThrow("closed before the voice change was acknowledged");
    expect(client.sockets).toHaveLength(1);
    expect(client.microphoneRequests()).toBe(0);
  } finally {
    vm.runInContext("stop();", client.context);
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
  }
});

test("pausing during dispatch stops the microphone but keeps the receipt connection, blocking a new voice until completion", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  await vm.runInContext("activateHandsFree();", client.context);
  const socket = client.sockets[0];
  socket.onmessage?.({ data: JSON.stringify({ type: "submission_state", in_flight: true }) });
  vm.runInContext("stop();", client.context);
  expect(microphone.stopped()).toBe(1);
  expect(socket.readyState).toBe(1);
  expect(client.element("start").disabled).toBe(true);
  expect(client.element("voice-sample").disabled).toBe(true);
  socket.onmessage?.({ data: JSON.stringify({ type: "submission_state", in_flight: false }) });
  expect(client.element("start").disabled).toBe(false);
  expect(client.element("voice-sample").disabled).toBe(false);
  vm.runInContext("stop();", client.context);
  expect(socket.readyState).toBe(3);
});
function requestLocation(client: ReturnType<typeof geminiClient>, requestId = "weather-location-test") {
  client.sockets.at(-1)?.onmessage?.({ data: JSON.stringify({ type: "weather_location_request", request_id: requestId }) });
}

test("progress drains separately, mutes microphone forwarding and discards partial captured buffers", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  await vm.runInContext("activateHandsFree();", client.context);
  const socket = client.sockets[0], tap = microphone.nodes[0];
  const send = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  send({ type: "work_status", request_id: "CH-current", turn_id: "turn", sequence: 1, stage: "fetching_live_data", elapsed_ms: 6000 });
  tap.port.onmessage?.({ data: new Float32Array(160).fill(.1) });
  send({ type: "progress_audio", request_id: "CH-current", text: "Still checking.", data: "AAAAAA==" });
  tap.port.onmessage?.({ data: new Float32Array(320).fill(.1) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(0);
  client.playback[0].onended?.();
  microphone.advance(501);
  expect(socket.sent.filter(value => typeof value === "string").map(value => JSON.parse(value)))
    .toEqual([{ type: "progress_done", request_id: "CH-current" }]);
  tap.port.onmessage?.({ data: new Float32Array(160).fill(.1) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(0);
  tap.port.onmessage?.({ data: new Float32Array(160).fill(.1) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(1);
  vm.runInContext("stop();", client.context);
});

test("explicit interruption stops progress and resumes fresh speech, never forwarding overlapped echo/correction samples", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  await vm.runInContext("activateHandsFree();", client.context);
  const socket = client.sockets[0], tap = microphone.nodes[0];
  socket.onmessage?.({ data: JSON.stringify({ type: "work_status", request_id: "CH-interrupt", sequence: 1, stage: "fetching_live_data", elapsed_ms: 6000 }) });
  socket.onmessage?.({ data: JSON.stringify({ type: "progress_audio", request_id: "CH-interrupt", text: "Checking.", data: "AAAAAA==" }) });
  tap.port.onmessage?.({ data: new Float32Array(320).fill(.5) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(0);
  expect(client.element("progress-caption").textContent).toContain("Microphone forwarding is paused");
  await client.element("progress-interrupt").onclick?.();
  expect(vm.runInContext("progressSources.size", client.context)).toBe(0);
  expect(client.element("progress-caption").textContent).toContain("repeat your correction or cancellation");
  tap.port.onmessage?.({ data: new Float32Array(320).fill(.5) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(0);
  microphone.advance(501);
  tap.port.onmessage?.({ data: new Float32Array(320).fill(.2) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(1);
  expect(socket.sent.filter(value => typeof value === "string").map(value => JSON.parse(value)))
    .toContainEqual({ type: "progress_done", request_id: "CH-interrupt" });
  vm.runInContext("stop();", client.context);
});

test("ordinary primary playback keeps capture forwarding and native interruption stops queued audio without a drain acknowledgement", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  await vm.runInContext("activateHandsFree();", client.context);
  const socket = client.sockets[0], tap = microphone.nodes[0];
  const send = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  vm.runInContext("onServer({ data: new ArrayBuffer(4800) });", client.context);
  send({ type: "turn_complete" });
  const stop = vi.spyOn(client.playback[0], "stop");
  tap.port.onmessage?.({ data: new Float32Array(320).fill(.1) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(1);
  send({ type: "interrupted" });
  expect(stop).toHaveBeenCalledOnce();
  expect(vm.runInContext("sources.size === 0 && !turnDone", client.context)).toBe(true);
  client.playback[0].onended?.();
  expect(socket.sent.filter(value => typeof value === "string").map(value => JSON.parse(value)))
    .not.toContainEqual({ type: "playback_done" });
  send({ type: "error", operation_status: "answer", reply_status: "incomplete",
    message: "The voice reply was interrupted or incomplete. Ask to repeat it before continuing. No action was submitted." });
  expect(vm.runInContext("voiceWanted && liveReady && !authenticationBlocked", client.context)).toBe(true);
  expect(socket.readyState).toBe(1);
  expect(client.sockets).toHaveLength(1);
  tap.port.onmessage?.({ data: new Float32Array(320).fill(.1) });
  expect(socket.sent.filter(value => typeof value !== "string")).toHaveLength(2);
  vm.runInContext("stop();", client.context);
});

test("a safety voice retry replaces partial text and flushes audio without acknowledging delivery", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  const socket = client.sockets[0], send = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  send({ type: "user_text", text: "There is a fire." });
  send({ type: "assistant_text", text: "<no speech>{pause}" });
  vm.runInContext("onServer({ data: new ArrayBuffer(4800) });", client.context);
  const stop = vi.spyOn(client.playback[0], "stop");
  const text = "Stay away and call emergency services. No new request was submitted.";
  send({ type: "reply_voice_retry", text, message: "Repeating the approved safety reply." });
  expect(stop).toHaveBeenCalledOnce();
  expect(client.element("voice-caption").textContent).toBe(text);
  expect(client.element("chat").textContent).not.toContain("<no speech>");
  send({ type: "assistant_text", text });
  expect(client.element("chat").textContent.split(text)).toHaveLength(2);
  client.playback[0].onended?.();
  expect(socket.sent.filter(value => typeof value === "string").map(value => JSON.parse(value)))
    .not.toContainEqual({ type: "playback_done" });
  vm.runInContext("stop();", client.context);
});

test.each(["reply", "recovery", "progress"] as const)("barge-in flushes all queued %s audio synchronously; nothing stale resumes or acknowledges, and the next reply plays normally", async kind => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  const socket = client.sockets[0], send = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  const controls = () => socket.sent.filter(value => typeof value === "string").map(value => JSON.parse(value));
  if (kind === "progress") {
    send({ type: "work_status", request_id: "CH-barge", sequence: 1, stage: "fetching_live_data", elapsed_ms: 6000 });
    send({ type: "progress_audio", request_id: "CH-barge", text: "Checking.", data: "AAAAAA==" });
  } else {
    if (kind === "recovery") send({ type: "error_recovery", voice: "live", authority: "error_only", turn_id: "e", text: "Please repeat." });
    for (let i = 0; i < 3; i++) vm.runInContext("onServer({ data: new ArrayBuffer(4800) });", client.context);
    send({ type: "turn_complete" });
  }
  const queued = client.playback.slice(), stale = queued.map(source => source.onended);
  expect(queued).toHaveLength(kind === "progress" ? 1 : 3);
  const stops = queued.map(source => vi.spyOn(source, "stop"));
  send({ type: "interrupted" });
  stops.forEach(stop => expect(stop).toHaveBeenCalledOnce());
  expect(vm.runInContext("playback.size === 0 && playback.nextTime === 0 && !turnDone && recoveryVoice === undefined", client.context)).toBe(true);
  stale.forEach(callback => callback?.());
  expect(controls().filter(value => ["playback_done", "error_recovery_done"].includes(value.type))).toEqual([]);
  if (kind === "progress") expect(controls()).toContainEqual({ type: "progress_done", request_id: "CH-barge" });
  vm.runInContext("onServer({ data: new ArrayBuffer(4800) });", client.context);
  expect(vm.runInContext("playback.nextTime", client.context)).toBeCloseTo(0.11);
  send({ type: "turn_complete" });
  client.playback.at(-1)!.onended?.();
  expect(controls().filter(value => ["playback_done", "error_recovery_done"].includes(value.type))).toEqual([{ type: "playback_done" }]);
  vm.runInContext("stop();", client.context);
});

test("stale status, receipts and queued progress cannot overwrite the current query", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  const socket = client.sockets[0], send = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  send({ type: "work_status", request_id: "CH-new", turn_id: "new", sequence: 2, stage: "fetching_live_data", elapsed_ms: 7000 });
  send({ type: "work_status", request_id: "CH-old", turn_id: "old", sequence: 1, stage: "success", elapsed_ms: 0 });
  send({ type: "receipt", request_id: "CH-old", kind: "work_order", state: "confirmed", record_id: 999 });
  send({ type: "progress_audio", request_id: "CH-old", text: "Old update", data: "AAAAAA==" });
  expect(client.element("work-detail").textContent).toBe("7s elapsed");
  expect(client.element("work-status").hidden).toBe(false);
  expect(client.element("receipts").textContent).toBe("");
  expect(client.playback).toHaveLength(0);
  send({ type: "receipt", request_id: "CH-new", turn_id: "new", kind: "query", state: "answered", timestamp: "synthetic" });
  expect(client.element("receipts").textContent).toBe("");
  expect(client.element("trace").textContent).toContain("CH-new");
  vm.runInContext("stop();", client.context);
});

test("final primary audio cancels progress; only primary playback drains the readback acknowledgement", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  const socket = client.sockets[0], send = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  send({ type: "work_status", request_id: "CH-test", sequence: 1, stage: "fetching_live_data", elapsed_ms: 6000 });
  send({ type: "progress_audio", request_id: "CH-test", text: "Checking.", data: "AAAAAA==" });
  vm.runInContext("onServer({ data: new ArrayBuffer(4) });", client.context);
  send({ type: "turn_complete" });
  const controls = () => socket.sent.filter(value => typeof value === "string").map(value => JSON.parse(value));
  expect(controls().filter(event => event.type === "progress_done")).toHaveLength(1);
  expect(controls().filter(event => event.type === "playback_done")).toHaveLength(0);
  client.playback[0].onended?.();
  expect(controls().filter(event => event.type === "playback_done")).toHaveLength(0);
  client.playback[1].onended?.();
  expect(controls().filter(event => event.type === "playback_done")).toHaveLength(1);
  vm.runInContext("stop();", client.context);
  expect(client.element("progress-caption").textContent).toBe("");
});

test("weather automatically acquires location on a gateway request, not page load or question submission", async () => {
  const gps = locationFixture(), client = geminiClient(false, gps.locator);
  expect(html).not.toContain('id="use-weather-location"');
  expect(gps.requests).toHaveLength(0);
  await client.element("knowledge-ask").onclick?.();
  expect(gps.requests).toHaveLength(0);
  requestLocation(client);
  expect(gps.requests).toHaveLength(1);
  expect(gps.requests[0]).toMatchObject({ maximumAge: 0, timeout: 15000 });
  gps.grant();
  await flushLocation();
  expect(JSON.parse(client.sockets[0].sent[1])).toMatchObject({ type: "weather_location", request_id: "weather-location-test", location: { latitude: 18.52, longitude: 73.857 } });
  expect(JSON.parse(client.sockets[0].sent[0])).toMatchObject({ type: "text_input" });
  expect(client.sockets[0].sent[0]).not.toContain("18.52");
  client.element("clear-weather-location").onclick?.();
  expect(JSON.parse(client.sockets[0].sent.at(-1)!)).toEqual({ type: "weather_location", location: null });
  requestLocation(client, "weather-location-next");
  await flushLocation();
  expect(gps.requests).toHaveLength(1);
  expect(JSON.parse(client.sockets[0].sent.at(-1)!)).toEqual({ type: "weather_location", location: null, request_id: "weather-location-next" });
  vm.runInContext("stop();", client.context);
});

test.each([false, true])("plant workspace rejects legacy location requests and stale GPS callbacks (pending=%s)", async pending => {
  const gps = locationFixture(), client = geminiClient(false, gps.locator);
  await client.element("knowledge-ask").onclick?.();
  if (pending) requestLocation(client);
  vm.runInContext('cloudMode = plantDemoEnabled = true; weatherLocationEnabled = false; clearWeatherLocation("Disabled in plant workspace", false);', client.context);
  if (pending) gps.grant();
  await flushLocation();
  requestLocation(client, "legacy-plant-location");
  await flushLocation();
  expect(gps.requests).toHaveLength(pending ? 1 : 0);
  expect(client.element("weather-location-controls").hidden).toBe(true);
  expect(vm.runInContext("weatherLocation", client.context)).toBeUndefined();
  expect(client.sockets[0].sent.map(text => JSON.parse(text)).filter(message => message.type === "weather_location")).toHaveLength(0);
  expect(JSON.parse(client.sockets[0].sent[0])).toMatchObject({ type: "text_input" });
  vm.runInContext("stop();", client.context);
});

test.each([1, 2, 3])("location denial/unavailability/timeout stays explicit and city entry still works (%s)", async code => {
  const gps = locationFixture(), client = geminiClient(false, gps.locator);
  await client.element("knowledge-ask").onclick?.();
  requestLocation(client);
  gps.deny(code);
  await flushLocation();
  expect(client.element("weather-location-status").textContent).toMatch(/denied|could not find|timed out/);
  expect(JSON.parse(client.sockets[0].sent.at(-1)!)).toEqual({ type: "weather_location", location: null, request_id: "weather-location-test" });
  await client.element("knowledge-ask").onclick?.();
  expect(JSON.parse(client.sockets[0].sent.at(-1)!).type).toBe("text_input");
  if (code === 1) {
    requestLocation(client, "after-denial");
    await flushLocation();
    expect(gps.requests).toHaveLength(1);
  }
  vm.runInContext("stop();", client.context);
});

test.each(["clear", "context-refresh", "cancel"])("late GPS callbacks cannot restore location after %s", async action => {
  const gps = locationFixture(), client = geminiClient(false, gps.locator);
  await client.element("knowledge-ask").onclick?.();
  requestLocation(client);
  if (action === "clear") client.element("clear-weather-location").onclick?.();
  else if (action === "context-refresh") await vm.runInContext("loadPlantContext();", client.context);
  else client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "weather_location_cancel", request_id: "weather-location-test" }) });
  gps.grant();
  await flushLocation();
  expect(client.sockets[0].sent.map(text => JSON.parse(text)).filter(message => message.type === "weather_location" && message.location !== null)).toHaveLength(0);
  vm.runInContext("stop();", client.context);
});

test("a fresh fix is reused and an expired fix is refreshed on the next weather request", async () => {
  const gps = locationFixture(), client = geminiClient(false, gps.locator);
  await client.element("knowledge-ask").onclick?.();
  requestLocation(client); gps.grant(); await flushLocation();
  requestLocation(client, "fresh-fix");
  expect(gps.requests).toHaveLength(1);
  expect(JSON.parse(client.sockets[0].sent.at(-1)!).request_id).toBe("fresh-fix");
  vm.runInContext("weatherLocation.observedAt = Date.now() - 300001;", client.context);
  requestLocation(client, "new-fix");
  expect(gps.requests).toHaveLength(2);
  gps.grant(); await flushLocation();
  expect(JSON.parse(client.sockets[0].sent.at(-1)!)).toMatchObject({ request_id: "new-fix", location: { latitude: 18.52 } });
  vm.runInContext("stop();", client.context);
});

test("a plant-context refresh invalidates pending GPS before its settings request completes", async () => {
  const gps = locationFixture(), client = geminiClient(false, gps.locator);
  await client.element("knowledge-ask").onclick?.();
  requestLocation(client);
  const changing = vm.runInContext("loadPlantContext();", client.context);
  gps.grant(); await flushLocation(); await changing;
  expect(client.sockets[0].sent.map(text => JSON.parse(text)).filter(message => message.type === "weather_location" && message.location !== null)).toHaveLength(0);
  vm.runInContext("stop();", client.context);
});

test("Ask Gemini sends a typed machine/question through Live without microphone access or local-answer fallback", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  expect(JSON.parse(client.sockets[0].sent[0])).toEqual({
    type: "text_input", text: "Question: Where is the inventory label?\nMachine context, only if relevant to the question: press 14",
  });

  expect(client.microphoneRequests()).toBe(0);
  expect(client.routes).not.toContain("/api/v1/knowledge/query");
  expect(client.audio[0].state).toBe("running");
  vm.runInContext("stop();", client.context);
});

test("general questions need no machine and their source display cannot retain PDF citations", async () => {
  const client = geminiClient();
  client.element("knowledge-machine").value = "";
  client.element("knowledge-query").value = "What is photosynthesis?";
  await client.element("knowledge-ask").onclick?.();
  expect(JSON.parse(client.sockets[0].sent[0]).text).toBe("Question: What is photosynthesis?");
  client.element("knowledge-sources").textContent = "Old PDF source";
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "answer_source", workflow: "general", status: "answer", text: "General knowledge: Plants use light." }) });
  expect(client.element("knowledge-answer").textContent).toContain("not verified plant information");
  expect(client.element("knowledge-sources").textContent).toBe("");
  vm.runInContext("stop();", client.context);
});

test("clock responses use automatic browser timezone, not GPS or stale document citations", async () => {
  const gps = locationFixture(), client = geminiClient(false, gps.locator);
  client.element("knowledge-query").value = "aaj konta vaar aahe";
  await client.element("knowledge-ask").onclick?.();
  expect(new URL(client.sockets[0].url).searchParams.get("time_zone")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(gps.requests).toHaveLength(0);
  client.element("knowledge-sources").textContent = "Old PDF";
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "answer_source", workflow: "clock", status: "answer", text: "आज शनिवार आहे." }) });
  expect(client.element("knowledge-answer").textContent).toContain("Chaukas clock");
  expect(client.element("knowledge-sources").textContent).toBe("");
  vm.runInContext("stop();", client.context);
});

test("a closed Gemini session stops stale audio and the next typed question reconnects", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "error", connection_closed: true, message: "GoAway deadline exceeded" }) });
  expect(client.sockets[0].readyState).toBe(3);
  expect(client.audio[0].state).toBe("closed");
  expect(client.element("status").textContent).toContain("Tap Talk to Chaukas");
  await client.element("knowledge-ask").onclick?.();
  expect(client.sockets).toHaveLength(2);
  expect(client.sockets[1].sent).toHaveLength(1);
  vm.runInContext("stop();", client.context);
});
test("context refresh closes the old Live session and audio queue; stale replies cannot reach the new session", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  let stoppedAudio = 0;
  client.context.stoppedAudio = () => { stoppedAudio++; };
  vm.runInContext("sources.add({stop: stoppedAudio});", client.context);
  await vm.runInContext("loadPlantContext();", client.context);
  expect(stoppedAudio).toBe(1);
  expect(client.audio[0].state).toBe("closed");
  expect(client.sockets[0].readyState).toBe(3);
  expect(vm.runInContext("sources.size", client.context)).toBe(0);
  client.element("knowledge-query").value = "Where is the inventory label?";
  await client.element("knowledge-ask").onclick?.();
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "assistant_text", text: "Old connection evidence." }) });
  expect(client.element("gemini-answer").textContent).not.toContain("Old connection evidence");
  expect(client.sockets[1].sent).toHaveLength(1);
  expect(client.audio[1].state).toBe("running");
  vm.runInContext("stop();", client.context);
});

test("Gemini connection failures are visible and never fall back to a local answer", async () => {
  const client = geminiClient(true);
  await client.element("knowledge-ask").onclick?.();
  expect(client.element("knowledge-answer").textContent).toContain("Error: Gemini is unavailable.");
  expect(client.sockets[0].sent).toHaveLength(0);
  expect(client.audio[0].state).toBe("closed");
  expect(client.routes).not.toContain("/api/v1/knowledge/query");
});

test("local startup exposes uploads without account or role-specific workspaces", async () => {
  const client = geminiClient();
  await vm.runInContext("initLocalApp();", client.context);
  expect(client.element("knowledge-admin").hidden).toBe(false);
  expect(client.element("plant-context").textContent).toContain("demo-plant");
  expect(client.element("start").disabled).toBe(false);
  expect(client.routes).toContain("/api/v1/knowledge/documents");
  for (const id of ["workspace-tabs", "documents-tab", "account-summary", "signout", "signin", "google-signin"]) {
    expect(html).not.toContain(`id="${id}"`);
  }
  expect(client.microphoneRequests()).toBe(0);
});

test("local ordinary workflow uploads one PDF without a manifest, then Index reports backend readiness", async () => {
  const client = geminiClient();
  await vm.runInContext("initLocalApp();", client.context);
  let status = "awaiting_approval";
  const calls: { route: string; body: Record<string, unknown> }[] = [];
  client.context.fetch = async (route: string, init?: RequestInit) => {
    if (init?.body) calls.push({ route, body: JSON.parse(String(init.body)) });
    if (route.endsWith("/index")) status = "ready";
    return { ok: true, json: async () => route.endsWith("/query") ? {
      status: "success", answer: "The synthetic label is blue.", evidence: [{
        title: "Local label", revision: "1", page_start: 2, source: "Local label.pdf",
        source_ref: "/api/v1/knowledge/pdfs/synthetic#page=2", quote: "The synthetic label is blue.",
      }],
    } : route.endsWith("/index") ? { status }
      : init?.method === "POST" ? { document_id: "local-1", status }
      : { documents: [{ document_id: "local-1", status, manifest: { title: "Local label", revision: "1", assets: ["MCH-004"] } }] } };
  };
  client.element("local-doc-asset").value = "MCH-004";
  client.element("local-doc-pdf").files = [new File(["%PDF-synthetic"], "Local label.pdf")];
  await client.element("local-document-upload").onclick?.();
  expect(calls).toEqual([{ route: "/api/v1/knowledge/documents", body: {
    filename: "Local label.pdf", asset: "MCH-004", pdfBase64: btoa("%PDF-synthetic"),
  } }]);
  expect(client.element("local-document-status").textContent).toContain("Select Index");
  expect(client.element("local-document-list").textContent).toContain("Not ready for answers");
  const card = client.element("local-document-list").children[0];
  const index = card.children.find(child => child.textContent === "Index")!;
  await index.onclick?.();
  expect(calls.at(-1)).toEqual({ route: "/api/v1/knowledge/documents/local-1/index", body: {} });
  expect(client.element("local-document-status").textContent).toBe("Ready for answers.");
  expect(client.element("local-document-list").textContent).toContain("Ready for answers");
  client.element("knowledge-machine").value = "MCH-004";
  client.element("knowledge-query").value = "Where is the label?";
  await client.element("knowledge-ask").onclick?.();
  expect(calls.at(-1)).toEqual({ route: "/api/v1/knowledge/query", body: { machine: "MCH-004", query: "Where is the label?" } });
  expect(client.element("knowledge-sources").textContent).toContain("Local label - revision 1, page 2");
  expect(client.element("knowledge-sources").textContent).toContain("The synthetic label is blue.");
});

test("manual asset onboarding sends explicit display name and line for a new machine", async () => {
  const client = geminiClient();
  let submitted: unknown;
  client.context.fetch = async (_route: string, options: { body: string }) => {
    submitted = JSON.parse(options.body);
    return { ok: true, json: async () => ({ ok: true }) };
  };
  client.element("asset-id").value = "PRESS-101";
  client.element("asset-model").value = "Model-A";
  client.element("asset-display-name").value = "West press";
  client.element("asset-line").value = "Assembly";
  await client.element("asset-register").onclick?.();
  expect(submitted).toEqual({ asset: "PRESS-101", model: "Model-A", displayName: "West press", line: "Assembly" });
});

test("typed and streamed voice answers share a conversation", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  const socket = client.sockets[0];
  socket.onmessage?.({ data: JSON.stringify({ type: "assistant_text", text: "First " }) });
  socket.onmessage?.({ data: JSON.stringify({ type: "assistant_text", text: "answer." }) });
  expect(client.element("chat").children).toHaveLength(2);
  expect(client.element("chat").textContent).toContain("First answer.");
  vm.runInContext("stop();", client.context);
});

test.each([["bn", "Bengali"], ["ta", "Tamil"], ["te", "Telugu"]])("automatic %s language metadata displays its name without reconnecting", async (language, label) => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "language", language, mode: "auto" }) });
  expect(client.element("conversation-language-status").textContent).toBe(`Reply language: ${label} (automatic)`);
  expect(client.sockets).toHaveLength(1);
  expect(client.microphoneRequests()).toBe(0);
  vm.runInContext("stop();", client.context);
});

test("enabling voice streams continuous speech and silence without per-question Send or microphone clicks", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  await client.element("start").onclick?.();
  expect(mic.requests()).toBe(1);
  expect(client.element("voice-orb").dataset.state).toBe("listening");
  expect(client.element("start").hidden).toBe(true);
  expect(client.element("stop").hidden).toBe(false);
  const sendAudio = mic.nodes[0].port.onmessage!;
  sendAudio({ data: new Float32Array(320).fill(.05) });
  expect(client.element("voice-orb").dataset.state).toBe("hearing");
  expect(vm.runInContext('$("voice-orb").style["--level"];', client.context)).toBeCloseTo(.4, 5);
  mic.advance(700); sendAudio({ data: new Float32Array(320) });
  expect(client.element("voice-orb").dataset.state).toBe("thinking");
  expect(client.sockets[0].sent).toHaveLength(2);
  expect(client.sockets[0].sent.filter(packet => typeof packet === "string")).toHaveLength(0);

  vm.runInContext('onServer({data:new Int16Array(480).buffer}); onServer({data:JSON.stringify({type:"turn_complete"})});', client.context);
  expect(client.element("voice-orb").dataset.state).toBe("speaking");
  expect(client.sockets[0].sent.filter(packet => typeof packet === "string" && JSON.parse(packet).type === "playback_done")).toHaveLength(0);
  client.playback[0].onended?.();
  expect(client.element("voice-orb").dataset.state).toBe("listening");
  expect(JSON.parse(client.sockets[0].sent.at(-1)!)).toEqual({ type: "playback_done" });
  sendAudio({ data: new Float32Array(320).fill(.05) });
  expect(mic.requests()).toBe(1);
  expect(client.sockets).toHaveLength(1);
  const count = client.sockets[0].sent.length;
  await client.element("stop").onclick?.();
  expect(vm.runInContext('$("voice-orb").style["--level"];', client.context)).toBe("0");
  sendAudio({ data: new Float32Array(320).fill(.05) });
  expect(client.sockets[0].sent).toHaveLength(count);
  expect(mic.stopped()).toBe(1);
  expect(client.element("voice-orb").dataset.state).toBe("paused");
});

test("pausing during microphone permission releases a late capture and never opens a voice socket", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  let grant: (capture: unknown) => void = () => {};
  client.context.navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
  const enabling = vm.runInContext("activateHandsFree();", client.context);
  expect(client.element("voice-orb").dataset.state).toBe("permission");
  await client.element("stop").onclick?.();
  grant(mic.capture); await enabling;
  expect(mic.stopped()).toBe(1);
  expect(client.sockets).toHaveLength(0);
  expect(client.element("voice-orb").dataset.state).toBe("paused");
});

test("microphone denial is explicit and does not connect or silently fall back to typed requests", async () => {
  const client = geminiClient();
  client.context.navigator.mediaDevices.getUserMedia = async () => {
    const error = new Error("Permission denied"); error.name = "NotAllowedError"; throw error;
  };
  await client.element("start").onclick?.();
  expect(client.element("voice-orb").dataset.state).toBe("blocked");
  expect(client.element("status").textContent).toContain("permission blocked");
  expect(client.element("start").hidden).toBe(false);
  expect(client.sockets).toHaveLength(0);
  expect(client.routes).not.toContain("/api/v1/knowledge/query");
});

test("loading local plant context never automatically captures audio", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  client.context.navigator.permissions = { query: async () => ({ state: "granted" }) };
  await vm.runInContext("loadPlantContext();", client.context);
  expect(mic.requests()).toBe(0);
  client.context.fetch = async (route: string) => ({ ok: true, json: async () => route === "/api/v1/knowledge/documents"
    ? { documents: [] } : { tenant: "plant", site: "site", groups: ["engineers"], assets: [] } });
  await vm.runInContext("loadPlantContext();", client.context);
  expect(mic.requests()).toBe(0);
});

test("missing Gemini credentials disables only voice and leaves document uploads visible", async () => {
  const client = geminiClient();
  const requests: string[] = [];
  client.context.fetch = async (route: string) => {
    requests.push(route);
    return { ok: true, json: async () => route === "/config" ? { voiceEnabled: false, documentsEnabled: true }
      : route === "/api/v1/knowledge/documents" ? { documents: [] }
      : { tenant: "plant", site: "site", groups: ["technicians", "engineers"], assets: [] } };
  };
  await vm.runInContext("initLocalApp();", client.context);
  expect(client.element("start").disabled).toBe(true);
  expect(client.element("status").textContent).toContain("Gemini service access is not configured");
  expect(client.element("knowledge-admin").hidden).toBe(false);
  expect(client.element("document-folder").disabled).toBe(false);
  expect(client.element("plant-context").textContent).toContain("plant / site");
  expect(client.element("knowledge-machine-context").hidden).toBe(false);
  expect(requests).toEqual(["/config", "/api/v1/knowledge/context", "/api/v1/knowledge/documents"]);
  await client.element("start").onclick?.();
  expect(client.microphoneRequests()).toBe(0);
  expect(client.sockets).toHaveLength(0);
});

test("a failed configuration request shows a visible error instead of claiming readiness", async () => {
  const client = geminiClient();
  client.context.fetch = async () => { throw new Error("Server unavailable"); };
  vm.runInContext(bootstrap, client.context);
  await flushLocation();
  expect(client.element("status").textContent).toContain("Server unavailable");
  expect(client.element("plant-context").textContent).toContain("Could not load");
  expect(client.element("start").disabled).toBe(true);
  expect(client.sockets).toHaveLength(0);
});

test("connection loss retries without replaying audio and stops after three failed reconnections", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  await client.element("start").onclick?.();
  const oldAudio = mic.nodes[0].port.onmessage!;
  const timers = new Map<number, { run: () => void; delay: number }>();
  let id = 0;
  const nativeClear = client.context.clearTimeout;
  client.context.setTimeout = (run: () => void, delay: number) => { timers.set(++id, { run, delay }); return id; };
  client.context.clearTimeout = (timer: unknown) => {
    if (typeof timer === "number") timers.delete(timer); else nativeClear(timer);
  };
  client.failConnections();
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "error", connection_closed: true, message: "Connection ended." }) });
  expect(client.element("voice-orb").dataset.state).toBe("connecting");
  for (const delay of [1000, 2000, 3000]) {
    const timer = [...timers].find(([, timer]) => timer.delay >= delay * 0.75 && timer.delay <= delay * 1.25);
    expect(timer).toBeDefined();
    timers.delete(timer![0]); timer![1].run();
    await flushLocation();
  }
  expect(client.sockets).toHaveLength(4);
  oldAudio({ data: new Float32Array(320).fill(.05) });
  expect(client.sockets.flatMap(socket => socket.sent)).toHaveLength(0);
  expect(client.element("voice-orb").dataset.state).toBe("blocked");
  expect(client.element("start").hidden).toBe(false);
  expect(timers.size).toBe(0);
  vm.runInContext("stop();", client.context);
});

test("a hidden page cannot start microphone capture", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  client.context.document.visibilityState = "hidden";
  await client.element("start").onclick?.();
  expect(mic.requests()).toBe(0);
});

test("automatic language updates need no dropdown or reconnection", async () => {
  const client = geminiClient();
  expect(html).not.toContain('id="conversation-language"');
  await client.element("knowledge-ask").onclick?.();
  expect(client.sockets[0].url).not.toContain("language=");
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "language", language: "mr", mode: "auto" }) });
  expect(client.element("conversation-language-status").textContent).toContain("Marathi");
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "language", language: "hi", mode: "auto" }) });
  expect(client.element("conversation-language-status").textContent).toContain("Hindi");
  expect(client.sockets).toHaveLength(1);
  expect(client.sockets[0].readyState).toBe(1);
  vm.runInContext("stop();", client.context);
});

test("rejected local access stops playback without exposing an account prompt", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "access_denied", message: "Use the localhost page." }) });
  expect(client.element("status").textContent).toContain("Use the localhost page");
  expect(client.audio[0].state).toBe("closed");
  expect(client.microphoneRequests()).toBe(0);
});

test("HTTP local-access rejection closes the voice connection and shows its reason", async () => {
  const client = geminiClient();
  await client.element("knowledge-ask").onclick?.();
  client.context.fetch = async () => ({ ok: false, status: 403, json: async () => ({ code: "local_access_denied", message: "Use localhost." }) });
  await expect(vm.runInContext('api("/config");', client.context)).rejects.toThrow("Use localhost");
  expect(client.element("status").textContent).toContain("Use localhost");
  expect(client.sockets[0].readyState).toBe(3);
});

test("cloud authentication expiry stops microphone/playback and cannot auto-reconnect", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client);
  await client.element("start").onclick?.();
  client.sockets[0].onmessage?.({ data: JSON.stringify({ type: "authentication_required", message: "Refresh your authorised session." }) });
  await flushLocation();
  expect(microphone.stopped()).toBe(1);
  expect(client.audio.every(audio => audio.state === "closed")).toBe(true);
  expect(client.sockets[0].readyState).toBe(3);
  expect(client.element("start").disabled).toBe(true);
  await expect(vm.runInContext("connectLive();", client.context)).rejects.toThrow("Refresh");
  expect(client.sockets).toHaveLength(1);
});

test("cloud reader UI exposes mapped scope without onboarding, uploads or decisions", async () => {
  const client = geminiClient();
  const plant = { tenant: "plant-a", site: "site-a", groups: ["operators"], assets: ["PRESS-1"] };
  client.context.fetch = async (route: string) => ({ ok: true, json: async () => route === "/config"
    ? { mode: "cloud-run", role: "reader", plant, voiceEnabled: true, documentsEnabled: true } : plant });
  await vm.runInContext("initLocalApp();", client.context);
  expect(client.element("knowledge-admin").hidden).toBe(true);
  for (const id of ["asset-register", "document-upload", "folder-upload", "document-approve", "document-reindex", "document-revoke"]) {
    expect(client.element(id).disabled).toBe(true);
  }
  expect(client.element("plant-context").textContent).toContain("Cloud pilot (reader)");
  expect(client.element("plant-context").textContent).toContain("plant-a / site-a");
});

test("folder planning pairs PDF and manifest within their directory and identifies ignored files and asset mappings", async () => {
  const result = await plan([
    file("plant/manual.pdf", "%PDF-1.4"), file("plant/manual.manifest.json", manifest),
    file("plant/sub/manual.pdf", "%PDF-1.4"), file("plant/sub/manual.manifest.json", manifest),
    file("plant/assets.csv", csv), file("plant/README.md", "Synthetic only."),
  ]);
  expect(result.entries.map(e => e.status)).toEqual(["ready", "ready"]);
  expect(result.assets).toEqual([{ tenant: "demo-plant", site: "demo-site", asset: "MCH-004", model: "DEMO-A",
    displayName: "Press 4", line: "demo-line-1" }]);
  expect(result.ignored).toEqual(["plant/README.md"]);
});

test("folder planning surfaces missing pairs and malformed JSON without hiding valid documents", async () => {
  const result = await plan([
    file("plant/missing.pdf", "%PDF-1.4"), file("plant/orphan.manifest.json", manifest),
    file("plant/bad.pdf", "%PDF-1.4"), file("plant/bad.manifest.json", "{"),
    file("plant/good.pdf", "%PDF-1.4"), file("plant/good.manifest.json", manifest),
  ]);
  expect(result.entries.filter(e => e.status === "error")).toHaveLength(3);
  expect(result.entries.find(e => e.name.endsWith("good.pdf"))?.status).toBe("ready");
});

test("folder planning rejects the wrong-model fixture and invalid or duplicate asset metadata", async () => {
  const result = await plan([
    file("plant/manual.pdf", "%PDF-1.4"),
    file("plant/manual.manifest.json", JSON.stringify({ ...demoManifest(), model: "DEMO-B" })),
    file("plant/assets.csv", csv),
  ]);
  expect(result.entries[0]).toMatchObject({ status: "error", error: expect.stringContaining("Model mismatch") });
  await expect(plan([file("plant/assets.csv", "asset,model\nMCH-004,DEMO-A")])).rejects.toThrow("seven-column");
  await expect(plan([file("plant/assets.csv", csv + csv.split("\n")[1])])).rejects.toThrow("Duplicate asset");
  await expect(plan([file("plant/readme.txt", "No documents.")])).rejects.toThrow("no PDFs");
});

test("expired and future revisions are excluded from automatic indexing", async () => {
  const result = await plan([
    file("plant/expired.pdf", "%PDF-1.4"),
    file("plant/expired.manifest.json", JSON.stringify({ ...demoManifest(), expiresAt: Date.now() - 1000 })),
    file("plant/future.pdf", "%PDF-1.4"),
    file("plant/future.manifest.json", JSON.stringify({ ...demoManifest(), effectiveAt: Date.now() + 60000 })),
  ]);
  expect(result.entries.map(e => e.status)).toEqual(["skipped", "skipped"]);
});

test("an indexed ready document is not offered for upload again", () => {
  const node = () => ({ textContent: "", disabled: false, append: () => {} });
  const elements = new Map<string, ReturnType<typeof node>>();
  vm.runInNewContext(controller + "\nfolderPlan = fixture; renderFolderPlan();", {
    fixture: {
      entries: [{ name: "manual.pdf", status: "ready", document: { document_id: "uploaded", checksum: "reviewed" } }],
      assets: [], ignored: [],
    },
    document: {
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, node());
        return elements.get(id);
      },
      createElement: node,
    },
    fetch: async () => ({ ok: true, json: async () => ({ enabled: false }) }),
  });
  expect(elements.get("folder-upload")?.disabled).toBe(true);
  expect(elements.get("folder-status")?.textContent).toContain("0 waiting");
});

test.each(["matching", "changed"])("one-click indexing binds engineer approval to the exact %s checksum", async (checksum) => {
  class Element {
    textContent = "";
    value = "";
    files: File[] = [];
    disabled = false;
    onclick?: () => Promise<void>;
    onchange?: () => Promise<void>;
    append() {}
  }
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const calls: { route: string; body?: Record<string, unknown> }[] = [];
  vm.runInNewContext(controller, {
    btoa,
    AbortController, AbortSignal,
    document: { getElementById: element, createElement: () => new Element() },
    fetch: async (route: string, options?: { body?: string }) => {
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ route, body });
      const responses: Record<string, unknown> = {
        "/config": { voiceEnabled: false, documentsEnabled: true },
        "/api/v1/knowledge/context": { tenant: "demo-plant", site: "demo-site", groups: ["engineers"], assets: ["MCH-004"] },
        "/api/v1/knowledge/assets": { ok: true },
        "/api/v1/knowledge/documents": { document_id: "uploaded", checksum: "matching", status: "awaiting_approval" },
        "/api/v1/knowledge/documents/uploaded": { checksum, status: "awaiting_approval" },
        "/api/v1/knowledge/documents/uploaded/decision": { document_id: "uploaded", status: "ready" },
      };
      return { ok: true, json: async () => responses[route] };
    },
  });

  element("document-folder").files = [
    file("plant/manual.pdf", "%PDF-1.4"),
    file("plant/manual.manifest.json", manifest),
    file("plant/assets.csv", csv),
  ];
  await element("document-folder").onchange?.();
  await element("folder-upload").onclick?.();
  const approval = calls.find(c => c.route.endsWith("/decision"));
  if (checksum === "matching") {
    expect(approval?.body).toMatchObject({ checksum: "matching", decision: "approved" });
    expect(element("folder-action-status").textContent).toContain("1 indexed");
    expect(element("folder-upload").disabled).toBe(true);
  } else {
    expect(approval).toBeUndefined();
    expect(element("folder-action-status").textContent).toContain("0 indexed; 1 failed");
  }
});

test("cloud logout releases capture/playback/socket, clears sensitive state and cannot reconnect or replay", async () => {
  const client = geminiClient(), microphone = syntheticMicrophone(client), redirects: string[] = [];
  client.context.location.replace = (path: string) => redirects.push(path);
  vm.runInContext("cloudMode = true;", client.context);
  await vm.runInContext("start();", client.context);
  for (const id of ["chat", "receipts", "knowledge-sources", "document-content", "gemini-answer"]) {
    client.element(id).textContent = "PRIVATE content";
  }
  client.element("knowledge-query").value = client.element("knowledge-machine").value = "PRIVATE input";
  vm.runInContext("submissionBusy = true; folderPlan = {secret:'PRIVATE'}; voiceRetryTimer = setTimeout(() => connectLive(), 100);", client.context);
  const before = client.sockets.length;
  await vm.runInContext("logout();", client.context);
  expect(microphone.stopped()).toBeGreaterThan(0);
  expect(client.sockets.every(socket => socket.readyState === 3)).toBe(true);
  expect(client.audio.every(context => context.state === "closed")).toBe(true);
  vm.runInContext('onServer({data:JSON.stringify({type:"receipt",kind:"query",state:"unknown",request_id:"PRIVATE late output"})}); recoverVoice("late");', client.context);
  for (const id of ["chat", "receipts", "knowledge-sources", "document-content", "gemini-answer", "knowledge-query", "knowledge-machine"]) {
    expect(client.element(id).textContent + client.element(id).value).not.toContain("PRIVATE");
  }
  expect(client.element("knowledge-query").value).toBe("");
  expect(vm.runInContext("folderPlan === undefined && authenticationBlocked && !voiceWanted && !submissionBusy", client.context)).toBe(true);
  await expect(vm.runInContext("connectLive();", client.context)).rejects.toThrow("authorised");
  expect(client.sockets).toHaveLength(before);
  expect(client.routes.filter(route => route === "/auth/logout")).toHaveLength(1);
  expect(redirects).toEqual(["/"]);
});

test("logout aborts pending APIs and releases a late microphone grant without opening a socket", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  client.context.location.replace = () => {};
  vm.runInContext("cloudMode = true;", client.context);
  let grant: (capture: unknown) => void = () => {};
  client.context.navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
  const enabling = vm.runInContext("activateHandsFree();", client.context);
  let signal: AbortSignal | undefined;
  client.context.fetch = async (route: string, options: { signal: AbortSignal }) => {
    if (route !== "/pending") return { ok: true };
    signal = options.signal;
    return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("Request aborted."))));
  };
  const pending = vm.runInContext('api("/pending");', client.context).catch((error: Error) => error);
  await vm.runInContext("logout();", client.context);
  grant(mic.capture); await enabling;
  expect(signal?.aborted).toBe(true);
  expect((await pending).message).toContain("aborted");
  expect(mic.stopped()).toBe(1);
  expect(client.sockets).toHaveLength(0);
});

test("a late manifest read cannot restore sensitive content after logout", async () => {
  const client = geminiClient();
  client.context.location.replace = () => {};
  vm.runInContext("cloudMode = true;", client.context);
  let finish: (content: string) => void = () => {};
  Object.assign(client.element("document-manifest-file"), { files: [{ text: () => new Promise(resolve => { finish = resolve; }) }] });
  const reading = client.element("document-manifest-file").onchange?.();
  await vm.runInContext("logout();", client.context);
  finish('{"secret":"PRIVATE manifest"}'); await reading;
  expect(client.element("document-manifest").value).toBe("");
  expect(client.element("document-status").textContent).toBe("");
});

test("failed server logout is explicit after local teardown and never claims signed out or reconnects", async () => {
  const client = geminiClient(), redirects: string[] = [];
  client.context.location.replace = (path: string) => redirects.push(path);
  client.context.fetch = async () => ({ ok: false });
  vm.runInContext("cloudMode = true;", client.context);
  await vm.runInContext("logout();", client.context);
  expect(client.element("logout-status").textContent).toContain("server logout could not be confirmed");
  expect(client.element("logout-retry").hidden).toBe(false);
  expect(redirects).toEqual([]);
  expect(client.sockets).toHaveLength(0);
  expect(vm.runInContext("loggingOut && authenticationBlocked", client.context)).toBe(true);
});

test("signed-out shell never signs in automatically; explicit Sign in posts once and returns to a fresh root", async () => {
  const signedOut = readFileSync(new URL("../client/signed-out.html", import.meta.url), "utf8");
  const script = signedOut.match(/<script data-workspace-auth>([\s\S]*?)<\/script>/)![1];
  const controls = new Map<string, { onclick?: () => Promise<void>; disabled?: boolean; textContent?: string }>();
  const calls: string[] = [], redirects: string[] = [];
  vm.runInNewContext(script, {
    document: { getElementById: (id: string) => { if (!controls.has(id)) controls.set(id, {}); return controls.get(id); } },
    fetch: async (url: string, options: { method: string; body: string }) => {
      expect(options).toMatchObject({ method: "POST", body: "{}" }); calls.push(url); return { ok: true };
    },
    location: { replace: (path: string) => redirects.push(path) },
  });
  expect(calls).toEqual([]);
  await controls.get("sign-in")!.onclick!();
  expect(calls).toEqual(["/auth/login"]);
  expect(redirects).toEqual(["/"]);
  expect(signedOut).toContain("does not force an account chooser");
});

const pcmPositions = (packets: unknown[]) => packets.filter(packet => typeof packet !== "string")
  .flatMap(packet => [...new Int16Array(packet as ArrayBuffer)]);
// Each synthetic speech frame carries its index as a constant level so ordering survives PCM16 conversion.
const indexed = (index: number, length = 320) => new Float32Array(length).fill(.05 + index / 1000);

test("the worker can talk as soon as the microphone is live; speech before ready is sent in order once Live is ready", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  client.holdReady();
  const starting = vm.runInContext("activateHandsFree();", client.context);
  await vi.waitFor(() => expect(client.element("voice-orb").dataset.state).toBe("listening"));
  expect(client.element("status").textContent).toBe("Listening · voice connecting…");
  expect(client.element("voice-help").textContent).toContain("Start speaking now");
  const sendAudio = mic.nodes[0].port.onmessage!;
  for (let i = 0; i < 30; i++) sendAudio({ data: indexed(i) });
  expect(client.element("voice-orb").dataset.state).toBe("hearing");
  expect(client.element("status").textContent).toBe("I hear you · voice connecting…");
  expect(client.sockets).toHaveLength(1);
  expect(client.sockets[0].sent).toHaveLength(0);

  client.releaseReady();
  await starting;
  for (let i = 30; i < 33; i++) sendAudio({ data: indexed(i) });
  await vi.waitFor(() => expect(pcmPositions(client.sockets[0].sent)).toHaveLength(33 * 320));
  const levels = pcmPositions(client.sockets[0].sent);
  const order = Array.from({ length: 33 }, (_, i) => levels[i * 320]);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(new Set(order).size).toBe(33);
  expect(client.sockets[0].sent.every(packet => (packet as unknown as ArrayBuffer).byteLength <= 6400)).toBe(true);
  expect(client.element("status").textContent).not.toContain("connecting");
  expect(vm.runInContext("startupAudio", client.context)).toBeUndefined();
  vm.runInContext("stop();", client.context);
});

test("RNNoise selected/raw pairs captured before ready are flushed as bounded, aligned audio_frame packets", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  vm.runInContext("denoisingAvailable = true;", client.context);
  client.holdReady();
  const starting = vm.runInContext("activateHandsFree();", client.context);
  await vi.waitFor(() => expect(client.element("voice-orb").dataset.state).toBe("listening"));
  for (let i = 0; i < 40; i++) mic.nodes[0].port.onmessage!({ data: {
    selected: new Float32Array(480).fill((i + 1) / 2000), raw: new Float32Array(480).fill((i + 1) / 1000),
    speech_probability: .9, processing_ms: .5 } });
  expect(client.sockets[0].sent).toHaveLength(0);
  client.releaseReady();
  await starting;
  await vi.waitFor(() => expect(vm.runInContext("startupAudio", client.context)).toBeUndefined());
  const frames = client.sockets[0].sent.map(text => JSON.parse(text)).filter(packet => packet.type === "audio_frame");
  const decode = (value: string) => { const bytes = Buffer.from(value, "base64"); return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2); };
  const selected = frames.flatMap(packet => [...decode(packet.selected)]), raw = frames.flatMap(packet => [...decode(packet.raw)]);
  expect(selected).toHaveLength(40 * 160);
  expect(frames.every(packet => Buffer.from(packet.selected, "base64").length <= 6400
    && Buffer.from(packet.selected, "base64").length === Buffer.from(packet.raw, "base64").length)).toBe(true);
  const firstOf = (values: number[]) => Array.from({ length: 40 }, (_, i) => values[i * 160]);
  expect(firstOf(selected)).toEqual([...firstOf(selected)].sort((a, b) => a - b));
  expect(firstOf(raw).every((value, i) => Math.abs(value - 2 * firstOf(selected)[i]) <= 2)).toBe(true);
  vm.runInContext("stop();", client.context);
});

test("a connection that fails before ready discards early speech visibly and never sends it", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  client.holdReady();
  const starting = vm.runInContext("activateHandsFree();", client.context);
  await vi.waitFor(() => expect(client.element("voice-orb").dataset.state).toBe("listening"));
  for (let i = 0; i < 10; i++) mic.nodes[0].port.onmessage!({ data: indexed(i) });
  client.releaseReady(true);
  await starting;
  expect(client.sockets.flatMap(socket => socket.sent).filter(packet => typeof packet !== "string")).toHaveLength(0);
  expect(client.element("voice-orb").dataset.state).toBe("blocked");
  expect(client.element("status").textContent).toContain("What you said while voice was connecting was not sent.");
  expect(vm.runInContext("startupAudio", client.context)).toBeUndefined();
});

test("pausing while voice connects discards early speech; a late ready cannot send it", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  client.holdReady();
  const starting = vm.runInContext("activateHandsFree();", client.context);
  await vi.waitFor(() => expect(client.element("voice-orb").dataset.state).toBe("listening"));
  const sendAudio = mic.nodes[0].port.onmessage!;
  for (let i = 0; i < 10; i++) sendAudio({ data: indexed(i) });
  await client.element("stop").onclick?.();
  client.releaseReady();
  await starting;
  sendAudio({ data: indexed(10) });
  await flushLocation();
  expect(client.sockets.flatMap(socket => socket.sent).filter(packet => typeof packet !== "string")).toHaveLength(0);
  expect(client.element("voice-orb").dataset.state).toBe("paused");
});

test("speech beyond the startup cap is dropped with a visible request to repeat it, never partially replayed", async () => {
  const client = geminiClient(), mic = syntheticMicrophone(client);
  client.holdReady();
  const starting = vm.runInContext("activateHandsFree();", client.context);
  await vi.waitFor(() => expect(client.element("voice-orb").dataset.state).toBe("listening"));
  const sendAudio = mic.nodes[0].port.onmessage!;
  for (let i = 0; i < 601; i++) sendAudio({ data: new Float32Array(320).fill(.05) });
  expect(client.element("voice-orb").dataset.state).toBe("connecting");
  expect(client.element("status").textContent).toContain("was not sent");
  client.releaseReady();
  await starting;
  expect(client.element("voice-orb").dataset.state).toBe("listening");
  expect(client.element("status").textContent).toContain("Please say that again");
  expect(client.sockets[0].sent.filter(packet => typeof packet !== "string")).toHaveLength(0);
  sendAudio({ data: new Float32Array(320).fill(.05) });
  expect(pcmPositions(client.sockets[0].sent)).toHaveLength(320);
  vm.runInContext("stop();", client.context);
});
