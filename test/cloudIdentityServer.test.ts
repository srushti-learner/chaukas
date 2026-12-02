import http from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { WebSocket } from "ws";
import { CloudIdentityService, checkCloudRequest, validateCloudIdentityPolicy } from "../src/cloudIdentity.js";
import { defaultConfig, validateDeploymentConfig, type Config } from "../src/config.js";
import { createApp, type App, type BridgeFactory } from "../src/server.js";
import { AliasIndex } from "../src/resolve.js";
import type { Statement, Storage } from "../src/storage.js";
import type { Knowledge } from "../src/knowledge.js";
import type { ToClient } from "../src/liveBridge.js";

const issuer = "https://cloud.google.com/iap";
const audience = "/projects/453264103690/locations/us-central1/services/chaukas-pilot";
const origin = "https://pilot.example";
const binding = { enabled: true, tenant: "plant-a", site: "site-a", role: "reader",
  groups: ["operators"], assets: ["PRESS-1"], capabilities: ["read", "voice"] };
function config(overrides: Partial<Config> = {}) {
  return defaultConfig({
    deploymentMode: "cloud-run", environment: "production", useVertex: true, vertexProject: "project",
    cloudSqlInstance: "project:us-central1:pilot", postgresDatabase: "chaukas", postgresUser: "runtime",
    canonicalOrigin: origin, iapService: "chaukas-pilot", ragEnabled: true,
    ragLocalModelDirectory: "/app/models", ragArtifactManifestSha256: "a".repeat(64),
    originalBucket: "private-originals", originalPrefix: "pilot/",
    cloudIdentityPolicy: JSON.stringify({ version: 1, bindings: { "accounts.google.com:123": binding } }),
    ...overrides,
  });
}
const pair = await generateKeyPair("ES256");
const key = await exportJWK(pair.publicKey);
key.kid = "known-key";
key.alg = "ES256";
const keys = createLocalJWKSet({ keys: [key] });
async function token(claims: Record<string, unknown> = {}, kid = "known-key") {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: "accounts.google.com:123", iss: issuer, aud: audience,
    iat: now, exp: now + 600, ...claims }).setProtectedHeader({ alg: "ES256", kid }).sign(pair.privateKey);
}
function request(headers: http.IncomingHttpHeaders = {}, method = "GET", url = "/") {
  return { headers: { host: "pilot.example", ...headers }, method, url } as http.IncomingMessage;
}
const apps: App[] = [];
beforeEach(() => {
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "GOOGLE_API_KEY", "MAINTAINX_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS_JSON", "GOOGLE_CREDENTIALS", "GOOGLE_CREDENTIALS_JSON",
    "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE", "GOOGLE_AUTH_ACCESS_TOKEN", "PGHOST", "PGPASSWORD", "PGSSLMODE",
    "PGSERVICE", "PGPASSFILE"]) vi.stubEnv(name, "");
});
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); vi.unstubAllEnvs(); });

test("IAP requires a known ES256 signature, exact issuer/audience and bounded numeric token times", async () => {
  const service = new CloudIdentityService(config(), fakeStorage(), { key: keys });
  const principal = await service.authenticate(request({ "x-goog-iap-jwt-assertion": await token() }));
  expect(principal.identity).toMatchObject({ subject: "accounts.google.com:123", role: "reader", assets: ["PRESS-1"] });
  expect(await service.authorise(principal, "voice")).toMatchObject({ tenant: "plant-a" });
  const maximum = await service.authenticate(request({ "x-goog-iap-jwt-assertion": await token({
    exp: Math.floor(Date.now() / 1000) + 660,
  }) }));
  expect(maximum.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
  await expect(service.authorise(principal, "admin")).rejects.toThrow("not granted");
  const now = Math.floor(Date.now() / 1000);
  for (const claims of [
    { iss: "https://attacker.example" }, { aud: audience + "-wrong" }, { aud: [audience, "other"] },
    { sub: "unknown" }, { exp: now - 1 }, { exp: String(now + 600) }, { iat: "now" },
    { iat: now + 31 }, { iat: now - 1, exp: now + 660 }, { iat: now + 1, exp: now },
  ]) {
    await expect(service.authenticate(request({ "x-goog-iap-jwt-assertion": await token(claims) }))).rejects.toThrow();
  }
  await expect(service.authenticate(request({ "x-goog-iap-jwt-assertion": await token({}, "unknown-key") }))).rejects.toThrow();
  const other = await generateKeyPair("ES256");
  const forged = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: "known-key" }).sign(other.privateKey);
  await expect(service.authenticate(request({ "x-goog-iap-jwt-assertion": forged }))).rejects.toThrow();
  await expect(service.authenticate(request({ "x-goog-authenticated-user-id": "accounts.google.com:123" }))).rejects.toThrow();
});

test("disabled and unknown bindings deny access; explicit empty scopes allow only an empty shell", async () => {
  const signed = await token();
  for (const bindings of [{}, { "accounts.google.com:123": { ...binding, enabled: false } }]) {
    const service = new CloudIdentityService(config(), fakeStorage(JSON.stringify({ version: 1, bindings })), { key: keys });
    await expect(service.authenticate(request({ "x-goog-iap-jwt-assertion": signed }))).rejects.toThrow();
  }
  const empty = new CloudIdentityService(config(), fakeStorage(JSON.stringify({
    version: 1, bindings: { "accounts.google.com:123": { ...binding, assets: [], groups: [] } },
  })), { key: keys });
  expect((await empty.authenticate(request({ "x-goog-iap-jwt-assertion": signed }))).identity)
    .toMatchObject({ assets: [], groups: [] });
  let now = Date.now();
  const service = new CloudIdentityService(config(), fakeStorage(), { key: keys, now: () => now });
  const principal = await service.authenticate(request({ "x-goog-iap-jwt-assertion": signed }));
  now = principal.expiresAt;
  await expect(service.authorise(principal)).rejects.toThrow();
  const unavailable = new CloudIdentityService(config(), fakeStorage(), { key: async () => { throw new Error("JWKS unavailable"); } });
  await expect(unavailable.authenticate(request({ "x-goog-iap-jwt-assertion": signed }))).rejects.toThrow();
});

test("cloud config fails closed and never silently falls back to local credentials/storage/models", () => {
  expect(() => validateDeploymentConfig(config())).not.toThrow();
  for (const override of [
    { environment: "development" }, { useVertex: false }, { databaseUrl: "postgres://password@localhost/db" },
    { cloudSqlInstance: "" }, { canonicalOrigin: "http://pilot.example" }, { canonicalOrigin: origin + "/" },
    { iapService: "" }, { ragEnabled: false }, { ragLocalModel: "e5-small" },
    { ragLocalModelDirectory: ".cache/embeddings" }, { ragArtifactManifestSha256: "" },
    { originalBucket: "" }, { originalPrefix: "../foreign" }, { maintainxWritesEnabled: true },
  ] as Partial<Config>[]) expect(() => validateDeploymentConfig(config(override))).toThrow();
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/not-read.json");
  expect(() => validateDeploymentConfig(config())).toThrow("Credential");
});

test("shared policy is strictly validated and missing/malformed rows never fall back to env authority", async () => {
  const raw = config().cloudIdentityPolicy;
  expect(() => validateCloudIdentityPolicy(raw)).not.toThrow();
  for (const invalid of ["null", "[]", "{}", JSON.stringify({ version: 1, bindings: [], extra: true }),
    JSON.stringify({ version: 1, bindings: { user: { ...binding, capabilities: ["write"] } } })]) {
    expect(() => validateCloudIdentityPolicy(invalid)).toThrow();
  }
  const storage = fakeStorage();
  const service = new CloudIdentityService(config(), storage, { key: keys });
  const signed = await token();
  for (const row of [undefined, policyRow("null"), policyRow("{}"), { version: "wrong", policy: raw }]) {
    storage.policy = row;
    await expect(service.authenticate(request({ "x-goog-iap-jwt-assertion": signed }))).rejects.toThrow();
  }
  vi.spyOn(storage, "get").mockRejectedValue(new Error("PG unavailable"));
  await expect(service.authenticate(request({ "x-goog-iap-jwt-assertion": signed }))).rejects.toThrow();
});

test("two instances share the same revocation fence and old principals cannot silently gain a changed scope", async () => {
  const storage = fakeStorage();
  const first = new CloudIdentityService(config(), storage, { key: keys });
  const second = new CloudIdentityService(config({ cloudIdentityPolicy: "" }), storage, { key: keys });
  const signed = await token(), req = request({ "x-goog-iap-jwt-assertion": signed });
  const a = await first.authenticate(req), b = await second.authenticate(req);
  expect(a.policyVersion).toBe(storage.policy!.version);
  storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {
    "accounts.google.com:123": { ...binding, assets: ["FOREIGN"] },
  } }));
  await expect(first.authorise(a)).rejects.toThrow();
  await expect(second.authorise(b)).rejects.toThrow();
  expect((await second.authenticate(req)).identity.assets).toEqual(["FOREIGN"]);
  const run = vi.spyOn(storage, "run");
  await first.authenticate(req);
  expect(run).not.toHaveBeenCalled();
});

test("canonical authority, exact origin, JSON and fetch metadata are enforced without proxy trust", () => {
  const cfg = config();
  expect(() => checkCloudRequest(request(), cfg)).not.toThrow();
  expect(() => checkCloudRequest(request({ origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, "POST"), cfg)).not.toThrow();
  for (const headers of [
    { host: "attacker.example", "x-forwarded-host": "pilot.example" },
    { origin: "https://attacker.example" }, { "sec-fetch-site": "cross-site" },
  ]) expect(() => checkCloudRequest(request(headers), cfg)).toThrow();
  for (const headers of [{}, { origin }, { origin, "sec-fetch-site": "same-origin" },
    { origin, "sec-fetch-site": "same-origin", "content-type": "text/plain" }]) {
    expect(() => checkCloudRequest(request(headers, "POST"), cfg)).toThrow();
  }
  expect(() => checkCloudRequest(request(), cfg, true)).toThrow();
});

const externalNavigation = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
test("OAuth return permits only exact-root top-level navigation while retaining canonical host and allowed Origin", () => {
  for (const headers of [externalNavigation, { ...externalNavigation, origin }]) {
    expect(() => checkCloudRequest(request(headers), config())).not.toThrow();
  }
  for (const headers of [
    { ...externalNavigation, host: "attacker.example", "x-forwarded-host": "pilot.example" },
    { ...externalNavigation, origin: "https://accounts.google.com" },
    { ...externalNavigation, "sec-fetch-mode": "cors" },
    { ...externalNavigation, "sec-fetch-mode": undefined },
    { ...externalNavigation, "sec-fetch-dest": "iframe" },
    { ...externalNavigation, "sec-fetch-dest": undefined },
    { ...externalNavigation, "sec-fetch-site": "same-site" },
  ]) expect(() => checkCloudRequest(request(headers), config())).toThrow();
  for (const method of ["HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) {
    expect(() => checkCloudRequest(request(externalNavigation, method), config())).toThrow();
  }
  expect(() => checkCloudRequest(request(externalNavigation), config(), true)).toThrow();
});
test.each(["/config", "/api/v1/knowledge/query", "/audio/rnnoise-worklet.js", "/ws", "/index.html", "/?next=1", "/%2e/"])(
  "spoofed external navigation metadata cannot admit another target: %s", path => {
    expect(() => checkCloudRequest(request(externalNavigation, "GET", path), config())).toThrow();
  });

function policyRow(policy: string) {
  return { version: createHash("sha256").update(policy).digest("hex"), policy };
}
function fakeStorage(policy = config().cloudIdentityPolicy): Storage & { policy?: { version: string; policy: string } } {
  const storage: Storage & { policy?: { version: string; policy: string } } = {
    policy: policyRow(policy),
    dialect: "postgres",
    all: async <T>(sql: Statement) => (sql.postgres === "SELECT id,name FROM machines"
      ? [{ id: "PRESS-1", name: "Mapped press" }, { id: "FOREIGN", name: "Private foreign asset" }]
      : sql.postgres === "SELECT id,name FROM parts" ? [{ id: "SECRET-PART", name: "Private part" }] : []) as T[],
    get: async <T>(sql: Statement) => sql.postgres.includes("FROM cloud_policy")
      ? structuredClone(storage.policy) as T | undefined
      : sql.postgres === "SELECT value FROM meta WHERE key='data_version'" ? { value: "1" } as T : undefined,
    run: async () => ({ changes: 0 }), transaction: async work => work(storage), close: async () => {},
  };
  return storage;
}
async function serve(cfg = config(), bridgeFactory?: BridgeFactory, storage: Storage = fakeStorage()) {
  let authNow: number | undefined;
  const identities = new CloudIdentityService(cfg, storage, { key: keys, now: () => authNow ?? Date.now() });
  const knowledge = { ask: vi.fn(async () => ({ status: "no_answer" })), close: async () => {} } as unknown as Knowledge;
  const app = createApp({ cfg, secondListener: null, bridgeFactory,
    cloudRuntime: { storage, index: await AliasIndex.fromStorage(storage), knowledge, identities } });
  apps.push(app);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  async function get(route: string, assertion?: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(base + route, { method, headers: { host: "pilot.example",
        ...(assertion ? { "x-goog-iap-jwt-assertion": assertion } : {}),
        ...(body !== undefined ? { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" } : {}), ...extra } },
      res => { let text = ""; res.on("data", chunk => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode!, body: text })); });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  return { base, get, knowledge, expire: () => { authNow = Date.now() + 700_000; } };
}

test("external root navigation still requires a valid signed IAP identity and current enabled policy", async () => {
  const storage = fakeStorage(), { get } = await serve(config(), undefined, storage);
  expect((await get("/", undefined, "GET", undefined, externalNavigation)).status).toBe(401);
  expect((await get("/", "unsigned-assertion", "GET", undefined, externalNavigation)).status).toBe(401);
  const now = Math.floor(Date.now() / 1000);
  expect((await get("/", await token({ iat: now - 120, exp: now - 60 }), "GET", undefined, externalNavigation)).status).toBe(401);
  const signed = await token();
  expect((await get("/", signed, "GET", undefined, externalNavigation)).status).toBe(200);
  for (const route of ["/config", "/audio/rnnoise-worklet.js", "/api/v1/knowledge/context", "/ws"]) {
    expect((await get(route, signed, "GET", undefined, externalNavigation)).status).toBe(403);
  }
  expect((await get("/", signed, "GET", undefined, { ...externalNavigation, "sec-fetch-dest": "iframe" })).status).toBe(403);
  expect((await get("/api/v1/knowledge/query", signed, "POST", { machine: "PRESS-1", query: "label?" }, externalNavigation)).status).toBe(403);
  storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {} }));
  expect((await get("/", signed, "GET", undefined, externalNavigation)).status).toBe(401);
});

test("private PDF output preserves the existing upload size range behind the final policy fence", async () => {
  const instance = await serve();
  instance.knowledge.pdf = vi.fn(async () => Buffer.alloc(2_000_001));
  const response = await instance.get("/api/v1/knowledge/pdfs/synthetic", await token());
  expect(response.status).toBe(200);
  expect(response.body.length).toBe(2_000_001);
});

test("every HTTP route and asset authenticates and cloud pilot cannot onboard, upload, approve or infer engineer", async () => {
  const { get, knowledge, expire } = await serve();
  for (const route of ["/", "/config", "/stats", "/audit/turn", "/api/v1/health", "/api/v1/knowledge/context", "/audio/rnnoise-worklet.js"]) {
    expect((await get(route)).status).toBe(401);
  }
  const signed = await token();
  const result = await get("/config", signed);
  expect(result.status).toBe(200);
  expect(JSON.parse(result.body)).toMatchObject({ mode: "cloud-run", role: "reader",
    plant: { assets: ["PRESS-1"] }, cmmsWritesEnabled: false, onboardingEnabled: false });
  expect((await get("/stats", signed)).status).toBe(403);
  expect((await get("/api/v1/health", signed)).status).toBe(403);
  for (const route of ["/assets", "/documents", "/documents/x/decision"]) {
    expect((await get("/api/v1/knowledge" + route, signed, "POST", { asset: "FORGED", role: "engineer" })).status).toBe(403);
  }
  expect((await get("/api/v1/knowledge/query", signed, "POST", { machine: "PRESS-1", query: "label?" })).status).toBe(200);
  expect(knowledge.ask).toHaveBeenCalledWith(expect.objectContaining({ assets: ["PRESS-1"], role: "reader" }),
    "PRESS-1", "label?", undefined, expect.any(Function));
  const authorise = vi.mocked(knowledge.ask).mock.calls[0][4]!;
  expect(await authorise()).toMatchObject({ assets: ["PRESS-1"], role: "reader" });
  expire();
  await expect(authorise()).rejects.toThrow("authorised");
});

test("knowledge reauthorises after async work and never returns scoped output after expiry", async () => {
  const { get, knowledge, expire } = await serve();
  vi.mocked(knowledge.ask).mockImplementationOnce(async () => {
    expire();
    return { status: "answer", answer: "private answer must not escape" } as never;
  });
  const result = await get("/api/v1/knowledge/query", await token(), "POST", { machine: "PRESS-1", query: "label?" });
  expect(result.status).toBe(401);
  expect(result.body).not.toContain("private answer");
});

test("HTTP output rejects a policy change while scoped knowledge work is in flight", async () => {
  const storage = fakeStorage();
  const { get, knowledge } = await serve(config(), undefined, storage);
  vi.mocked(knowledge.ask).mockImplementationOnce(async () => {
    storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {} }));
    return { status: "answer", answer: "revoked private answer" } as never;
  });
  const result = await get("/api/v1/knowledge/query", await token(), "POST", { machine: "PRESS-1", query: "label?" });
  expect(result.status).toBe(401);
  expect(result.body).not.toContain("revoked private answer");
});

test("the final HTTP fence rejects revocation after config context has already been assembled", async () => {
  const storage = fakeStorage();
  const { get: requestConfig } = await serve(config(), undefined, storage);
  const get = storage.get.bind(storage);
  let reads = 0;
  vi.spyOn(storage, "get").mockImplementation(async (sql, params) => {
    if (sql.postgres.includes("FROM cloud_policy") && ++reads === 4) {
      storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {} }));
    }
    return get(sql, params);
  });
  const response = await requestConfig("/config", await token());
  expect(response.status).toBe(401);
  expect(response.body).not.toContain("PRESS-1");
  expect(response.body).not.toContain("plant-a");
});

test("WebSocket auth precedes bridge construction and expiry invalidates output/session", async () => {
  const close = vi.fn(), sendAudio = vi.fn();
  const factory = vi.fn((_cfg, _chaukas, _session, toClient) => ({
    start: async () => { toClient("event", { type: "ready" }); }, sendAudio, close,
  }));
  const { base } = await serve(config(), factory);
  const rejected = new WebSocket(base.replace("http:", "ws:") + "/ws", { headers: { host: "pilot.example", origin } });
  await new Promise<void>(resolve => { rejected.on("unexpected-response", (_req, res) => { expect(res.statusCode).toBe(401); res.resume(); resolve(); }); rejected.on("error", () => {}); });
  rejected.terminate();
  expect(factory).not.toHaveBeenCalled();
  const signed = await token({ exp: Math.floor(Date.now() / 1000) + 2 });
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", { headers: { host: "pilot.example", origin, "x-goog-iap-jwt-assertion": signed } });
  const closed = new Promise<number>(resolve => ws.on("close", resolve));
  await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
  expect(factory).toHaveBeenCalledTimes(1);
  const [, processor, session] = factory.mock.calls[0];
  expect(processor.index.options("machine")).toEqual([["PRESS-1", "Mapped press"]]);
  expect(processor.index.options("part")).toEqual([]);
  expect(session.user).toBe("accounts.google.com:123");
  ws.send(Buffer.from([0, 0]));
  await vi.waitFor(() => expect(sendAudio).toHaveBeenCalledTimes(1));
  expect(await closed).toBe(4401);
  expect(close).toHaveBeenCalled();
  expect(session.requestGeneration).toBeGreaterThan(0);
  await expect(session.authorise!()).rejects.toThrow();
});

test("shared revocation closes old sockets on both instances before any queued model PCM escapes", async () => {
  const storage = fakeStorage(), outputs: ToClient[] = [];
  const bridgeClose = vi.fn();
  const factory: BridgeFactory = (_cfg, _processor, _session, send) => {
    outputs.push(send);
    return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close: bridgeClose };
  };
  const first = await serve(config(), factory, storage);
  const second = await serve(config({ cloudIdentityPolicy: "" }), factory, storage);
  const signed = await token();
  const connect = async (base: string) => {
    const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
      headers: { host: "pilot.example", origin, "x-goog-iap-jwt-assertion": signed },
    });
    const audio: Buffer[] = [];
    ws.on("message", (data, binary) => { if (binary) audio.push(Buffer.from(data as Buffer)); });
    const closed = new Promise<number>(resolve => ws.on("close", resolve));
    await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
    return { ws, audio, closed };
  };
  const a = await connect(first.base), b = await connect(second.base);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const get = storage.get.bind(storage);
  vi.spyOn(storage, "get").mockImplementation(async (sql, params) => {
    if (sql.postgres.includes("FROM cloud_policy")) await wait;
    return get(sql, params);
  });
  for (const send of outputs) {
    send("audio", Buffer.from([1, 0]));
    send("audio", Buffer.from([2, 0]));
    send("event", { type: "answer", text: "revoked model response" });
  }
  storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {
    "accounts.google.com:123": { ...binding, assets: ["FOREIGN"] },
  } }));
  release();
  expect(await a.closed).toBe(4401);
  expect(await b.closed).toBe(4401);
  expect(a.audio).toEqual([]);
  expect(b.audio).toEqual([]);
  expect(bridgeClose).toHaveBeenCalledTimes(2);
  const fresh = await second.get("/config", signed);
  expect(fresh.status).toBe(200);
  expect(JSON.parse(fresh.body).plant.assets).toEqual(["FOREIGN"]);
});

test("each queued PCM frame has its own fresh policy fence, rather than a batch-level check", async () => {
  const storage = fakeStorage();
  let output!: ToClient;
  const { base } = await serve(config(), (_cfg, _processor, _session, send) => {
    output = send;
    return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close() {} };
  }, storage);
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
    headers: { host: "pilot.example", origin, "x-goog-iap-jwt-assertion": await token() },
  });
  const audio: Buffer[] = [];
  ws.on("message", (data, binary) => { if (binary) audio.push(Buffer.from(data as Buffer)); });
  const closed = new Promise<number>(resolve => ws.on("close", resolve));
  await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
  let reads = 0;
  const get = storage.get.bind(storage);
  vi.spyOn(storage, "get").mockImplementation(async (sql, params) => {
    if (sql.postgres.includes("FROM cloud_policy") && ++reads === 2) {
      storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {} }));
    }
    return get(sql, params);
  });
  output("audio", Buffer.from([1, 0]));
  output("audio", Buffer.from([2, 0]));
  expect(await closed).toBe(4401);
  expect(audio).toEqual([Buffer.from([1, 0])]);
  expect(reads).toBe(2);
});

test("a producer cannot bypass authorization or grow an unbounded pending PCM output queue", async () => {
  const storage = fakeStorage();
  let output!: ToClient;
  const { base } = await serve(config(), (_cfg, _processor, _session, send) => {
    output = send;
    return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close() {} };
  }, storage);
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
    headers: { host: "pilot.example", origin, "x-goog-iap-jwt-assertion": await token() },
  });
  const audio: Buffer[] = [];
  ws.on("message", (data, binary) => { if (binary) audio.push(Buffer.from(data as Buffer)); });
  const closed = new Promise<number>(resolve => ws.on("close", resolve));
  await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
  output("audio", Buffer.alloc(512_001));
  expect(await closed).toBe(4401);
  expect(audio).toEqual([]);
});
