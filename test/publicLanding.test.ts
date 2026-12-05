import { afterEach, expect, test } from "vitest";
import { createHash } from "node:crypto";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicLanding } from "../src/publicLanding.js";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()))));
});

async function landing(demoEnabled = false) {
  const server = await createPublicLanding("https://workspace.example", { demoEnabled });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("anonymous visitors see the exact home design with native links into the protected workspace", async () => {
  const base = await landing();
  const response = await fetch(base);
  expect(response.status).toBe(200);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(response.headers.get("permissions-policy")).toContain("microphone=()");
  const html = await response.text();
  expect(html).toContain('id="home-title">Your plant, <em>connected by voice.</em>');
  for (const id of ["sign-in", "sign-in-hero", "sign-in-again"]) {
    expect(html).toMatch(new RegExp(`<a[^>]*id="${id}"[^>]*href="https://workspace.example/"`));
  }
  expect(html).toContain('href="https://workspace.example/?gcp-iap-mode=CLEAR_LOGIN_COOKIE"');
  expect(html).not.toMatch(/<script\b|preview\.js|fetch\(|\/auth\/login/);
  const head = await fetch(base, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
});

test("the public server exposes only the home and exact font assets, never protected or preview routes", async () => {
  const base = await landing();
  for (const path of ["/config", "/auth/login", "/ws", "/api/v1/plant/requests", "/preview.js", "/preview/workspace", "/index.html", "/src/server.ts"]) {
    expect((await fetch(base + path)).status).toBe(404);
  }
  expect((await fetch(base, { method: "POST", body: "{}" })).status).toBe(405);
  const font = await fetch(base + "/fonts/inter-latin.woff2");
  expect(font.status).toBe(200);
  expect(font.headers.get("content-type")).toBe("font/woff2");
});

test.each(["", "javascript:alert(1)", "http://workspace.example", "https://user:password@workspace.example",
  "https://workspace.example/path", "https://workspace.example/?preview=admin", "https://workspace.example/#app"])(
  "public landing rejects an unsafe or ambiguous workspace target: %s", async target => {
    await expect(createPublicLanding(target)).rejects.toBeInstanceOf(Error);
  });

test("the public sample intro opens demo aliases without Google login or authentication routes", async () => {
  const base = await landing(true);
  const response = await fetch(base);
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.headers.get("location")).toBeNull();
  expect(html).toContain('data-public-demo="true" data-sample-home="true"');
  expect(html).toContain("Choose your role to open the workspace.");
  expect(html).toContain("Nothing is sent to plant systems");
  expect(html).not.toMatch(/Choose a demo role|About this demo|all data and actions are samples/);
  expect(html).not.toContain("Sign in with your work account");
  expect(html).toContain('<script src="/preview.js"></script>');
  expect(html).not.toMatch(/data-workspace-auth|\/auth\/login|https:\/\/workspace\.example/);
  expect(response.headers.get("content-security-policy")).toContain("connect-src 'none'");
  expect(response.headers.get("permissions-policy")).toContain("microphone=()");
  const preview = await (await fetch(base + "/preview.js")).text();
  expect(preview).toContain("worker@plant.example");
  expect(preview).toContain("engineer@plant.example");
  expect(preview).toContain("admin@plant.example");
});

test.each(["worker", "engineer", "admin"])("public %s entry serves only the sample workspace with constrained script execution", async role => {
  const base = await landing(true);
  const response = await fetch(base + "/?preview=" + role);
  const html = await response.text(), policy = response.headers.get("content-security-policy")!;
  expect(response.status).toBe(200);
  expect(html).toContain('data-public-demo="true"');
  expect(html).not.toContain('data-sample-home="true"');
  expect(html.indexOf('src="/preview.js"')).toBeLessThan(html.indexOf('src="/interface.js"'));
  // The inert playback queue is the only audio script; it plays nothing without a voice socket.
  expect(html.replace('<script src="/audio/playback-queue.js"></script>', "")).not.toContain('src="/audio/');
  expect(html.indexOf('src="/audio/playback-queue.js"')).toBeLessThan(html.indexOf("<script>"));
  expect(await (await fetch(base + "/audio/playback-queue.js")).text()).toContain("class PlaybackQueue");
  expect((await fetch(base + "/audio/progress-speech.js")).status).toBe(404);
  expect(policy).toContain("connect-src 'none'");
  expect(policy).toContain("script-src 'self'");
  expect(policy).not.toContain("script-src 'unsafe-inline'");
  for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    expect(policy).toContain("'sha256-" + createHash("sha256").update(match[1]!).digest("base64") + "'");
  }
  const head = await fetch(base + "/?preview=" + role, { method: "HEAD" });
  expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
  expect(await head.text()).toBe("");
});

test("public demo never exposes application APIs, sockets, files or a raw developer console", async () => {
  const base = await landing(true);
  for (const path of ["/config", "/auth/login", "/auth/logout", "/ws", "/api/v1/plant/context",
    "/api/v1/knowledge/documents", "/index.html", "/src/server.ts", "/audio/rnnoise-worklet.js"]) {
    expect((await fetch(base + path)).status).toBe(404);
    expect((await fetch(base + path, { method: "POST", body: "{}" })).status).toBe(404);
  }
  for (const query of ["?preview=owner", "?preview=worker&preview=admin", "?preview="]) {
    expect((await fetch(base + "/" + query)).status).toBe(400);
  }
  expect(await (await fetch(base + "/?console")).text()).toContain('data-sample-home="true"');
  expect((await fetch(base, { method: "POST", body: "{}" })).status).toBe(405);
});
