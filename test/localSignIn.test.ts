import { afterEach, expect, test } from "vitest";
import { WebSocket } from "ws";
import { createApp, type App, type AppOptions } from "../src/server.js";
import { defaultConfig, type Config } from "../src/config.js";
import { connect, type Db } from "../src/db.js";
import { createLocalDemoAccounts } from "../src/localAccounts.js";
import { CloudSessions, LOCAL_COOKIE } from "../src/cloudSessions.js";
import type { Session } from "../src/pipeline.js";

const apps: App[] = [], databases: Db[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const db of databases.splice(0)) db.close();
});
const liveConfig = (overrides: Partial<Config> = {}) => defaultConfig({ environment: "development", useVertex: true,
  vertexProject: "test-project", ragTransferApproved: true, dbPath: ":memory:", plantTenant: "demo-plant", plantSite: "demo-site", ...overrides });
async function serve(options: Partial<AppOptions> = {}, withAccounts = true) {
  const cfg = options.cfg ?? liveConfig();
  const conn = connect(":memory:");
  databases.push(conn);
  const localAccounts = withAccounts ? await createLocalDemoAccounts(cfg, conn) : undefined;
  let session: Session | undefined;
  const app = createApp({ cfg, conn, localDemo: true, localDemoLive: true, secondListener: null, localAccounts,
    bridgeFactory: (_cfg, _c, current, send) => {
      session = current;
      return { start: async () => { send("event", { type: "ready", model: "fake" }); }, sendAudio: () => {}, close: () => {} };
    }, ...options });
  apps.push(app);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  const base = `http://127.0.0.1:${address.port}`;
  const signIn = async (alias: string) => {
    const response = await fetch(base + "/auth/prototype", { method: "POST",
      headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ alias }) });
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") ?? "";
    return { cookie, header: cookie.split(";")[0] };
  };
  return { app, base, signIn, session: () => session };
}

test("local live demo signs in sample aliases like production and never serves the scripted playback", async () => {
  const { base, signIn, session } = await serve();
  for (const path of ["/", "/?console"]) {
    const response = await fetch(base + path, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/preview/workspace");
  }
  expect((await fetch(base + "/config")).status).toBe(401);
  const home = await (await fetch(base + "/preview/workspace")).text();
  expect(home).toContain('data-prototype-platform="true" data-prototype-voice="true"');

  const worker = await signIn("worker@plant.example");
  expect(worker.cookie).toMatch(new RegExp(`^${LOCAL_COOKIE}=`));
  expect(worker.cookie).toContain("HttpOnly");
  expect(worker.cookie).not.toContain("Secure");
  const config = await (await fetch(base + "/config", { headers: { cookie: worker.header } })).json();
  expect(config).toMatchObject({ mode: "local", accountWorkspace: true, plantRole: "worker", role: "reader",
    capabilities: ["read", "voice"], voiceEnabled: true, plantDemoEnabled: true, cmmsWritesEnabled: false });
  const workspace = await (await fetch(base + "/", { headers: { cookie: worker.header } })).text();
  expect(workspace).not.toContain("/preview.js");
  const context = await (await fetch(base + "/api/v1/plant/context", { headers: { cookie: worker.header } })).json() as { role: string };
  expect(context.role).toBe("worker");

  const anonymous = new WebSocket(base.replace("http:", "ws:") + "/ws", { origin: base });
  await expect(new Promise((resolve, reject) => { anonymous.once("open", resolve); anonymous.once("error", reject); }))
    .rejects.toThrow("401");
  const socket = new WebSocket(base.replace("http:", "ws:") + "/ws", { origin: base, headers: { cookie: worker.header } });
  await new Promise<void>((resolve, reject) => { socket.once("message", () => resolve()); socket.once("error", reject); });
  expect(session()?.identity).toMatchObject({ subject: expect.any(String), role: "reader" });
  expect(session()?.authorise).toBeTypeOf("function");
  socket.close();

  const engineer = await signIn("engineer@plant.example");
  expect(await (await fetch(base + "/config", { headers: { cookie: engineer.header } })).json())
    .toMatchObject({ plantRole: "engineer", role: "engineer", capabilities: ["read", "voice"] });

  const logout = await fetch(base + "/auth/logout", { method: "POST", headers: { origin: base, cookie: worker.header } });
  expect(logout.status).toBe(200);
  expect(logout.headers.get("set-cookie")).toContain(`${LOCAL_COOKIE}=;`);
  expect((await fetch(base + "/config", { headers: { cookie: worker.header } })).status).toBe(401);
  expect((await fetch(base + "/auth/prototype", { method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ alias: "intruder@example.com" }) })).status).toBeGreaterThanOrEqual(400);
});

test("sample sign-in stays off the offline local demo and can never reach cloud mode", async () => {
  const { base } = await serve({}, false);
  expect(await (await fetch(base + "/")).text()).not.toContain('<script src="/preview.js"></script>');
  const page = await (await fetch(base + "/?preview")).text();
  expect(page).toContain('<script src="/preview.js"></script>');
  expect(await (await fetch(base + "/preview/workspace")).text()).not.toContain("data-prototype-platform");
  expect(await (await fetch(base + "/config")).json()).not.toHaveProperty("accountWorkspace");

  const cfg = liveConfig(), conn = connect(":memory:");
  databases.push(conn);
  const localAccounts = await createLocalDemoAccounts(cfg, conn);
  expect(() => createApp({ cfg, conn, localDemo: true, secondListener: null, localAccounts })).toThrow("loopback live demo");
  expect(() => createApp({ cfg, conn, secondListener: null, localAccounts })).toThrow("loopback live demo");
  await expect(createLocalDemoAccounts({ ...cfg, deploymentMode: "cloud-run" }, conn)).rejects.toThrow("synthetic development demo");
  await expect(createLocalDemoAccounts({ ...cfg, environment: "preproduction" }, conn)).rejects.toThrow("synthetic development demo");
  await expect(createLocalDemoAccounts({ ...cfg, cmmsProvider: "maintainx" }, conn)).rejects.toThrow("synthetic development demo");

  const cloudCookie = new CloudSessions({} as never);
  expect(cloudCookie.clearCookie()).toMatch(/^__Host-chaukas-session=; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0$/);
});
