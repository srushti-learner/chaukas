import { afterEach, expect, test } from "vitest";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicLanding } from "../src/publicLanding.js";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()))));
});

async function landing() {
  const server = await createPublicLanding("https://workspace.example");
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
