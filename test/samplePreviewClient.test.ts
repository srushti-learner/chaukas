import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, test, vi } from "vitest";

const source = readFileSync(new URL("../client/preview.js", import.meta.url), "utf8");

function preview(role?: string, liveVoice = false, fullPlatform = false) {
  class Control extends EventTarget {
    id = "";
    textContent = "";
    href = "";
    hidden = false;
    className = "";
    children: Control[] = [];
    dataset: Record<string, string> = {};
    attributes = new Map<string, string>();
    classList = { add: vi.fn() };
    style = { setProperty: vi.fn() };
    onclick?: () => void;
    append(...children: Control[]) { this.children.push(...children); }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    querySelector() { return this.children[0]; }
    focus() { document.activeElement = this; }
    closest(selector: string) { return selector.split(",").some(value => value.trim() === "#" + this.id) ? this : null; }
  }
  const elements = new Map(["sign-in", "sign-in-hero", "sign-in-again", "voice-orb", "status", "voice-help",
    "voice-caption", "start", "stop", "keyboard-fallback"].map(id => {
    const control = new Control(); control.id = id;
    return [id, control];
  }));
  const document = Object.assign(new EventTarget(), {
    head: new Control(), body: new Control(), title: "", activeElement: undefined as Control | undefined,
    documentElement: { dataset: { publicDemo: "true", sampleHome: role ? "" : "true", samplePreview: "", prototypeVoice: liveVoice ? "true" : "",
      prototypePlatform: fullPlatform ? "true" : "" } },
    createElement: () => new Control(), getElementById: (id: string) => elements.get(id),
  });
  const network = vi.fn<typeof fetch>(async () => { throw new Error("No network access permitted"); });
  const microphone = vi.fn(() => { throw new Error("No microphone access permitted"); });
  const socket = vi.fn(() => { throw new Error("No socket access permitted"); });
  const assign = vi.fn();
  const context = vm.createContext({ document, location: Object.assign(new URL("https://demo.example/" + (role ? "?preview=" + role : "")), { assign }),
    URL, URLSearchParams, Response, Element: Control, fetch: network, navigator: { mediaDevices: { getUserMedia: microphone } },
    WebSocket: socket, setTimeout, clearTimeout, setInterval, clearInterval });
  vm.runInContext(source, context);
  return { document, elements, network, microphone, socket, assign, fetch: context.fetch as typeof fetch };
}

test("full-platform role choice creates a real server session instead of opening a browser walkthrough", async () => {
  const ui = preview(undefined, false, true);
  ui.network.mockResolvedValue(new Response(JSON.stringify({ status: "signed_in" })));
  const sheet = ui.document.body.children[0]!, roles = sheet.children[0]!.children.find(child => child.attributes.get("aria-label") === "Preview role")!;
  const event = new Event("click", { cancelable: true });
  roles.children[1]!.dispatchEvent(event);
  await vi.waitFor(() => expect(ui.assign).toHaveBeenCalledWith("/"));
  expect(event.defaultPrevented).toBe(true);
  expect(ui.network).toHaveBeenCalledWith("/auth/prototype", expect.objectContaining({
    method: "POST", body: JSON.stringify({ alias: "engineer@plant.example" }),
  }));
  expect(ui.fetch).toBe(ui.network);
});
test("full-platform sign-in failure stays on the landing page and reports the server error", async () => {
  const ui = preview(undefined, false, true);
  ui.network.mockResolvedValue(new Response(JSON.stringify({ message: "Alias suspended" }), { status: 403 }));
  const sheet = ui.document.body.children[0]!, panel = sheet.children[0]!;
  const roles = panel.children.find(child => child.attributes.get("aria-label") === "Preview role")!;
  roles.children[0]!.dispatchEvent(new Event("click", { cancelable: true }));
  await vi.waitFor(() => expect(panel.children.find(child => child.className === "preview-sheet-note")!.textContent).toBe("Alias suspended"));
  expect(ui.assign).not.toHaveBeenCalled();
});
test("the public intro prepopulates three aliases and opens the role chooser without authentication", () => {
  const ui = preview();
  const sheet = ui.document.body.children[0]!;
  expect(sheet.hidden).toBe(true);
  ui.elements.get("sign-in")!.onclick!();
  expect(sheet.hidden).toBe(false);
  const roles = sheet.children[0]!.children.find(child => child.attributes.get("aria-label") === "Preview role")!;
  expect(roles.children.map(link => link.href)).toEqual(["/?preview=worker", "/?preview=engineer", "/?preview=admin"]);
  expect(roles.children.map(link => link.children[0]!.textContent)).toEqual(["Sign in as Worker", "Sign in as Engineer", "Sign in as Admin"]);
  expect(roles.children.map(link => link.children[2]!.textContent)).toEqual([
    expect.stringContaining("worker@plant.example"), expect.stringContaining("engineer@plant.example"),
    expect.stringContaining("admin@plant.example"),
  ]);
  const text = (node: typeof sheet): string => [node.textContent, ...node.children.map(text)].join(" ");
  expect(ui.document.title).toBe("Chaukas — Home");
  expect(text(sheet)).not.toMatch(/\b(?:synthetic|demo|sample)\b/i);
  expect(ui.network).not.toHaveBeenCalled();
});

test("conversation playback uses natural wording without implying a microphone or provider connection", () => {
  vi.useFakeTimers();
  try {
    const ui = preview("worker");
    const click = (id: string) => {
      const event = new Event("click");
      Object.defineProperty(event, "target", { value: ui.elements.get(id) });
      ui.document.dispatchEvent(event);
    };
    click("start");
    expect(ui.elements.get("status")!.textContent).toBe("Starting playback");
    vi.advanceTimersByTime(900);
    expect(ui.elements.get("status")!.textContent).toBe("Conversation playback");
    expect(ui.elements.get("voice-help")!.textContent).toBe("Microphone off.");
    click("stop");
    expect(ui.elements.get("status")!.textContent).toBe("Playback paused");
    expect(ui.network).not.toHaveBeenCalled();
    expect(ui.microphone).not.toHaveBeenCalled();
    expect(ui.socket).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

test.each(["worker", "engineer"])("%s live test voice uses the real config and does not intercept microphone controls", async role => {
  const ui = preview(role, true);
  ui.network.mockResolvedValue(new Response(JSON.stringify({ voiceEnabled: true, geminiAnswers: true, voice: "Sulafat" })));
  expect(await (await ui.fetch("/config")).json()).toMatchObject({ voiceEnabled: true, geminiAnswers: true, voice: "Sulafat" });
  expect(ui.network).toHaveBeenCalledOnce();
  expect(ui.document.documentElement.dataset.samplePreview).toBe("false");
  const event = new Event("click", { cancelable: true });
  Object.defineProperty(event, "target", { value: ui.elements.get("start") });
  ui.document.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(ui.elements.get("status")!.textContent).toBe("");
  expect(ui.elements.get("voice-caption")!.textContent).toBe("");
  expect(ui.document.body.children[0]!.children[1]!.textContent).toContain("Voice uses Gemini");
});

test("live test config failures are surfaced rather than faking voice availability", async () => {
  const ui = preview("engineer", true);
  ui.network.mockResolvedValue(new Response(JSON.stringify({ message: "Renew voice access" }), { status: 401 }));
  const response = await ui.fetch("/config");
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ message: "Renew voice access" });
});

test.each(["worker", "engineer", "admin"])("%s sample config and role context never fetch a real server configuration", async role => {
  const ui = preview(role);
  const config = await (await ui.fetch("/config")).json();
  expect(config).toMatchObject({ role, geminiAnswers: false, conversationContinuityEnabled: false,
    denoisingCandidateEnabled: false, automaticProgressInterruption: false });
  const context = await (await ui.fetch("/api/v1/plant/context")).json();
  expect(context).toMatchObject({ email: `${role}@plant.example`, role,
    permissions: { requestsReview: role === "engineer", peopleManage: role === "admin" } });
  expect(ui.document.documentElement.dataset.samplePreview).toBe("true");
  await expect(ui.fetch("https://workspace.example/api/v1/plant/context")).rejects.toThrow("Network requests are disabled");
  await expect(ui.fetch("/ws")).rejects.toThrow("Network requests are disabled");
  expect(ui.network).not.toHaveBeenCalled();
});

test("simulated decisions are confined to that visitor's page and never reach a provider", async () => {
  const first = preview("engineer"), second = preview("engineer");
  await first.fetch("/api/v1/plant/requests/1042/decision", { method: "POST", body: JSON.stringify({ decision: "approved", reason: "Sample only" }) });
  const requests = async (ui: ReturnType<typeof preview>) => {
    const body = await (await ui.fetch("/api/v1/plant/requests")).json() as { requests: { id: number; status: string }[] };
    return body.requests;
  };
  expect((await requests(first)).find(r => r.id === 1042)?.status).toBe("approved");
  expect((await requests(second)).find(r => r.id === 1042)?.status).toBe("pending");
  expect(first.network).not.toHaveBeenCalled();
  expect(second.network).not.toHaveBeenCalled();
  const receipt = await (await first.fetch("/api/v1/plant/requests/1042/cmms/submit", { method: "POST" })).json();
  expect(receipt).toMatchObject({ say: expect.not.stringMatching(/\b(?:synthetic|demo|sample)\b/i) });
  expect(receipt).toMatchObject({ say: expect.stringContaining("Not submitted to MaintainX.") });
  expect(first.network).not.toHaveBeenCalled();
});

test("equipment and document responses use ordinary labels while keeping their references", async () => {
  const ui = preview("engineer");
  const context = await (await ui.fetch("/api/v1/plant/context")).json();
  expect(context).toMatchObject({ tenant: "Plant" });
  const record = await (await ui.fetch("/api/v1/plant/cmms?operation=asset_details&assetId=pump-p101")).json();
  expect(record).toMatchObject({ result: { headline: "Equipment record." } });
  const response = await (await ui.fetch("/api/v1/knowledge/query")).json();
  expect(response).toMatchObject({ answer: expect.not.stringMatching(/\b(?:synthetic|demo|sample)\b/i),
    evidence: [{ title: "P-101 operation and maintenance manual", revision: "C", page_start: 14 }] });
  expect(ui.network).not.toHaveBeenCalled();
});
