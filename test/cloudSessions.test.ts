import http from "node:http";
import { expect, test } from "vitest";
import { connect } from "../src/db.js";
import { asStorage } from "../src/storage.js";
import { migrations } from "../src/storage/migrations.js";
import { CloudSessions } from "../src/cloudSessions.js";

test("opaque sessions persist only hashes, bind subjects, rotate and share revocation across instances", async () => {
  const raw = connect(), storage = asStorage(raw);
  raw.exec(migrations.find(migration => migration.version === 2)!.sql);
  let now = 1000;
  const first = new CloudSessions(storage, () => now), second = new CloudSessions(storage, () => now);
  const empty = { headers: {} } as http.IncomingMessage;
  const req = (cookie: string) => ({ headers: { cookie: cookie.split(";")[0] } }) as http.IncomingMessage;
  try {
    const cookie = await first.create(empty, "synthetic-subject"), request = req(cookie), hash = first.hash(request);
    expect(cookie).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax;/);
    expect(JSON.stringify(await storage.all({ sqlite: "SELECT * FROM cloud_sessions", postgres: "" }))).not.toContain(cookie.split("=")[1].split(";")[0]);
    expect(await second.require(hash, "synthetic-subject")).toBeGreaterThan(now);
    await expect(second.require(hash, "another-subject")).rejects.toMatchObject({ code: "app_session_required" });
    expect(await second.revoke(request, "another-subject")).toBeUndefined();
    expect(await first.require(hash, "synthetic-subject")).toBeGreaterThan(now);
    const replacement = await second.create(request, "synthetic-subject");
    await expect(first.require(hash, "synthetic-subject")).rejects.toThrow();
    const next = req(replacement), nextHash = first.hash(next);
    await first.revoke(next, "synthetic-subject");
    await expect(second.require(nextHash, "synthetic-subject")).rejects.toThrow();
    const expires = req(await first.create(empty, "synthetic-subject"));
    now += 8 * 60 * 60 * 1000;
    await expect(second.require(second.hash(expires), "synthetic-subject")).rejects.toThrow();
    expect(() => first.hash({ headers: { cookie: replacement.split(";")[0] + "; " + replacement.split(";")[0] } } as http.IncomingMessage)).toThrow();
  } finally { await storage.close(); }
});

test("Google challenges are single-use across instances and real sessions cannot outlive the verified credential", async () => {
  const raw = connect(), storage = asStorage(raw);
  raw.exec(migrations.find(migration => migration.version === 2)!.sql);
  let now = 1000;
  const first = new CloudSessions(storage, () => now), second = new CloudSessions(storage, () => now);
  try {
    const challenge = await first.createLoginChallenge();
    expect(JSON.stringify(await storage.all({ sqlite: "SELECT * FROM cloud_sessions", postgres: "" }))).not.toContain(challenge);
    await second.consumeLoginChallenge(challenge);
    await expect(first.consumeLoginChallenge(challenge)).rejects.toThrow();
    const expired = await first.createLoginChallenge();
    now += 300_000;
    await expect(second.consumeLoginChallenge(expired)).rejects.toThrow();
    const cookie = await first.create({ headers: {} } as http.IncomingMessage, "accounts.google.com:123", now + 60_000);
    const req = { headers: { cookie: cookie.split(";")[0] } } as http.IncomingMessage;
    expect(await second.lookup(req)).toEqual({ subject: "accounts.google.com:123", expiresAt: now + 60_000 });
    expect(cookie).toContain("Max-Age=60");
    now += 60_000;
    await expect(second.lookup(req)).rejects.toThrow();
  } finally { await storage.close(); }
});
