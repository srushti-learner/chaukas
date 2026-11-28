import { afterEach, expect, test } from "vitest";
import http from "node:http";
import { WebSocket } from "ws";
import { PlantAuth, parsePlantRoster } from "../src/plantAuth.js";
import { createApp, type App } from "../src/server.js";
import { defaultConfig } from "../src/config.js";
import { demoEngineer, demoReader, demoManifest, syntheticPdf, DemoKnowledgeProvider } from "../scripts/ragFixtures.js";
import { freshDb } from "./helpers.js";
import type { Db } from "../src/db.js";
import type { Session } from "../src/pipeline.js";
import { createRagBrowserDemo } from "../scripts/rag-browser-demo.js";

const apps: App[] = [];
const databases: Db[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); for (const db of databases.splice(0)) db.close(); });
const request = (cookie = "", origin = "http://localhost:8080") => ({
  headers: { cookie, origin },
}) as http.IncomingMessage;

test("malformed roster entries fail explicitly before sign-in is enabled", () => {
  for (const roster of [[null], [{ ...demoReader, subject: 42 }], [{ ...demoReader, groups: [] }]]) {
    expect(() => parsePlantRoster(roster)).toThrow("Invalid plant roster");
  }
  expect(parsePlantRoster([demoReader])).toEqual([demoReader]);
});

test("synthetic browser demo is loopback-only, retains engineer gates and disables voice", async () => {
  expect(() => createRagBrowserDemo("http://public.example:8081")).toThrow("127.0.0.1");
  const origin = "http://127.0.0.1:8081";
  const app = createRagBrowserDemo(origin, new DemoKnowledgeProvider());
  apps.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No demo address");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { host: new URL(origin).host, origin, "content-type": "application/json" };
  const post = (route: string, body: unknown, cookie = "") => fetch(base + route, {
    method: "POST", headers: { ...headers, cookie }, body: JSON.stringify(body),
  });
  const rejectedHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = http.get(base + "/auth/config", { headers: { host: "attacker.example" } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    req.on("error", reject);
  });
  expect(rejectedHost).toBe(403);
  expect(await (await fetch(base + "/auth/config", { headers })).json()).toMatchObject({ enabled: true, localDemo: true });
  expect((await post("/api/v1/knowledge/assets", { asset: "MCH-004", model: "DEMO-A" })).status).toBe(401);
  expect((await post("/auth/login", { credential: "arbitrary-engineer" })).status).toBe(401);
  const engineer = await post("/auth/login", { credential: "local-synthetic-engineer" });
  const engineerCookie = engineer.headers.get("set-cookie")!.split(";")[0];
  expect((await post("/api/v1/knowledge/assets", { asset: "MCH-004", model: "DEMO-A" }, engineerCookie)).status).toBe(201);
  const reader = await post("/auth/login", { credential: "local-synthetic-reader" });
  const readerCookie = reader.headers.get("set-cookie")!.split(";")[0];
  expect((await post("/api/v1/knowledge/assets", { asset: "MCH-014", model: "DEMO-B" }, readerCookie)).status).toBe(403);
  expect((await fetch(base + "/auth/login", {
    method: "POST", headers: { ...headers, origin: "https://attacker.example" },
    body: JSON.stringify({ credential: "local-synthetic-engineer" }),
  })).status).toBe(403);
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { ...headers, cookie: engineerCookie } });
  const message = await new Promise<string>((resolve, reject) => {
    ws.once("message", (data) => resolve(String(data)));
    ws.once("error", reject);
  });
  expect(JSON.parse(message)).toMatchObject({ type: "error", message: expect.stringContaining("Voice is disabled") });
  ws.close();
});

test("verified subject mapping controls role and plant; client identity strings and expired accounts cannot grant access", async () => {
  const auth = new PlantAuth("public-client-id", "http://localhost:8080", [demoEngineer, demoReader], async (credential) => ({
    subject: credential, expiresAt: credential === "expired" ? 1 : Date.now() + 10000,
  }));
  await expect(auth.login("arbitrary-user")).rejects.toMatchObject({ code: "forbidden" });
  const cookie = await auth.login(demoReader.subject);
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Strict");
  expect(auth.identity(request(cookie))).toMatchObject({ user: "demo-reader", role: "reader" });
  expect(() => auth.identity(request())).toThrow("Sign in");
  expect(() => auth.checkOrigin(request(cookie, "https://attacker.example"))).toThrow();
  expect(() => new PlantAuth("client", "http://public.example", [demoReader])).toThrow("exact app origin");
});

test("live demo requires sharing and forwards authenticated typed questions without weakening session checks", async () => {
  const conn = freshDb(); databases.push(conn);
  const origin = "http://127.0.0.1:8083";
  const auth = new PlantAuth("synthetic-local-demo", origin, [demoReader], async () => ({
    subject: demoReader.subject, expiresAt: Date.now() + 60000,
  }));
  const typed: string[] = [];
  const weatherLocations: unknown[] = [];
  let sessionLanguage = "";
  let sessionTimeZone = "";
  let receivedText: () => void = () => {};
  const received = new Promise<void>(resolve => { receivedText = resolve; });
  const options = {
    conn, plantAuth: auth, knowledgeProvider: new DemoKnowledgeProvider(), secondListener: null,
    localDemo: true, localDemoLive: true,
    cfg: defaultConfig({ dbPath: ":memory:", useVertex: true, ragEnabled: true, ragTransferApproved: true }),
  };
  expect(() => createApp({ ...options, cfg: { ...options.cfg, ragTransferApproved: false } })).toThrow("explicit excerpt sharing");
  const app = createApp({ ...options, bridgeFactory: (_cfg, _c, _s, send) => ({
    start: async () => { sessionLanguage = _s.language; sessionTimeZone = _s.timeZone; send("event", { type: "ready", model: "fake" }); },
    sendAudio: () => {}, sendText: text => { typed.push(text); receivedText(); }, close: () => {},
    setWeatherLocation: (value, requestId) => { weatherLocations.push(value); send("event", { type: "weather_location", status: value === null ? "cleared" : "enabled", ...(requestId ? { request_id: requestId } : {}) }); },
  }) });
  apps.push(app);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No demo address");
  const base = `http://127.0.0.1:${address.port}`;
  expect(await (await fetch(base + "/auth/config")).json()).toMatchObject({ geminiAnswers: true, liveDemo: true, weatherLocationEnabled: true });
  const login = await fetch(base + "/auth/login", {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ credential: "synthetic" }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const socket = new WebSocket(base.replace("http:", "ws:") + "/ws?time_zone=Asia%2FKolkata", { headers: { cookie, origin } });
  await new Promise<void>((resolve, reject) => { socket.once("message", () => resolve()); socket.once("error", reject); });
  socket.send(JSON.stringify({ type: "text_input", text: "Where is the inventory label for press 14?" }));
  await received;
  expect(typed).toEqual(["Where is the inventory label for press 14?"]);
  expect(sessionLanguage).toBe("en");
  expect(sessionTimeZone).toBe("Asia/Kolkata");
  const invalid = new Promise<string>((resolve) => socket.once("message", data => resolve(String(data))));
  socket.send(JSON.stringify({ type: "text_input", text: "" }));
  expect(JSON.parse(await invalid)).toMatchObject({ type: "error", message: expect.stringContaining("text question") });
  expect(typed).toHaveLength(1);
  const location = { latitude: 18.52, longitude: 73.857, accuracy: 20, observedAt: Date.now() };
  const missingId = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
  socket.send(JSON.stringify({ type: "weather_location", location }));
  expect(JSON.parse(await missingId)).toMatchObject({ type: "weather_location", status: "error" });
  expect(weatherLocations).toHaveLength(0);
  for (const value of [location, null]) {
    const acknowledged = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
    socket.send(JSON.stringify({ type: "weather_location", request_id: "location-test", location: value }));
    expect(JSON.parse(await acknowledged)).toEqual({ type: "weather_location", status: value === null ? "cleared" : "enabled", request_id: "location-test" });
  }
  expect(weatherLocations).toEqual([location, null]);
  socket.close();
  const unsigned = new WebSocket(base.replace("http:", "ws:") + "/ws", { headers: { origin } });
  const denied = await new Promise<string>((resolve, reject) => {
    unsigned.once("message", data => resolve(String(data))); unsigned.once("error", reject);
  });
  expect(JSON.parse(denied)).toMatchObject({ type: "auth_required", message: expect.stringContaining("Sign in") });
  unsigned.close();
});

test("authenticated HTTP onboarding, review, approval, query and PDF access work without any cloud calls", async () => {
  const conn = freshDb(); databases.push(conn);
  const auth = new PlantAuth("public-client-id", "http://localhost:8080", [demoEngineer, demoReader], async (subject) => ({
    subject, expiresAt: Date.now() + 60000,
  }));
  let captured: Session | undefined;
  const app = createApp({ conn, cfg: defaultConfig({ ragEnabled: true }), plantAuth: auth, knowledgeProvider: new DemoKnowledgeProvider(),
    secondListener: null, bridgeFactory: (_cfg, _c, session, send) => {
      captured = session;
      return { start: async () => { send("event", { type: "ready", model: "fake" }); }, sendAudio: () => {}, close: () => {} };
    } });
  apps.push(app);
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown, cookie = "") => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", cookie, origin: auth.origin }, body: JSON.stringify(body),
  });
  expect((await post("/api/v1/knowledge/query", { machine: "press 4", query: "label?" })).status).toBe(401);
  expect((await post("/auth/login", { credential: "not-assigned" })).status).toBe(403);
  const login = await post("/auth/login", { credential: demoEngineer.subject });
  expect(login.status).toBe(200);
  const engineerCookie = login.headers.get("set-cookie")!.split(";")[0];
  const readerLogin = await post("/auth/login", { credential: demoReader.subject });
  const readerCookie = readerLogin.headers.get("set-cookie")!.split(";")[0];
  expect((await post("/api/v1/knowledge/assets", { asset: "MCH-004", model: "DEMO-A" }, readerCookie)).status).toBe(403);
  expect((await post("/api/v1/knowledge/assets", { asset: "MCH-004", model: "DEMO-A" }, engineerCookie)).status).toBe(201);
  const bytes = syntheticPdf(["Synthetic reference.", "The inventory label is on the blue document folder."]);
  const upload = await post("/api/v1/knowledge/documents", { manifest: demoManifest(), pdfBase64: bytes.toString("base64") }, engineerCookie);
  expect(upload.status).toBe(201);
  const doc = await upload.json() as { document_id: string; checksum: string };
  expect((await fetch(base + `/api/v1/knowledge/documents/${doc.document_id}`, { headers: { cookie: readerCookie } })).status).toBe(403);
  expect((await post(`/api/v1/knowledge/documents/${doc.document_id}/decision`,
    { checksum: doc.checksum, decision: "approved", reason: "Reviewed" }, engineerCookie)).status).toBe(200);
  const result = await (await post("/api/v1/knowledge/query", { machine: "press 4", query: "Where is the label?", tenant: "forged" }, readerCookie)).json() as {
    status: string; evidence: { source_ref: string }[];
  };
  expect(result.status).toBe("success");
  const source = result.evidence[0].source_ref.split("#")[0];
  expect((await fetch(base + source)).status).toBe(401);
  const pdf = await fetch(base + source, { headers: { cookie: readerCookie } });
  expect(pdf.headers.get("content-type")).toBe("application/pdf");
  expect(Buffer.from(await pdf.arrayBuffer())).toEqual(bytes);

  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?user=forged-engineer`, {
    headers: { cookie: readerCookie, origin: auth.origin },
  });
  await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
  expect(captured?.user).toBe(demoReader.user);
  expect(captured?.identity?.role).toBe("reader");
  ws.close();
});
