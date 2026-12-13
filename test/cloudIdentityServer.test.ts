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
import type { CloudMaintainX } from "../src/cloudMaintainx.js";
import type { Session } from "../src/pipeline.js";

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
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  vi.unstubAllEnvs();
});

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
    { plantPrototypeSelfApprovalEnabled: true },
    { cloudAuthMode: "google" }, { cloudAuthMode: "google", googleWebClientId: "unregistered-or-foreign-url" },
  ] as Partial<Config>[]) expect(() => validateDeploymentConfig(config(override))).toThrow();
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/not-read.json");
  expect(() => validateDeploymentConfig(config())).toThrow("Credential");
});
test("prototype approval cannot be activated in local or non-membership mode", () => {
  expect(() => validateDeploymentConfig(defaultConfig({ plantPrototypeSelfApprovalEnabled: true })))
    .toThrow("Prototype self-approval requires authenticated Cloud Run plant membership");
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
  const sessions = new Map<string, { subject: string; expires_at: number }>();
  const storage: Storage & { policy?: { version: string; policy: string } } = {
    policy: policyRow(policy),
    dialect: "postgres",
    all: async <T>(sql: Statement) => (sql.postgres === "SELECT id,name FROM machines"
      ? [{ id: "PRESS-1", name: "Mapped press" }, { id: "FOREIGN", name: "Private foreign asset" }]
      : sql.postgres === "SELECT id,name FROM parts" ? [{ id: "SECRET-PART", name: "Private part" }] : []) as T[],
    get: async <T>(sql: Statement, params?: readonly import("../src/storage.js").SqlValue[]) => sql.postgres.includes("FROM cloud_sessions")
      ? (sessions.get(String(params?.[0]))?.subject === params?.[1] ? structuredClone(sessions.get(String(params?.[0]))) as T : undefined)
      : sql.postgres.includes("FROM cloud_policy")
      ? structuredClone(storage.policy) as T | undefined
      : sql.postgres === "SELECT value FROM meta WHERE key='data_version'" ? { value: "1" } as T : undefined,
    run: async (sql, params = []) => {
      if (sql.postgres.startsWith("INSERT INTO cloud_sessions")) {
        sessions.set(String(params[0]), { subject: String(params[1]), expires_at: Number(params[2]) });
        return { changes: 1 };
      }
      if (sql.postgres.startsWith("DELETE FROM cloud_sessions WHERE id")) {
        return { changes: sessions.get(String(params[0]))?.subject === params[1] && sessions.delete(String(params[0])) ? 1 : 0 };
      }
      if (sql.postgres.startsWith("DELETE FROM cloud_sessions WHERE expires_at")) {
        for (const [id, row] of sessions) if (row.expires_at <= Number(params[0])) sessions.delete(id);
      }
      return { changes: 0 };
    }, transaction: async work => work(storage), close: async () => {},
  };
  return storage;
}
async function serve(cfg = config(), bridgeFactory?: BridgeFactory, storage: Storage = fakeStorage(), maintainx?: CloudMaintainX) {
  let authNow: number | undefined;
  const identities = new CloudIdentityService(cfg, storage, { key: keys, now: () => authNow ?? Date.now() });
  const knowledge = { ask: vi.fn(async () => ({ status: "no_answer" })), close: async () => {} } as unknown as Knowledge;
  const app = createApp({ cfg, secondListener: null, bridgeFactory,
    cloudRuntime: { storage, index: await AliasIndex.fromStorage(storage), knowledge, identities, maintainx } });
  apps.push(app);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  async function rawGet(route: string, assertion?: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string; cookie?: string; cacheControl?: string }>((resolve, reject) => {
      const req = http.request(base + route, { method, headers: { host: "pilot.example",
        ...(assertion ? { "x-goog-iap-jwt-assertion": assertion } : {}),
        ...(body !== undefined ? { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" } : {}), ...extra } },
      res => { let text = ""; res.on("data", chunk => { text += chunk; }); res.on("end", () => resolve({
        status: res.statusCode!, body: text, cookie: res.headers["set-cookie"]?.[0], cacheControl: res.headers["cache-control"] })); });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  const cookies = new Map<string, string>();
  const login = async (assertion: string) => {
    const response = await rawGet("/auth/login", assertion, "POST", {});
    const cookie = response.cookie?.split(";")[0] ?? "";
    cookies.set(assertion, cookie);
    return cookie;
  };
  // Existing route tests explicitly bootstrap an app session; rawGet tests the signed-out boundary.
  const get = async (route: string, assertion?: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) => {
    if (assertion && !cookies.has(assertion)) await login(assertion);
    return rawGet(route, assertion, method, body, { ...(assertion ? { cookie: cookies.get(assertion) ?? "" } : {}), ...extra });
  };
  return { base, get, rawGet, login, knowledge, identities, expire: () => { authNow = Date.now() + 700_000; } };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function voiceChangeFixture(onBridgeClose = () => {}) {
  const storage = fakeStorage();
  let session!: Session, output!: ToClient;
  const bridgeClose = vi.fn(onBridgeClose);
  const sends = vi.spyOn(WebSocket.prototype, "send");
  try {
    const service = await serve(config(), (_cfg, _processor, current, send) => {
      session = current; output = send;
      return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close: bridgeClose };
    }, storage);
    const signed = await token(), cookie = await service.login(signed);
    const socket = new WebSocket(service.base.replace("http:", "ws:") + "/ws?audition=1", {
      headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed },
    });
    const events: string[] = [];
    socket.on("message", (data, binary) => events.push(binary ? "audio" : JSON.parse(String(data)).type));
    const closed = new Promise<number>(resolve => socket.once("close", code => { events.push("close"); resolve(code); }));
    await new Promise<void>((resolve, reject) => { socket.once("message", () => resolve()); socket.once("error", reject); });
    const serverSocket = sends.mock.contexts.find(value => value instanceof WebSocket && value !== socket);
    if (!(serverSocket instanceof WebSocket)) throw new Error("Missing server-side WebSocket");
    events.length = 0;
    return { ...service, storage, session, output, socket, serverSocket, closed, events, bridgeClose };
  } finally { sends.mockRestore(); }
}
test("cloud voice change waits for fresh asynchronous authorisation and actual acknowledgement send before close", async () => {
  let changing = false;
  const gate = deferred(), checking = deferred(), sent = deferred();
  const f = await voiceChangeFixture(() => { changing = true; });
  const authorise = f.identities.authorise.bind(f.identities);
  vi.spyOn(f.identities, "authorise").mockImplementation(async (...args) => {
    if (changing) { checking.resolve(); await gate.promise; }
    return authorise(...args);
  });
  const send = f.serverSocket.send.bind(f.serverSocket);
  let finishSend: (() => void) | undefined;
  vi.spyOn(f.serverSocket, "send").mockImplementation((data, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    send(data, typeof options === "object" ? options : {}, error => {
      finishSend = () => { finishSend = undefined; done?.(error); };
      sent.resolve();
    });
  });
  const close = vi.spyOn(f.serverSocket, "close");
  try {
    f.socket.send(JSON.stringify({ type: "prepare_voice_change" }));
    await checking.promise;
    expect(close).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
    gate.resolve();
    await sent.promise;
    expect(close).not.toHaveBeenCalled();
    expect(finishSend).toBeTypeOf("function");
    finishSend!();
    await f.closed;
    expect(f.events).toEqual(["voice_change_ready", "close"]);
    expect(f.bridgeClose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalled();
  } finally { gate.resolve(); finishSend?.(); f.socket.terminate(); }
});
test("cloud voice change still rejects an executing submission without closing its bridge or socket", async () => {
  const f = await voiceChangeFixture();
  f.session.executing = true;
  const reply = new Promise<string>(resolve => f.socket.once("message", data => resolve(String(data))));
  f.socket.send(JSON.stringify({ type: "prepare_voice_change" }));
  expect(JSON.parse(await reply)).toMatchObject({ type: "voice_change_rejected", message: expect.stringContaining("submission is in flight") });
  expect(f.bridgeClose).not.toHaveBeenCalled();
  expect(f.serverSocket.readyState).toBe(WebSocket.OPEN);
  expect(f.events).toEqual(["voice_change_rejected"]);
  f.session.executing = false;
  f.socket.close(); await f.closed;
});
test.each(["revoked", "peer_closed", "timeout"])("cloud voice change never sends a delayed acknowledgement after %s", async outcome => {
  let changing = false;
  const gate = deferred(), checking = deferred();
  const f = await voiceChangeFixture(() => { changing = true; });
  const authorise = f.identities.authorise.bind(f.identities);
  const checks: ReturnType<CloudIdentityService["authorise"]>[] = [];
  vi.spyOn(f.identities, "authorise").mockImplementation((...args) => {
    const pending = (async () => {
      if (changing) { checking.resolve(); await gate.promise; }
      return authorise(...args);
    })();
    if (changing) checks.push(pending);
    return pending;
  });
  const send = vi.spyOn(f.serverSocket, "send");
  try {
    if (outcome === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.socket.send(JSON.stringify({ type: "prepare_voice_change" }));
    await checking.promise;
    if (outcome === "revoked") {
      f.storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {} }));
      gate.resolve();
    } else if (outcome === "peer_closed") {
      f.socket.close();
    } else {
      await vi.advanceTimersByTimeAsync(5000);
    }
    const code = await f.closed;
    if (outcome !== "peer_closed") expect(code).toBe(4401);
    const count = send.mock.calls.length;
    gate.resolve();
    await Promise.allSettled(checks);
    f.output("event", { type: "answer", text: "PRIVATE after close" });
    expect(send.mock.calls).toHaveLength(count);
    expect(f.events).not.toContain("voice_change_ready");
    expect(f.events).not.toContain("answer");
    expect(f.bridgeClose).toHaveBeenCalledOnce();
  } finally { gate.resolve(); vi.useRealTimers(); f.socket.terminate(); }
});

test("IAP alone cannot access the app/data: explicit sign-in grants a revocable cookie and logout prevents replay", async () => {
  const { rawGet } = await serve(), signed = await token();
  const landing = await rawGet("/", signed);
  expect(landing.status).toBe(200);
  expect(landing.body).toContain("Signed out of Chaukas");
  expect(landing.body).not.toContain('id="plant-context"');
  for (const route of ["/config", "/api/v1/knowledge/context", "/audio/rnnoise-worklet.js"]) {
    expect((await rawGet(route, signed)).status).toBe(401);
  }
  expect((await rawGet("/auth/login", undefined, "POST", {})).status).toBe(401);
  for (const route of ["/auth/login", "/auth/logout"]) {
    expect((await rawGet(route, signed)).status).toBe(405);
    expect((await rawGet(route, signed, "POST")).status).toBe(403);
    expect((await rawGet(route, signed, "POST", {}, { origin: "https://attacker.example" })).status).toBe(403);
    expect((await rawGet(route, signed, "POST", {}, externalNavigation)).status).toBe(403);
  }
  const login = await rawGet("/auth/login", signed, "POST", {});
  expect(login.status).toBe(200);
  expect(login.cookie).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax;/);
  const cookie = login.cookie!.split(";")[0];
  expect((await rawGet("/config", signed, "GET", undefined, { cookie })).status).toBe(200);
  const logout = await rawGet("/auth/logout", signed, "POST", {}, { cookie });
  expect(logout.status).toBe(200);
  expect(logout.cookie).toContain("Max-Age=0");
  expect((await rawGet("/config", signed, "GET", undefined, { cookie })).status).toBe(401);
  expect((await rawGet("/", signed, "GET", undefined, { cookie })).body).toContain("Signed out of Chaukas");
  const again = await rawGet("/auth/login", signed, "POST", {}, { cookie });
  const fresh = again.cookie!.split(";")[0];
  expect(fresh).not.toBe(cookie);
  expect((await rawGet("/config", signed, "GET", undefined, { cookie: fresh })).status).toBe(200);
  expect((await rawGet("/config", signed, "GET", undefined, { cookie })).status).toBe(401);
});

test("redesign assets require IAP and a revocable application session", async () => {
  const { get, rawGet, login } = await serve(), signed = await token();
  const routes = ["/interface.js", "/fonts/dm-sans-latin.woff2", "/fonts/inter-latin.woff2"];
  for (const route of routes) {
    expect((await rawGet(route)).status).toBe(401);
    expect((await rawGet(route, signed)).status).toBe(401);
  }
  const cookie = await login(signed);
  for (const route of routes) {
    const response = await get(route, signed);
    expect(response.status).toBe(200);
    expect(response.cacheControl).toBe("no-store");
    expect(response.body.length).toBeGreaterThan(100);
  }
  expect((await rawGet("/auth/logout", signed, "POST", {}, { cookie })).status).toBe(200);
  for (const route of routes) expect((await rawGet(route, signed, "GET", undefined, { cookie })).status).toBe(401);
});

test("cloud MaintainX never falls back to local and binds each connection's executor to its revocable signed-in identity", async () => {
  const cfg = config({ cmmsProvider: "maintainx", maintainxReadOnly: true, maintainxOrganizationId: 55, maintainxLocationId: 77,
    maintainxSecretVersion: "projects/project/secrets/synthetic/versions/1", maintainxSecretProjectNumber: "123456" });
  await expect(serve(cfg)).rejects.toThrow("bootstrap");
  const bindings: Parameters<CloudMaintainX["executor"]>[0][] = [];
  const connector: CloudMaintainX = { executor: identity => {
    bindings.push(identity);
    return { stock: async () => { await identity(); return 4; },
      openWorkOrders: async () => [], openDuplicatePartRequest: () => null,
      execute: async () => { throw new Error("Read-only"); } };
  } };
  const factory: BridgeFactory = (_cfg, _processor, _session, send) => ({
    start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close() {},
  });
  const service = await serve(cfg, factory, fakeStorage(), connector), signed = await token();
  await expect(bindings[0]()).rejects.toThrow("authenticated connection");
  const cookie = await service.login(signed);
  const configResponse = await service.rawGet("/config", signed, "GET", undefined, { cookie });
  expect(JSON.parse(configResponse.body)).toMatchObject({ cmms: "maintainx", cmmsWritesEnabled: false,
    onboardingEnabled: false, uploadsEnabled: false, decisionsEnabled: false });
  const ws = new WebSocket(service.base.replace("http:", "ws:") + "/ws",
    { headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed } });
  const ended = new Promise<number>(resolve => ws.once("close", resolve));
  await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
  expect(await bindings[1]()).toMatchObject({ role: "reader", assets: ["PRESS-1"], parts: [] });
  expect((await service.rawGet("/auth/logout", signed, "POST", {}, { cookie })).status).toBe(200);
  expect(await ended).toBe(4401);
  await expect(bindings[1]()).rejects.toThrow();
});

test("logout while scoped HTTP work is in flight prevents its result from escaping the final fence", async () => {
  const { rawGet, knowledge } = await serve(), signed = await token();
  const cookie = (await rawGet("/auth/login", signed, "POST", {})).cookie!.split(";")[0];
  vi.mocked(knowledge.ask).mockImplementationOnce(async () => {
    expect((await rawGet("/auth/logout", signed, "POST", {}, { cookie })).status).toBe(200);
    return { status: "answer", answer: "PRIVATE after logout" } as never;
  });
  const response = await rawGet("/api/v1/knowledge/query", signed, "POST", { machine: "PRESS-1", query: "label?" }, { cookie });
  expect(response.status).toBe(401);
  expect(response.body).not.toContain("PRIVATE");
});

test.each([false, true])("shared logout closes another revision's socket and prevents session/PCM reuse (queued=%s)", async queued => {
  const storage = fakeStorage(), close = vi.fn(), sendAudio = vi.fn();
  let output!: ToClient;
  const factory = vi.fn((_cfg, _processor, _session, send: ToClient) => {
    output = send;
    return { start: async () => send("event", { type: "ready" }), sendAudio, close };
  });
  const first = await serve(config(), undefined, storage), second = await serve(config(), factory, storage);
  const signed = await token();
  const cookie = (await first.rawGet("/auth/login", signed, "POST", {})).cookie!.split(";")[0];
  const address = second.base.replace("http:", "ws:") + "/ws";
  const reject = new WebSocket(address, { headers: { host: "pilot.example", origin, "x-goog-iap-jwt-assertion": signed } });
  await new Promise<void>(resolve => {
    reject.on("unexpected-response", (_request, res) => { expect(res.statusCode).toBe(401); res.resume(); resolve(); });
    reject.on("error", () => {});
  });
  reject.terminate();
  expect(factory).not.toHaveBeenCalled();
  const ws = new WebSocket(address, { headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed } });
  const audio: Buffer[] = [];
  ws.on("message", (data, binary) => { if (binary) audio.push(Buffer.from(data as Buffer)); });
  const ended = new Promise<number>(resolve => ws.once("close", resolve));
  await new Promise<void>((resolve, fail) => { ws.once("message", () => resolve()); ws.once("error", fail); });
  expect((await first.rawGet("/auth/logout", signed, "POST", {}, { cookie })).status).toBe(200);
  if (queued) {
    ws.send(Buffer.from([0, 0]));
    output("audio", Buffer.from([1, 0]));
    output("event", { type: "answer", text: "PRIVATE after logout" });
  }
  expect(await ended).toBe(4401);
  expect(close).toHaveBeenCalledTimes(1);
  expect(sendAudio).not.toHaveBeenCalled();
  expect(audio).toEqual([]);
  expect(factory.mock.calls[0][2].requestGeneration).toBeGreaterThan(0);
  await expect(factory.mock.calls[0][2].authorise!()).rejects.toThrow();
  expect((await second.rawGet("/config", signed, "GET", undefined, { cookie })).status).toBe(401);
});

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

test.each([
  { denoisingCandidateEnabled: false, automaticProgressInterruptionEnabled: false },
  { denoisingCandidateEnabled: true, automaticProgressInterruptionEnabled: false },
  { denoisingCandidateEnabled: false, automaticProgressInterruptionEnabled: true },
])("cloud audio flags gate actual assets and paired frames, retaining ordinary PCM: %j", async flags => {
  const sendAudio = vi.fn(), interrupt = vi.fn();
  const { base, login, get } = await serve(config(flags),
    (_cfg, _processor, _session, send) => ({
      start: async () => { send("event", { type: "ready" }); }, sendAudio, close() {},
      onProgressInterrupt: (request_id, playback_id) => {
        interrupt(request_id, playback_id);
        send("event", { type: "progress_interrupted", request_id, playback_id, accepted: true });
      },
    }));
  const signed = await token();
  const cookie = await login(signed);
  const paired = flags.denoisingCandidateEnabled || flags.automaticProgressInterruptionEnabled;
  expect(JSON.parse((await get("/config", signed)).body)).toMatchObject({
    denoisingCandidateEnabled: flags.denoisingCandidateEnabled,
    automaticProgressInterruption: flags.automaticProgressInterruptionEnabled,
  });
  for (const asset of ["rnnoise-worklet.js", "rnnoise-sync.js", "rnnoise-license"]) {
    const response = await get(`/audio/${asset}`, signed);
    expect(response.status).toBe(paired ? 200 : 404);
    if (paired && asset === "rnnoise-worklet.js") expect(response.body).toContain('from "/audio/rnnoise-sync.js"');
  }
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
    headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed },
  });
  await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
  const rejected = paired ? undefined : new Promise<string>(resolve => ws.once("message", data => resolve(String(data))));
  ws.send(JSON.stringify({ type: "audio_frame", selected: "AQIDBA==", raw: "BQYHCA==" }));
  if (rejected) expect(JSON.parse(await rejected)).toMatchObject({
    type: "error", message: "Paired denoised microphone audio is not enabled for this session.",
  });
  if (paired) {
    await vi.waitFor(() => expect(sendAudio).toHaveBeenCalledExactlyOnceWith(Buffer.from([1, 2, 3, 4]), Buffer.from([5, 6, 7, 8])));
    sendAudio.mockClear();
  } else expect(sendAudio).not.toHaveBeenCalled();
  const interrupted = new Promise<string>(resolve => ws.once("message", data => resolve(String(data))));
  ws.send(JSON.stringify({ type: "progress_interrupt", request_id: "CH-audio", playback_id: "1" }));
  expect(JSON.parse(await interrupted)).toMatchObject({
    type: "progress_interrupted", accepted: flags.automaticProgressInterruptionEnabled,
  });
  expect(interrupt).toHaveBeenCalledTimes(flags.automaticProgressInterruptionEnabled ? 1 : 0);
  const pcm = Buffer.from([1, 2, 3, 4]);
  ws.send(pcm);
  await vi.waitFor(() => expect(sendAudio).toHaveBeenCalledExactlyOnceWith(pcm));
  const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
  ws.close();
  await closed;
});

test("WebSocket auth precedes bridge construction and expiry invalidates output/session", async () => {
  const diagnostic = vi.spyOn(console, "warn").mockImplementation(() => {});
  const close = vi.fn(), sendAudio = vi.fn();
  const factory = vi.fn((_cfg, _chaukas, _session, toClient) => ({
    start: async () => { toClient("event", { type: "ready" }); }, sendAudio, close,
  }));
  const { base, login } = await serve(config(), factory);
  const rejected = new WebSocket(base.replace("http:", "ws:") + "/ws", { headers: { host: "pilot.example", origin } });
  await new Promise<void>(resolve => { rejected.on("unexpected-response", (_req, res) => { expect(res.statusCode).toBe(401); res.resume(); resolve(); }); rejected.on("error", () => {}); });
  rejected.terminate();
  expect(factory).not.toHaveBeenCalled();
  const signed = await token({ exp: Math.floor(Date.now() / 1000) + 2 });
  const cookie = await login(signed);
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", { headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed } });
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
  expect(diagnostic.mock.calls).toEqual([["[chaukas] voice session closed", { cause: "principal_expired" }]]);
});

test("shared revocation closes old sockets on both instances before any queued model PCM escapes", async () => {
  const diagnostic = vi.spyOn(console, "warn").mockImplementation(() => {});
  const storage = fakeStorage(), outputs: ToClient[] = [];
  const bridgeClose = vi.fn();
  const factory: BridgeFactory = (_cfg, _processor, _session, send) => {
    outputs.push(send);
    return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close: bridgeClose };
  };
  const first = await serve(config(), factory, storage);
  const second = await serve(config({ cloudIdentityPolicy: "" }), factory, storage);
  const signed = await token();
  const cookie = await first.login(signed);
  const connect = async (base: string) => {
    const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
      headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed },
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
  expect(diagnostic.mock.calls).toEqual([
    ["[chaukas] voice session closed", { cause: "output_authorisation_failed" }],
    ["[chaukas] voice session closed", { cause: "output_authorisation_failed" }],
  ]);
  for (const send of outputs) send("audio", Buffer.from("private post-close payload"));
  await Promise.resolve();
  expect(diagnostic).toHaveBeenCalledTimes(2);
  const fresh = await second.get("/config", signed);
  expect(fresh.status).toBe(200);
  expect(JSON.parse(fresh.body).plant.assets).toEqual(["FOREIGN"]);
});

test("each queued PCM frame has its own fresh policy fence, rather than a batch-level check", async () => {
  const storage = fakeStorage();
  let output!: ToClient;
  const { base, login } = await serve(config(), (_cfg, _processor, _session, send) => {
    output = send;
    return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close() {} };
  }, storage);
  const signed = await token(), cookie = await login(signed);
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
    headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed },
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
  const diagnostic = vi.spyOn(console, "warn").mockImplementation(() => {});
  const storage = fakeStorage();
  let output!: ToClient;
  const { base, login } = await serve(config(), (_cfg, _processor, _session, send) => {
    output = send;
    return { start: async () => { send("event", { type: "ready" }); }, sendAudio() {}, close() {} };
  }, storage);
  const signed = await token(), cookie = await login(signed);
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
    headers: { host: "pilot.example", origin, cookie, "x-goog-iap-jwt-assertion": signed },
  });
  const audio: Buffer[] = [];
  ws.on("message", (data, binary) => { if (binary) audio.push(Buffer.from(data as Buffer)); });
  const closed = new Promise<number>(resolve => ws.on("close", resolve));
  await new Promise<void>((resolve, reject) => { ws.once("message", () => resolve()); ws.once("error", reject); });
  output("audio", Buffer.alloc(512_001));
  expect(await closed).toBe(4401);
  expect(audio).toEqual([]);
  expect(diagnostic.mock.calls).toEqual([["[chaukas] voice session closed", { cause: "output_queue_limit" }]]);
});
test("slow re-authorisation does not stall live input while the last check is recent", async () => {
  const f = await voiceChangeFixture();
  const authorise = f.identities.authorise.bind(f.identities);
  vi.spyOn(f.identities, "authorise").mockImplementation(async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return authorise(...args);
  });
  try {
    for (let i = 0; i < 300; i++) {
      f.socket.send(JSON.stringify({ type: "client_latency", ms: 1 }));
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(f.events).not.toContain("close");
    expect(f.serverSocket.readyState).toBe(WebSocket.OPEN);
  } finally { f.socket.terminate(); }
});
test("revocation still ends a streaming voice session", async () => {
  const f = await voiceChangeFixture();
  const send = (count: number) => { for (let i = 0; i < count; i++) f.socket.send(JSON.stringify({ type: "client_latency", ms: 1 })); };
  try {
    await new Promise(resolve => setTimeout(resolve, 1100));
    f.storage.policy = policyRow(JSON.stringify({ version: 1, bindings: {} }));
    send(5);
    expect(await f.closed).toBe(4401);
  } finally { f.socket.terminate(); }
});
