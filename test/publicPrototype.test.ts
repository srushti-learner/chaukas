import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { afterEach, expect, test, vi } from "vitest";
import { Storage } from "@google-cloud/storage";
import { defaultConfig } from "../src/config.js";
import { createPublicPrototype } from "../src/publicPrototype.js";
import { GcsPrototypeBudget, PrototypeLimit } from "../src/prototypeBudget.js";
import type { BridgeFactory } from "../src/server.js";

const apps: Awaited<ReturnType<typeof createPublicPrototype>>[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await Promise.all(apps.splice(0).map(app => app.close()));
  vi.restoreAllMocks();
});
const cfg = () => defaultConfig({ dbPath: ":memory:", useVertex: true, vertexProject: "offline-test",
  ragTransferApproved: true, secondListenEnabled: false });
const origin = "http://127.0.0.1";
async function setup(options: { budget?: { reserve(): Promise<void> }; connectionMs?: number } = {}) {
  const audio = vi.fn(), text = vi.fn(), closed = vi.fn();
  const bridge: BridgeFactory = (_cfg, _chaukas, _session, toClient) => ({
    start: async () => { toClient("event", { type: "ready" }); },
    close: closed,
    sendAudio: pcm => { audio(pcm); toClient("audio", Buffer.from([1, 0, 2, 0])); },
    sendText: value => { text(value); toClient("event", { type: "turn_complete" }); },
  });
  const reserve = vi.fn(async () => {});
  const app = await createPublicPrototype({ origin, cfg: cfg(), budget: options.budget ?? { reserve },
    bridgeFactory: bridge, connectionMs: options.connectionMs });
  apps.push(app);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const port = (app.server.address() as AddressInfo).port;
  const request = (path: string, cookie?: string, headers: http.OutgoingHttpHeaders = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http.get({ hostname: "127.0.0.1", port, path, headers: { host: "127.0.0.1", ...(cookie ? { cookie } : {}), ...headers } }, response => {
      let body = "";
      response.on("data", chunk => { body += String(chunk); });
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body }));
    }).on("error", reject);
  });
  const login = async (role = "engineer") => {
    const response = await request("/?preview=" + role);
    return response.headers["set-cookie"]![0].split(";")[0];
  };
  const socket = (cookie?: string, requestOrigin = origin) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      origin: requestOrigin, headers: { host: "127.0.0.1", ...(cookie ? { cookie } : {}) },
    });
    sockets.push(ws);
    return ws;
  };
  return { request, login, socket, reserve, audio, text, closed };
}
test("live aliases enable actual microphone assets but expose no plant backend or credentials", async () => {
  const ui = await setup();
  expect((await ui.request("/config")).status).toBe(401);
  const page = await ui.request("/?preview=engineer");
  expect(page.body).toContain('data-prototype-voice="true"');
  expect(page.body).toContain('src="/audio/progress-speech.js"');
  expect(page.body).toContain('src="/audio/playback-queue.js"');
  expect(page.body).toContain('src="/audio/voice-start-buffer.js"');
  expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
  expect(page.headers["content-security-policy"]).toContain("worker-src blob:");
  expect(page.headers["permissions-policy"]).toContain("microphone=(self)");
  expect(page.headers["set-cookie"]![0]).toMatch(/Secure; HttpOnly; SameSite=Strict/);
  const cookie = page.headers["set-cookie"]![0].split(";")[0];
  expect(JSON.parse((await ui.request("/config", cookie)).body)).toMatchObject({ voiceEnabled: true, geminiAnswers: true });
  expect((await ui.request("/audio/voice-start-buffer.js", cookie)).body).toContain("class VoiceStartBuffer");
  for (const path of ["/api/v1/plant/context", "/api/v1/plant/requests", "/auth/plant", "/console", "/src/server.ts"]) {
    expect((await ui.request(path, cookie)).status).toBe(404);
  }
  expect(ui.reserve).not.toHaveBeenCalled();
});
test("external links open public role pages without relaxing cross-site API or host admission", async () => {
  const ui = await setup();
  const headers = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  expect((await ui.request("/", undefined, headers)).status).toBe(200);
  const page = await ui.request("/?preview=engineer", undefined, headers);
  expect(page.status).toBe(200);
  const cookie = page.headers["set-cookie"]![0].split(";")[0];
  expect((await ui.request("/config", cookie, headers)).status).toBe(403);
  expect((await ui.request("/?preview=engineer", cookie, { ...headers, "sec-fetch-mode": "cors" })).status).toBe(403);
  expect((await ui.request("/?preview=engineer", cookie, { ...headers, host: "foreign.example" })).status).toBe(403);
  expect(ui.reserve).not.toHaveBeenCalled();
});
test.each(["worker", "engineer"])("%s PCM microphone frames and real audio replies traverse the existing voice bridge", async role => {
  const ui = await setup(), cookie = await ui.login(role);
  const ws = ui.socket(cookie);
  expect(JSON.parse(String((await once(ws, "message"))[0]))).toEqual({ type: "ready" });
  ws.send(Buffer.from([3, 0, 4, 0]));
  const [reply, binary] = await once(ws, "message");
  expect(binary).toBe(true);
  expect(reply).toEqual(Buffer.from([1, 0, 2, 0]));
  expect(ui.audio).toHaveBeenCalledWith(Buffer.from([3, 0, 4, 0]));
  ws.send(JSON.stringify({ type: "text_input", text: "Who are you?" }));
  expect(JSON.parse(String((await once(ws, "message"))[0]))).toEqual({ type: "turn_complete" });
  expect(ui.text).toHaveBeenCalledWith("Who are you?");
  expect(ui.reserve).toHaveBeenCalledOnce();
  ws.close();
  await once(ws, "close");
});
test("missing and foreign-origin sessions never reserve quota or start a model", async () => {
  const ui = await setup();
  for (const [cookie, requestOrigin] of [[undefined, origin], [await ui.login(), "https://foreign.example"]]) {
    const ws = ui.socket(cookie, requestOrigin);
    const [error] = await once(ws, "error");
    expect(String(error)).toContain("401");
  }
  expect(ui.reserve).not.toHaveBeenCalled();
  expect(ui.audio).not.toHaveBeenCalled();
});
test("budget exhaustion is explicit and fails closed before opening the voice bridge", async () => {
  const ui = await setup({ budget: { reserve: async () => { throw new PrototypeLimit("Voice allowance exhausted"); } } });
  const ws = ui.socket(await ui.login());
  expect(JSON.parse(String((await once(ws, "message"))[0]))).toEqual({ type: "error", message: "Voice allowance exhausted" });
  expect(ui.closed).not.toHaveBeenCalled();
});
test("the concurrent voice cap rejects a third connection before consuming quota", async () => {
  const ui = await setup();
  for (let n = 0; n < 2; n++) {
    const ws = ui.socket(await ui.login());
    expect(JSON.parse(String((await once(ws, "message"))[0]))).toEqual({ type: "ready" });
  }
  const third = ui.socket(await ui.login());
  expect(String((await once(third, "error"))[0])).toContain("429");
  expect(ui.reserve).toHaveBeenCalledTimes(2);
});
test("quota-service failure does not fall back to an unmetered model connection", async () => {
  const ui = await setup({ budget: { reserve: async () => { throw new Error("Quota store unavailable"); } } });
  const ws = ui.socket(await ui.login());
  expect(JSON.parse(String((await once(ws, "message"))[0]))).toMatchObject({
    type: "error", message: expect.stringContaining("No model connection was opened"),
  });
  expect(ui.closed).not.toHaveBeenCalled();
});
test("voice connections expire and close their real bridge", async () => {
  const ui = await setup({ connectionMs: 120 });
  const ws = ui.socket(await ui.login());
  expect(JSON.parse(String((await once(ws, "message"))[0]))).toEqual({ type: "ready" });
  expect(JSON.parse(String((await once(ws, "message"))[0]))).toMatchObject({ type: "error", message: expect.stringContaining("limit") });
  await once(ws, "close");
  await vi.waitFor(() => expect(ui.closed).toHaveBeenCalledOnce());
});
test("public voice rejects any attempt to attach production storage or providers", async () => {
  await expect(createPublicPrototype({ origin, cfg: { ...cfg(), cmmsProvider: "maintainx" },
    budget: { reserve: async () => {} } })).rejects.toThrow("isolated");
});
test("persistent quota uses ten immutable slots and does not reset with a new gateway instance", async () => {
  const storage = new Storage({ projectId: "offline" });
  const bucket = storage.bucket("isolated-voice-test");
  vi.spyOn(storage, "bucket").mockReturnValue(bucket);
  const file = bucket.file.bind(bucket), used = new Set<string>();
  vi.spyOn(bucket, "file").mockImplementation(name => {
    const entry = file(name);
    vi.spyOn(entry, "save").mockImplementation(async (_bytes, options) => {
      expect(options).toMatchObject({ preconditionOpts: { ifGenerationMatch: 0 } });
      if (used.has(name)) throw Object.assign(new Error("Already reserved"), { code: 412 });
      used.add(name);
    });
    return entry;
  });
  for (let n = 0; n < 10; n++) await new GcsPrototypeBudget("isolated-voice-test", "fixed-campaign", storage).reserve();
  await expect(new GcsPrototypeBudget("isolated-voice-test", "fixed-campaign", storage).reserve()).rejects.toThrow("allowance");
  expect(used.size).toBe(10);
});
