/**
 * Handoffs 2 and 3 to stream B (see PLAN.md):
 *   - /api/v1 is mounted and owns its own HTTP methods, so the Admin API can use POST
 *   - an approved alias goes live without a server restart
 *
 * The second one is the trap: before the index reloaded, an engineer could approve an alias, the database
 * row would be correct, the screen would report success, and the running server would keep ignoring it.
 */
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { defaultConfig } from "../src/config.js";
import { bumpDataVersion, connect } from "../src/db.js";
import { type App, createApp } from "../src/server.js";
import { AliasIndex } from "../src/resolve.js";
import { seed } from "../src/seed.js";
import { setup } from "./helpers.js";

let app: App | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function serve(): Promise<string> {
  app = createApp({ cfg: defaultConfig(), secondListener: null, conn: connect(":memory:") });
  await new Promise<void>((r) => app!.server.listen(0, "127.0.0.1", r));
  return `127.0.0.1:${(app!.server.address() as AddressInfo).port}`;
}

test("the Admin API is mounted at /api/v1 and reports what is waiting", async () => {
  const host = await serve();
  const res = await fetch(`http://${host}/api/v1/health`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, pending_approvals: 0, pending_aliases: 0 });
});

test("an unknown admin route answers 404 as JSON, not the server's text 404", async () => {
  const host = await serve();
  const res = await fetch(`http://${host}/api/v1/no-such-thing`);
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ error: "not_found" });
});

test("the Admin API may use POST even though the rest of the server is GET only", async () => {
  const host = await serve();
  // The server answers 405 to a POST anywhere else; under /api/v1 the admin router decides.
  expect((await fetch(`http://${host}/stats`, { method: "POST", headers: { origin: `http://${host}` } })).status).toBe(405);
  expect((await fetch(`http://${host}/api/v1/approvals/1`, { method: "POST", headers: { origin: `http://${host}` },
    body: JSON.stringify({ decision: "approved", reason: "checked" }) })).status).toBe(404); // routed: no approval 1 yet
});

test("an approved alias goes live without a restart", async () => {
  const conn = connect(":memory:");
  seed(conn);
  const index = AliasIndex.fromDb(conn);
  expect(index.resolve("machine", "bada press").status).toBe("unknown");

  // The engineer's app adds the alias a worker's correction produced, then approves it.
  conn.prepare("INSERT INTO aliases(kind,record_id,alias,lang,source,status) VALUES(?,?,?,?,?,?)")
    .run("machine", "MCH-014", "bada press", "hi", "learned", "pending");
  expect(index.refreshIfStale(conn)).toBe(false); // still pending: nothing changed for the resolver
  conn.prepare("UPDATE aliases SET status='approved' WHERE alias='bada press'").run();
  expect(index.refreshIfStale(conn)).toBe(false); // the row changed but the data version did not

  bumpDataVersion(conn); // this is the step the Admin API must not forget
  expect(index.refreshIfStale(conn)).toBe(true);
  expect(index.refreshIfStale(conn)).toBe(false); // only once per change
  const r = index.resolve("machine", "bada press");
  expect(r.status).toBe("resolved");
  expect(r.candidates[0].id).toBe("MCH-014");
});

test("a running session picks up a newly approved alias on its next request", async () => {
  const { conn, make } = setup();
  const { c, s } = make();
  expect((await c.propose(s, "report_breakdown", { machine: "bada press", issue: "leak" })).status).toBe("unknown");

  conn.prepare("INSERT INTO aliases(kind,record_id,alias,lang,source,status) VALUES(?,?,?,?,?,?)")
    .run("machine", "MCH-014", "bada press", "hi", "learned", "approved");
  bumpDataVersion(conn);

  const out = await c.propose(s, "report_breakdown", { machine: "bada press", issue: "leak" });
  expect(out.status).toBe("readback");
  expect(out.say).toContain("Hydraulic Press one four");
});
