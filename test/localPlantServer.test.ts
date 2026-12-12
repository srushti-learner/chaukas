import { afterEach, expect, test, vi } from "vitest";
import http from "node:http";
import { WebSocket } from "ws";
import { LocalPlant, checkLocalRequest } from "../src/localPlant.js";
import { createApp, type App, type AppOptions } from "../src/server.js";
import { defaultConfig, configFromEnv, type Config } from "../src/config.js";
import { demoEngineer, demoManifest, syntheticPdf, DemoKnowledgeProvider } from "../scripts/ragFixtures.js";
import { freshDb } from "./helpers.js";
import { connect, type Db } from "../src/db.js";
import type { Session } from "../src/pipeline.js";
import { createRagBrowserDemo } from "../scripts/rag-browser-demo.js";

const apps: App[] = [], databases: Db[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const db of databases.splice(0)) db.close();
  vi.unstubAllEnvs();
});
function database(seeded = false) {
  const conn = seeded ? freshDb() : connect(":memory:");
  databases.push(conn);
  return conn;
}
async function serve(options: AppOptions = {}) {
  const conn = options.conn ?? database();
  const app = createApp({ cfg: defaultConfig({ environment: "preproduction", ragEnabled: true }),
    secondListener: null, knowledgeProvider: new DemoKnowledgeProvider(), ...options, conn });
  apps.push(app);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", origin: base, ...headers }, body: JSON.stringify(body),
  });
  return { app, conn, base, post };
}
const fixtureConfig = () => defaultConfig({ ragEnabled: true, plantTenant: demoEngineer.tenant, plantSite: demoEngineer.site });

test("normal launch uses an unseeded persistent MVP database without account setup", async () => {
  for (const key of ["CHAUKAS_ENV", "CHAUKAS_DB", "RAG_ENABLED", "PLANT_TENANT", "PLANT_SITE"]) vi.stubEnv(key, "");
  const cfg = configFromEnv();
  expect(cfg).toMatchObject({ environment: "preproduction", dbPath: "chaukas-mvp.db", ragEnabled: true,
    plantTenant: "local-plant", plantSite: "local-site" });
  expect(() => createApp({ cfg, localDemo: true })).toThrow("restricted to development");
  expect(() => createApp({ cfg: { ...cfg, dbPath: ":memory:" } })).toThrow("persistent plant database");
  expect(() => createApp({ cfg: { ...cfg, ragEnabled: false } })).toThrow("document uploads");
  expect(() => createApp({ cfg: { ...cfg, environment: "production" } })).toThrow("local-only");
  vi.stubEnv("CHAUKAS_ENV", "typo");
  expect(configFromEnv).toThrow("CHAUKAS_ENV");
  const { base, conn } = await serve({ cfg });
  const page = await (await fetch(base)).text();
  expect(page).not.toContain('<script src="/preview.js"></script>');
  expect(page).toContain('id="start"');
  expect(await (await fetch(base + "/?console")).text()).not.toContain('<script src="/preview.js"></script>');
  expect(await (await fetch(base + "/?preview=worker")).text()).toContain('<script src="/preview.js"></script>');
  expect(page).toContain('href="#knowledge-admin"');
  expect(page).toContain('id="knowledge-admin"');
  const interfaceScript = await fetch(base + "/interface.js");
  expect(interfaceScript.status).toBe(200);
  expect(interfaceScript.headers.get("content-type")).toContain("text/javascript");
  expect(await interfaceScript.text()).toContain('getElementById("menu-toggle")');
  for (const font of ["dm-sans-latin", "inter-latin"]) {
    const response = await fetch(`${base}/fonts/${font}.woff2`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("font/woff2");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  }
  expect(page).not.toContain('id="knowledge-admin" open');
  expect(page).not.toMatch(/signin|sign-in|accounts\.google\.com/);
  const config = await fetch(base + "/config");
  expect(config.headers.get("set-cookie")).toBeNull();
  expect(await config.json()).toMatchObject({ mode: "local", documentsEnabled: true,
    plant: { tenant: "local-plant", site: "local-site", assets: [] } });
  for (const route of ["/api/v1/health", "/api/v1/knowledge/context", "/stats"]) {
    expect((await fetch(base + route)).status).toBe(200);
  }
  expect((await fetch(base + "/auth/config")).status).toBe(404);
  expect(Number(conn.prepare("SELECT COUNT(*) AS count FROM machines").get()?.count)).toBe(0);
  expect(Number(conn.prepare("SELECT COUNT(*) AS count FROM parts").get()?.count)).toBe(0);
});

test("plant database binding rejects changed or foreign plant scopes without importing them", async () => {
  const conn = database();
  expect(new LocalPlant(conn, "plant-a", "west").context().tenant).toBe("plant-a");
  expect(() => new LocalPlant(conn, "plant-b", "west")).toThrow("different plant");
  expect(() => new LocalPlant(database(), "", "west")).toThrow("nonempty");
  const existing = database(true);
  const app = createApp({ conn: existing, cfg: fixtureConfig(), secondListener: null, knowledgeProvider: new DemoKnowledgeProvider() });
  apps.push(app);
  await app.chaukas.knowledge!.registerAsset(demoEngineer, "MCH-004", "DEMO-A");
  existing.exec("DELETE FROM local_plant_scope");
  expect(() => new LocalPlant(existing, "foreign", demoEngineer.site)).toThrow("another plant");
});

test("HTTP rejects remote Host, cross-site reads and all missing or mismatched mutation origins", async () => {
  const { base, conn, post } = await serve();
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = http.get(base + "/config", { headers: { host: "attacker.example" } }, response => {
      response.resume(); response.on("end", () => resolve(response.statusCode));
    });
    req.on("error", reject);
  });
  expect(badHost).toBe(403);
  expect((await fetch(base + "/api/v1/knowledge/documents", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  expect((await fetch(base + "/api/v1/knowledge/assets", { method: "POST", body: "{}" })).status).toBe(403);
  for (const origin of ["null", "https://attacker.example", "http://localhost:9999"]) {
    const res = await post("/api/v1/knowledge/assets", { asset: "FORGED", model: "X", displayName: "X", line: "X" }, { origin });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "local_access_denied" });
  }
  expect((await post("/api/v1/approvals/1", {}, { origin: "https://attacker.example" })).status).toBe(403);
  expect(Number(conn.prepare("SELECT COUNT(*) AS count FROM machines").get()?.count)).toBe(0);
  const request = { method: "GET", headers: { host: "localhost:8080" }, socket: { remoteAddress: "192.0.2.1" } } as http.IncomingMessage;
  expect(() => checkLocalRequest(request)).toThrow("only on this computer");
});

test("local onboarding creates only explicit real asset records and refuses conflicting models", async () => {
  const { post, conn, app, base } = await serve();
  const asset = { asset: "PRESS-101", model: "PlantModel-1", displayName: "West press", line: "Assembly" };
  expect((await post("/api/v1/knowledge/assets", { asset: asset.asset, model: asset.model })).status).toBe(400);
  expect((await post("/api/v1/knowledge/assets", { ...asset, asset: "" })).status).toBe(400);
  expect((await post("/api/v1/knowledge/assets", asset)).status).toBe(201);
  expect(conn.prepare("SELECT id,name,line,type FROM machines").all()).toEqual([
    { id: "PRESS-101", name: "West press", line: "Assembly", type: null },
  ]);
  expect(app.chaukas.index.options("machine")).toEqual([["PRESS-101", "West press"]]);
  expect((await post("/api/v1/knowledge/assets", { ...asset, model: "WrongModel" })).status).toBe(409);
  expect(await (await fetch(base + "/api/v1/knowledge/context")).json()).toMatchObject({ assets: ["PRESS-101"] });
  expect(Number(conn.prepare("SELECT COUNT(*) AS count FROM parts").get()?.count)).toBe(0);
});

test("account-free PDF upload, checksum review, approval, query and revocation retain evidence boundaries", async () => {
  const { post, base } = await serve({ conn: database(true), cfg: fixtureConfig() });
  expect((await post("/api/v1/knowledge/assets", { asset: "MCH-004", model: "DEMO-A" })).status).toBe(201);
  const bytes = syntheticPdf(["Synthetic reference.", "The inventory label is on the blue document folder."]);
  const body = { manifest: demoManifest(), pdfBase64: bytes.toString("base64") };
  expect((await post("/api/v1/knowledge/documents", { ...body, manifest: { ...body.manifest, tenant: "foreign" } })).status).toBe(403);
  expect((await post("/api/v1/knowledge/documents", { ...body, manifest: { ...body.manifest, groups: ["unauthorised"] } })).status).toBe(403);
  const upload = await post("/api/v1/knowledge/documents", body);
  expect(upload.status).toBe(201);
  const doc = await upload.json() as { document_id: string; checksum: string };
  const route = `/api/v1/knowledge/documents/${doc.document_id}`;
  expect(await (await fetch(base + route)).json()).toMatchObject({ checksum: doc.checksum, status: "awaiting_approval" });
  const query = () => post("/api/v1/knowledge/query", { machine: "press 4", query: "Where is the label?", tenant: "forged", role: "engineer" });
  expect(await (await query()).json()).toMatchObject({ status: "no_evidence" });
  expect((await post(route + "/decision", { checksum: "wrong", decision: "approved", reason: "Reviewed" })).status).toBe(409);
  expect((await post(route + "/decision", { checksum: doc.checksum, decision: "approved", reason: "Reviewed" })).status).toBe(200);
  const result = await (await query()).json() as { status: string; evidence: { source_ref: string }[] };
  expect(result.status).toBe("success");
  const source = result.evidence[0].source_ref.split("#")[0];
  const pdf = await fetch(base + source);
  expect(pdf.headers.get("content-type")).toBe("application/pdf");
  expect(Buffer.from(await pdf.arrayBuffer())).toEqual(bytes);
  expect((await fetch(base + source, { headers: { origin: "https://attacker.example" } })).status).toBe(403);
  expect((await post(route + "/decision", { checksum: doc.checksum, decision: "revoked", reason: "Withdrawn" })).status).toBe(200);
  expect(await (await query()).json()).toMatchObject({ status: "no_evidence" });
  expect((await fetch(base + source)).status).toBe(404);
});

test("local Live connection needs no account, ignores forged user identity and preserves text/location contracts", async () => {
  let session: Session | undefined;
  const typed: string[] = [], locations: unknown[] = [];
  let receivedText: () => void = () => {};
  const received = new Promise<void>(resolve => { receivedText = resolve; });
  const { base } = await serve({ cfg: defaultConfig({ ragEnabled: true, useVertex: true, vertexProject: "test-project",
    ragTransferApproved: true }), bridgeFactory: (_cfg, _c, current, send) => {
    session = current;
    return { start: async () => { send("event", { type: "ready", model: "fake" }); },
      sendAudio: () => {}, sendText: text => { typed.push(text); receivedText(); }, close: () => {},
      setWeatherLocation: (value, requestId) => { locations.push(value); send("event", {
        type: "weather_location", status: value === null ? "cleared" : "enabled", request_id: requestId,
      }); } };
  } });
  expect(await (await fetch(base + "/config")).json()).toMatchObject({ voiceEnabled: true, geminiAnswers: true, weatherLocationEnabled: true });
  const socket = new WebSocket(base.replace("http:", "ws:") + "/ws?user=forged&time_zone=Asia%2FKolkata", { origin: base });
  await new Promise<void>((resolve, reject) => { socket.once("message", () => resolve()); socket.once("error", reject); });
  expect(session?.user).toBe("Local operator");
  expect(session?.timeZone).toBe("Asia/Kolkata");
  expect(session?.language).toBe("en");
  socket.send(JSON.stringify({ type: "text_input", text: "Where is the inventory label?" }));
  await received;
  expect(typed).toEqual(["Where is the inventory label?"]);
  const invalid = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
  socket.send(JSON.stringify({ type: "text_input", text: "" }));
  expect(JSON.parse(await invalid)).toMatchObject({ type: "error", message: expect.stringContaining("text question") });
  const location = { latitude: 18.52, longitude: 73.857, accuracy: 20, observedAt: Date.now() };
  const missingId = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
  socket.send(JSON.stringify({ type: "weather_location", location }));
  expect(JSON.parse(await missingId)).toMatchObject({ type: "weather_location", status: "error" });
  expect(locations).toHaveLength(0);
  for (const value of [location, null]) {
    const acknowledged = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
    socket.send(JSON.stringify({ type: "weather_location", request_id: "location-test", location: value }));
    expect(JSON.parse(await acknowledged)).toEqual({ type: "weather_location", status: value === null ? "cleared" : "enabled", request_id: "location-test" });
  }
  expect(locations).toEqual([location, null]);
  socket.close();
  const rejected = new WebSocket(base.replace("http:", "ws:") + "/ws", { origin: "https://attacker.example" });
  const denied = await new Promise<string>((resolve, reject) => { rejected.once("message", data => resolve(String(data))); rejected.once("error", reject); });
  expect(JSON.parse(denied)).toMatchObject({ type: "access_denied" });
  rejected.close();
});

test("voice reconnect is rejected during a submission, then discards even a played pending confirmation", async () => {
  let session: Session | undefined;
  const close = vi.fn();
  const { base, app } = await serve({ conn: database(true), cfg: defaultConfig({ useVertex: true, vertexProject: "test-project" }),
    bridgeFactory: (_cfg, _c, current, send) => {
      session = current;
      return { start: async () => { send("event", { type: "ready" }); }, sendAudio: () => {}, close };
    } });
  const socket = new WebSocket(base.replace("http:", "ws:") + "/ws", { origin: base });
  await new Promise<void>((resolve, reject) => { socket.once("message", () => resolve()); socket.once("error", reject); });
  if (!session) throw new Error("No session");
  await app.chaukas.propose(session, "report_breakdown", { machine: "press 14", issue: "Stopped" });
  app.chaukas.onPlaybackDone(session);
  session.executing = true;
  const rejected = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
  socket.send(JSON.stringify({ type: "prepare_voice_change" }));
  expect(JSON.parse(await rejected)).toMatchObject({ type: "voice_change_rejected" });
  expect(close).not.toHaveBeenCalled();
  expect(session.pending).not.toBeNull();
  session.executing = false;
  const allowed = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
  socket.send(JSON.stringify({ type: "prepare_voice_change" }));
  expect(JSON.parse(await allowed)).toMatchObject({ type: "voice_change_ready" });
  expect(session.pending).toBeNull();
  expect((await app.chaukas.handleReply(session, "14")).status).toBe("nothing_pending");
  expect(close).toHaveBeenCalled();
  socket.terminate();
});

test("sample connections validate prebuilt voice/style, accept only samples and refuse microphone or plant text", async () => {
  let configured: Config | undefined;
  const audio = vi.fn(), sample = vi.fn();
  const { base } = await serve({ cfg: defaultConfig({ useVertex: true, vertexProject: "test-project" }),
    bridgeFactory: (cfg, _c, _s, send) => {
      configured = cfg;
      return { start: async () => { send("event", { type: "ready" }); }, sendAudio: audio, close: () => {},
        playVoiceSample: language => { sample(language); send("event", { type: "sample_requested" }); } };
    } });
  const socket = new WebSocket(base.replace("http:", "ws:") + "/ws?voice=Charon&voice_style=steady&audition=1", { origin: base });
  await new Promise<void>((resolve, reject) => { socket.once("message", () => resolve()); socket.once("error", reject); });
  expect(configured).toMatchObject({ voice: "Charon", voiceStyle: "steady", voiceAudition: true });
  for (const input of [Buffer.alloc(100), JSON.stringify({ type: "text_input", text: "Report a breakdown" })]) {
    const rejected = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
    socket.send(input);
    expect(JSON.parse(await rejected)).toMatchObject({ type: "error" });
  }
  expect(audio).not.toHaveBeenCalled();
  const accepted = new Promise<string>(resolve => socket.once("message", data => resolve(String(data))));
  socket.send(JSON.stringify({ type: "voice_sample", language: "hi" }));
  expect(JSON.parse(await accepted)).toMatchObject({ type: "sample_requested" });
  expect(sample).toHaveBeenCalledWith("hi");
  socket.terminate();
  const invalid = new WebSocket(base.replace("http:", "ws:") + "/ws?voice=Invented", { origin: base });
  const error = await new Promise<string>((resolve, reject) => { invalid.once("message", data => resolve(String(data))); invalid.once("error", reject); });
  expect(JSON.parse(error)).toMatchObject({ type: "error", message: expect.stringContaining("supported") });
  invalid.terminate();
});

test("synthetic fixtures remain separate, local-only and offline unless explicitly enabled", async () => {
  expect(() => createRagBrowserDemo("http://public.example:8081")).toThrow("127.0.0.1");
  const app = createRagBrowserDemo("http://127.0.0.1:8081", new DemoKnowledgeProvider());
  apps.push(app);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No fixture server address");
  const base = `http://127.0.0.1:${address.port}`;
  expect(await (await fetch(base + "/config")).json()).toMatchObject({ voiceEnabled: false, documentsEnabled: true });
  expect((await fetch(base + "/api/v1/knowledge/assets", { method: "POST", headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ asset: "MCH-004", model: "DEMO-A" }) })).status).toBe(201);
});
