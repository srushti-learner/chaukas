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

test("legacy IAP sessions cannot be replayed as Google web sessions by renaming the cookie", async () => {
  const raw = connect(), storage = asStorage(raw);
  raw.exec(migrations.find(migration => migration.version === 2)!.sql);
  const iap = new CloudSessions(storage), web = new CloudSessions(storage, Date.now, "__Host-chaukas-web-session");
  const req = (cookie: string) => ({ headers: { cookie: cookie.split(";")[0] } }) as http.IncomingMessage;
  try {
    const legacy = await iap.create(req(""), "accounts.google.com:123");
    await expect(web.lookup(req(legacy))).rejects.toThrow();
    await expect(web.lookup(req(legacy.replace("__Host-chaukas-session", "__Host-chaukas-web-session")))).rejects.toThrow();
    expect(await iap.lookup(req(legacy))).toMatchObject({ subject: "accounts.google.com:123" });
    const current = await web.create(req(""), "accounts.google.com:123", Date.now() + 60_000);
    expect(await web.lookup(req(current))).toMatchObject({ subject: "accounts.google.com:123" });
    await expect(iap.lookup(req(current.replace("__Host-chaukas-web-session", "__Host-chaukas-session")))).rejects.toThrow();
  } finally { await storage.close(); }
});

test("alias sessions have no prototype-only capacity ceiling and cannot enter protected auth namespaces", async () => {
  const raw = connect(), storage = asStorage(raw);
  raw.exec(migrations.find(migration => migration.version === 2)!.sql);
  const first = new CloudSessions(storage, Date.now, "__Host-chaukas-prototype-session");
  const second = new CloudSessions(storage, Date.now, "__Host-chaukas-prototype-session");
  const req = (cookie = "") => ({ headers: { cookie: cookie.split(";")[0] } }) as http.IncomingMessage;
  try {
    const cookie = await first.create(req(), "prototype:worker");
    for (let n = 1; n < 101; n++) await first.create(req(), `prototype:${n}`);
    expect(await second.create(req(), "prototype:next")).toContain("__Host-chaukas-prototype-session=");
    const replacement = await second.create(req(cookie), "prototype:worker");
    await expect(first.lookup(req(cookie))).rejects.toThrow();
    expect(await first.lookup(req(replacement))).toMatchObject({ subject: "prototype:worker" });
    for (const name of ["__Host-chaukas-session", "__Host-chaukas-web-session"] as const) {
      const protectedSessions = new CloudSessions(storage, Date.now, name);
      await expect(protectedSessions.lookup(req(replacement.replace("__Host-chaukas-prototype-session", name)))).rejects.toThrow();
    }
    await first.revoke(req(replacement), "prototype:worker");
    expect(await second.create(req(), "prototype:next")).toContain("__Host-chaukas-prototype-session=");
  } finally { await storage.close(); }
});

test("sign-in retries a Postgres serialization failure from a concurrent session sweep", async () => {
  const raw = connect(), storage = asStorage(raw);
  raw.exec(migrations.find(migration => migration.version === 2)!.sql);
  let conflicts = 1;
  const racing = Object.assign(Object.create(storage) as typeof storage, { transaction: async <T>(work: (tx: typeof storage) => Promise<T>) => {
    if (conflicts-- > 0) throw Object.assign(new Error("could not serialize access due to concurrent delete"), { code: "40001" });
    return storage.transaction(work);
  } });
  try {
    const sessions = new CloudSessions(racing, () => 1000);
    const cookie = await sessions.create({ headers: {} } as http.IncomingMessage, "synthetic-subject");
    expect(await sessions.require(sessions.hash({ headers: { cookie: cookie.split(";")[0] } } as http.IncomingMessage), "synthetic-subject")).toBeGreaterThan(1000);
  } finally { await storage.close(); }
});
