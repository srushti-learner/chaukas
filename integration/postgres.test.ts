import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { connectLoopbackPostgres, checkPostgresSchema, migratePostgres } from "../src/postgres.js";
import { claimResources, releaseResources, readDataVersion, bumpStorageVersion } from "../src/storage.js";
import { grantRuntimeAccess, grantAdmissionAccess } from "../src/storage/grants.js";
import { bootstrapPlant, PlantMemberships } from "../src/plantMembership.js";
import { PlantWorkflow } from "../src/plantWorkflow.js";
import { newAction } from "../src/actions.js";
import { reconcilePlantAdmissions, type AdmissionHttp } from "../src/plantAdmission.js";
import { KnowledgeRepository } from "../src/knowledgeStorage.js";
import { AliasIndex } from "../src/resolve.js";
import { Knowledge } from "../src/knowledge.js";
import { LocalKnowledgeProvider } from "../src/knowledgeLocal.js";
import { installCloudPolicy } from "../src/storage/cloudPolicy.js";
import { CloudSessions } from "../src/cloudSessions.js";
import type http from "node:http";
import { defaultConfig } from "../src/config.js";
import { MaintainXClient, MaintainXExecutor } from "../src/maintainx.js";
import { importMaintainXSelection } from "../src/maintainxImport.js";
import { scopedMaintainXExecutor, scopedMaintainXWriter } from "../src/cloudMaintainx.js";
import { DemoKnowledgeProvider, demoEngineer, demoReader, syntheticPdf, demoManifest } from "../scripts/ragFixtures.js";
import { Conversations, remember, snapshot } from "../src/conversation.js";
import { Session } from "../src/pipeline.js";

// Separate opt-in runner only. Never provisions a server; accepts only explicit loopback PostgreSQL.
const url = process.env.CHAUKAS_TEST_POSTGRES_URL;
if (!url) throw new Error("CHAUKAS_TEST_POSTGRES_URL must name a disposable loopback PostgreSQL 17 database. This suite never skips.");
describe("PostgreSQL storage contract", () => {
  beforeAll(async () => {
    const first = connectLoopbackPostgres(url), second = connectLoopbackPostgres(url);
    try {
      const version = await first.get<{ server_version_num: string }>({ sqlite: "", postgres: "SHOW server_version_num" });
      expect(Number(version?.server_version_num)).toBeGreaterThanOrEqual(170000);
      expect(Number(version?.server_version_num)).toBeLessThan(180000);
      await Promise.all([migratePostgres(first), migratePostgres(second)]);
    } finally { await first.close(); await second.close(); }
  });
  test("migrations are repeatable and rollback preserves the master-data version", async () => {
    const db = connectLoopbackPostgres(url!);
    try {
      await migratePostgres(db);
      await migratePostgres(db);
      await checkPostgresSchema(db);
      const before = await readDataVersion(db);
      const id = `contract-${randomUUID()}`;
      await expect(db.transaction(async tx => {
        await tx.run({
          sqlite: "INSERT INTO machines(id,name) VALUES(?,?)",
          postgres: "INSERT INTO machines(id,name) VALUES($1,$2)",
        }, [id, "Synthetic contract fixture"]);
        await bumpStorageVersion(tx);
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      expect(await readDataVersion(db)).toBe(before);
      expect(await db.get({
        sqlite: "SELECT id FROM machines WHERE id=?", postgres: "SELECT id FROM machines WHERE id=$1",
      }, [id])).toBeUndefined();
    } finally { await db.close(); }
  });

  test("independent pools cannot own overlapping resource sets, including after reconnect", async () => {
    const first = connectLoopbackPostgres(url!), second = connectLoopbackPostgres(url!);
    const prefix = randomUUID(), a = `${prefix}:A`, b = `${prefix}:B`;
    const owner1 = `${prefix}:one`, owner2 = `${prefix}:two`;
    let firstClosed = false;
    try {
      await migratePostgres(first);
      const claim = (db: typeof first, owner: string, resources: string[]) => db.transaction(async tx => {
        if (!await claimResources(tx, owner, resources)) throw new Error("resource already claimed");
        return owner;
      });

      const outcomes = await Promise.allSettled([
        claim(first, owner1, [a, b]), claim(second, owner2, [b, a]),
      ]);
      expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
      const owner = outcomes.find(result => result.status === "fulfilled");
      if (owner?.status !== "fulfilled") throw new Error("Missing claim owner");
      await first.close();
      firstClosed = true;
      const restarted = connectLoopbackPostgres(url!);
      try {
        await expect(claim(restarted, `${prefix}:restart`, [a])).rejects.toThrow();
        await releaseResources(restarted, owner.value);
        expect(await claim(restarted, `${prefix}:restart`, [a])).toBe(`${prefix}:restart`);
        await releaseResources(restarted, `${prefix}:restart`);
      } finally { await restarted.close(); }
    } finally {
      if (!firstClosed) await first.close();
      await releaseResources(second, owner1);
      await releaseResources(second, owner2);
      await second.close();
    }
  });

  test("voice context and submission journal survive pools while an old connection loses authority", async () => {
    const first = connectLoopbackPostgres(url!), second = connectLoopbackPostgres(url!);
    const scope = { session: randomUUID(), subject: "synthetic-worker", tenant: "synthetic", site: "test",
      fingerprint: "scope-v1", expires: Date.now() + 60000 };
    const old = new Conversations(first), current = new Conversations(second);
    try {
      const lease = await old.attach("new", scope), session = new Session();
      remember(session, "user", "Synthetic Press 14 is noisy.");
      remember(session, "assistant", "When did it start?");
      await old.save(lease, scope, snapshot(session), true);
      const resumed = await current.attach(lease.id, scope);
      expect(resumed.memory.turns.at(-1)?.text).toBe("When did it start?");
      await expect(old.save(lease, scope, lease.memory)).rejects.toMatchObject({ code: "conversation_replaced" });
      await expect(current.execute(resumed, scope, "1234567890abcdef1234", async () => {
        throw new Error("synthetic transport loss");
      })).rejects.toThrow("synthetic transport loss");
      const restarted = await old.attach(lease.id, scope);
      expect(restarted.submission?.state).toBe("unknown");
      await expect(old.execute(restarted, scope, "abcdef12345678901234", async () => {
        throw new Error("must not execute");
      })).rejects.toThrow("needs reconciliation");
      await old.reconcile(restarted, scope, async key => key === "1234567890abcdef1234"
        ? { ok: true, created: false, kind: "approval", id: 21, say: "Synthetic request 21 was recorded for review." } : undefined);
      expect((await current.attach(lease.id, scope)).submission?.result?.id).toBe(21);
      await current.end(lease.id, scope);
    } finally { await first.close(); await second.close(); }
  });

  test("selected MaintainX import is durable/idempotent and scoped reads never mutate vendor, policy or app sessions", async () => {
    const first = connectLoopbackPostgres(url), second = connectLoopbackPostgres(url);
    const cfg = defaultConfig({ maintainxOrganizationId: 55, maintainxLocationId: 77, plantTenant: "synthetic", plantSite: "synthetic" });
    const manifest = JSON.stringify({ version: 1, organizationId: 55, locationId: 77, tenant: "synthetic", site: "synthetic",
      assets: [{ id: 901, name: "Synthetic selected motor" }], parts: [{ id: 902, name: "Synthetic selected bearing" }] });
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.method).toBe("GET");
      const path = new URL(String(url)).pathname;
      const body = path === "/v1/organizations" ? { organizations: [{ id: 55 }], nextCursor: null }
        : path === "/v1/locations" ? { locations: [{ id: 77 }], nextCursor: null }
        : path === "/v1/assets/901" ? { asset: { id: 901, name: "Synthetic selected motor", locationId: 77 } }
        : path === "/v1/parts/902" ? { part: { id: 902, name: "Synthetic selected bearing", inStockQuantity: 4,
          locations: [{ locationId: 77, availableQuantity: 4, committedQuantities: { reserved: 0, kitted: 0, staged: 0 } }] } }
        : undefined;
      if (!body) throw new Error("Unapproved synthetic request");
      return new Response(JSON.stringify(body));
    });
    const sessions = new CloudSessions(first);
    const cookie = await sessions.create({ headers: {} } as http.IncomingMessage, "synthetic-import");
    const request = { headers: { cookie: cookie.split(";")[0] } } as http.IncomingMessage;
    try {
      vi.stubGlobal("fetch", fetcher);
      const client = new MaintainXClient({ apiKey: "synthetic-only-key", organizationId: 55, readOnly: true });
      const policy = await first.all({ sqlite: "", postgres: "SELECT * FROM cloud_policy" });
      expect(await importMaintainXSelection(first, client, cfg, manifest)).toMatchObject({ changed: true });
      const version = await readDataVersion(first);
      expect(await importMaintainXSelection(second, client, cfg, manifest)).toMatchObject({ changed: false });
      expect(await readDataVersion(first)).toBe(version);
      const executor = scopedMaintainXExecutor(cfg, second, "synthetic-only-key", async () => ({
        subject: "synthetic-import", user: "synthetic-import", tenant: "synthetic", site: "synthetic", role: "reader",
        assets: ["MX-A-901"], parts: ["MX-P-902"], groups: [],
      }));
      expect(await executor.stock("MX-P-902")).toBe(4);
      expect(await executor.machineRecordId!("MX-A-901")).toBe("901");
      await expect(executor.stock("MX-P-999")).rejects.toThrow();
      expect(await first.all({ sqlite: "", postgres: "SELECT * FROM cloud_policy" })).toEqual(policy);
      expect(await sessions.require(sessions.hash(request), "synthetic-import")).toBeGreaterThan(Date.now());
    } finally { vi.unstubAllGlobals(); await sessions.revoke(request, "synthetic-import"); await first.close(); await second.close(); }
  });

  test("BYTEA originals survive restart and stale indexing owners cannot publish", async () => {
    const db = connectLoopbackPostgres(url), second = connectLoopbackPostgres(url);
    try {
      const knowledge = new Knowledge(db, await AliasIndex.fromStorage(db), new DemoKnowledgeProvider());
      await knowledge.registerAsset(demoEngineer, "MCH-004", "DEMO-A", { displayName: "Synthetic motor", line: "Pilot" });
      const pdf = syntheticPdf(["Synthetic pilot reference."]);
      const doc = await knowledge.ingest(demoEngineer, demoManifest("MCH-004", randomUUID()), pdf);
      const repository = new KnowledgeRepository(db);
      const original = await repository.original(demoEngineer, doc.manifest.documentId, doc.manifest.revision);
      expect(Buffer.from(original!.original)).toEqual(pdf);
      const old = await repository.claim(doc.id, "awaiting_approval", {}, 45000);
      await expect(new KnowledgeRepository(second).claim(doc.id, "indexing", {}, 45000)).rejects.toThrow();
      await db.run({ sqlite: "", postgres: "UPDATE knowledge_documents SET index_lease_until=0 WHERE id=$1" }, [doc.id]);
      const current = await new KnowledgeRepository(second).claim(doc.id, "indexing", {}, 45000);
      await expect(repository.publish(old, demoEngineer, doc.manifest)).rejects.toThrow("expired or changed");
      await new KnowledgeRepository(second).publish(current, demoEngineer, doc.manifest);
      const restarted = new Knowledge(second, await AliasIndex.fromStorage(second), new DemoKnowledgeProvider());
      expect(await restarted.pdf(demoReader, doc.chunks[0].id)).toEqual(pdf);
    } finally { await db.close(); await second.close(); }
  });

  test("runtime role cannot perform DDL or mutate schema and identity policy", async () => {
    const db = connectLoopbackPostgres(url);
    const role = `pilot_runtime_${randomUUID().replaceAll("-", "")}`;
    let runtime: ReturnType<typeof connectLoopbackPostgres> | undefined;
    try {
      await db.run({ sqlite: "", postgres: `CREATE ROLE "${role}" LOGIN` });
      await grantRuntimeAccess(db, role);
      const runtimeUrl = new URL(url);
      runtimeUrl.username = role;
      runtimeUrl.password = "";
      runtime = connectLoopbackPostgres(runtimeUrl.toString());
      await checkPostgresSchema(runtime);
      expect(await runtime.get({ sqlite: "", postgres: `SELECT
        (has_table_privilege(current_user,'chaukas.plant_cmms_dispatch','SELECT')
          AND has_table_privilege(current_user,'chaukas.plant_cmms_dispatch','INSERT')
          AND has_table_privilege(current_user,'chaukas.plant_cmms_dispatch','UPDATE')) AS dispatch_allowed,
        has_table_privilege(current_user,'chaukas.plant_cmms_dispatch','DELETE') AS dispatch_delete` }))
        .toMatchObject({ dispatch_allowed: true, dispatch_delete: false });
      await runtime.run({ sqlite: "", postgres: "INSERT INTO audit(ts,kind) VALUES(1,'pilot_integration')" });
      await expect(runtime.run({ sqlite: "", postgres: "CREATE TABLE forbidden(id INTEGER)" })).rejects.toThrow(/permission denied/);
      await expect(runtime.run({ sqlite: "", postgres: "UPDATE cloud_policy SET version='forbidden'" })).rejects.toThrow(/permission denied/);
      await expect(runtime.run({ sqlite: "", postgres: "DELETE FROM schema_migrations" })).rejects.toThrow(/permission denied/);
      const sessions = new CloudSessions(runtime);
      const cookie = await sessions.create({ headers: {} } as http.IncomingMessage, "synthetic-runtime");
      const request = { headers: { cookie: cookie.split(";")[0] } } as http.IncomingMessage;
      expect(await sessions.require(sessions.hash(request), "synthetic-runtime")).toBeGreaterThan(Date.now());
      await expect(runtime.run({ sqlite: "", postgres: "UPDATE cloud_sessions SET subject='forbidden'" })).rejects.toThrow(/permission denied/);
      const web = new CloudSessions(runtime, Date.now, "__Host-chaukas-web-session");
      const peer = new CloudSessions(runtime, Date.now, "__Host-chaukas-web-session");
      await expect(web.lookup({ headers: { cookie: cookie.split(";")[0]!.replace("__Host-chaukas-session", "__Host-chaukas-web-session") } } as http.IncomingMessage)).rejects.toThrow();
      const challenge = await web.createLoginChallenge();
      const results = await Promise.allSettled([web.consumeLoginChallenge(challenge), peer.consumeLoginChallenge(challenge)]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
      const webCookie = await web.create({ headers: {} } as http.IncomingMessage, "synthetic-runtime", Date.now() + 60_000);
      const webRequest = { headers: { cookie: webCookie.split(";")[0] } } as http.IncomingMessage;
      expect(await peer.lookup(webRequest)).toMatchObject({ subject: "synthetic-runtime" });
      await peer.revoke(webRequest, "synthetic-runtime");
      await expect(web.lookup(webRequest)).rejects.toThrow();
      const prototype = new CloudSessions(runtime, Date.now, "__Host-chaukas-prototype-session");
      const prototypeCookie = await prototype.create({ headers: {} } as http.IncomingMessage, "prototype:runtime");
      const prototypeRequest = { headers: { cookie: prototypeCookie.split(";")[0] } } as http.IncomingMessage;
      expect(await prototype.lookup(prototypeRequest)).toMatchObject({ subject: "prototype:runtime" });
      await prototype.revoke(prototypeRequest, "prototype:runtime");
      await sessions.revoke(request, "synthetic-runtime");
      await expect(sessions.require(sessions.hash(request), "synthetic-runtime")).rejects.toThrow();
      const conversations = new Conversations(runtime);
      const scope = { session: randomUUID(), subject: "synthetic-runtime", tenant: "test", site: "test",
        fingerprint: "current", expires: Date.now() + 60000 };
      const conversation = await conversations.attach("new", scope);
      await conversations.save(conversation, scope, conversation.memory, true);
      await conversations.end(conversation.id, scope);
    } finally {
      await runtime?.close();
      await db.run({ sqlite: "", postgres: `DROP OWNED BY "${role}"` });
      await db.run({ sqlite: "", postgres: `DROP ROLE "${role}"` });
      await db.close();
    }
  });

  test("app sessions persist across actual PostgreSQL pools and are revoked without changing policy or plant data", async () => {
    const first = connectLoopbackPostgres(url), second = connectLoopbackPostgres(url);
    try {
      const policy = await first.all({ sqlite: "", postgres: "SELECT * FROM cloud_policy" });
      const version = await readDataVersion(first);
      const sessions = new CloudSessions(first), reopened = new CloudSessions(second);
      const subject = `synthetic-${randomUUID()}`;
      const cookie = await sessions.create({ headers: {} } as http.IncomingMessage, subject);
      const request = { headers: { cookie: cookie.split(";")[0] } } as http.IncomingMessage;
      const hash = reopened.hash(request);
      expect(await reopened.require(hash, subject)).toBeGreaterThan(Date.now());
      await expect(reopened.require(hash, "another-subject")).rejects.toThrow();
      await reopened.revoke(request, subject);
      await expect(sessions.require(hash, subject)).rejects.toThrow();
      expect(await first.all({ sqlite: "", postgres: "SELECT * FROM cloud_policy" })).toEqual(policy);
      expect(await readDataVersion(first)).toBe(version);
    } finally { await first.close(); await second.close(); }
  });

  test("prototype session capacity is serialized across actual PostgreSQL pools", async () => {
    const first = connectLoopbackPostgres(url), second = connectLoopbackPostgres(url);
    const subject = `prototype:${randomUUID()}:`;
    const sessions = new CloudSessions(first, Date.now, "__Host-chaukas-prototype-session");
    const peer = new CloudSessions(second, Date.now, "__Host-chaukas-prototype-session");
    try {
      const count = await first.get<{ n: number }>({ sqlite: "", postgres: "SELECT COUNT(*)::integer AS n FROM cloud_sessions WHERE expires_at>$1" }, [Date.now()]);
      expect(count!.n).toBeLessThan(99);
      for (let n = count!.n; n < 99; n++) await sessions.create({ headers: {} } as http.IncomingMessage, `${subject}${n}`);
      const results = await Promise.allSettled([
        sessions.create({ headers: {} } as http.IncomingMessage, `${subject}first`),
        peer.create({ headers: {} } as http.IncomingMessage, `${subject}second`),
      ]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter(result => result.status === "rejected")).toMatchObject([
        { reason: { code: "workspace_busy", httpStatus: 429 } },
      ]);
    } finally {
      await first.run({ sqlite: "", postgres: "DELETE FROM cloud_sessions WHERE subject LIKE $1" }, [subject + "%"]);
      await first.close(); await second.close();
    }
  });

  test("real PostgreSQL vector BYTEA survives provider restart and retains approved-source citations", async () => {
    const db = connectLoopbackPostgres(url), second = connectLoopbackPostgres(url);
    const embedder = { fingerprint: "synthetic-pg-vectors", dimensions: 2,
      embed: async (texts: string[]) => texts.map(() => [1, 0]) };
    try {
      const knowledge = new Knowledge(db, await AliasIndex.fromStorage(db),
        new LocalKnowledgeProvider(db, { model: "bge-m3" }, embedder));
      const doc = await knowledge.ingest(demoEngineer, { ...demoManifest(), documentId: "vector-contract" },
        syntheticPdf(["The synthetic label is blue."]));
      await knowledge.decide(demoEngineer, doc.id, doc.checksum, "approved", "Synthetic SQL/vector contract");
      const restarted = new Knowledge(second, await AliasIndex.fromStorage(second),
        new LocalKnowledgeProvider(second, { model: "bge-m3" }, embedder));
      expect(await restarted.ask(demoReader, "MCH-004", "Where is the label?")).toMatchObject({
        status: "success", evidence: [{ document_id: "vector-contract", quote: "The synthetic label is blue." }],
      });
    } finally { await db.close(); await second.close(); }
  });

  test("policy installation is compare-and-set and stale administrators cannot overwrite a revocation", async () => {
    const db = connectLoopbackPostgres(url);
    try {
      const first = await installCloudPolicy(db, '{"version":1,"bindings":{}}', "absent");
      await expect(installCloudPolicy(db, '{"version":1,"bindings":{}}', "absent")).rejects.toThrow("Concurrent");
      const next = await installCloudPolicy(db, '{ "version":1,"bindings":{} }', first);
      expect(next).not.toBe(first);
      await expect(installCloudPolicy(db, '{"version":1,"bindings":{}}', first)).rejects.toThrow("Concurrent");
      expect(await db.get({ sqlite: "", postgres: "SELECT version FROM cloud_policy WHERE singleton=1" })).toEqual({ version: next });
    } finally { await db.close(); }
  });
  test("plant memberships, review history and separate admission grants persist across actual PostgreSQL roles and pools", async () => {
    const db = connectLoopbackPostgres(url), second = connectLoopbackPostgres(url);
    const suffix = randomUUID().replaceAll("-", ""), tenant = `demo-${suffix}`;
    const runtimeRole = `plant_runtime_${suffix}`, admissionRole = `plant_admit_${suffix}`;
    let runtime: ReturnType<typeof connectLoopbackPostgres> | undefined;
    let admission: ReturnType<typeof connectLoopbackPostgres> | undefined;
    try {
      for (const role of [runtimeRole, admissionRole]) await db.run({ sqlite: "", postgres: `CREATE ROLE "${role}" LOGIN` });
      await grantRuntimeAccess(db, runtimeRole);
      await db.run({ sqlite: "", postgres: `REVOKE INSERT,UPDATE,DELETE ON meta,cmms_scope,cmms_entities FROM "${runtimeRole}"` });
      await grantAdmissionAccess(db, admissionRole);
      const roleDb = (role: string) => {
        const target = new URL(url); target.username = role; target.password = "";
        return connectLoopbackPostgres(target.toString());
      };
      runtime = roleDb(runtimeRole); admission = roleDb(admissionRole);
      const rootBefore = await db.all({ sqlite: "", postgres: "SELECT * FROM cloud_policy" });
      await bootstrapPlant(db, JSON.stringify({ version: 1, tenant, site: "site", assets: ["MX-A-901"],
        parts: ["MX-P-902"], groups: ["operators"], adminEmail: `admin-${suffix}@example.com` }));
      const admissionOptions = { projectId: "project-9b338242-e38a-43db-820", projectNumber: "453264103690",
        region: "us-central1", service: "chaukas-pilot" };
      let policy = { etag: "initial", version: 3, bindings: [{ role: "roles/iap.httpsResourceAccessor", members: ["user:preexisting@example.com"] }] };
      let etag = 0, loseResponse = false;
      const transport = vi.fn<AdmissionHttp>(async request => {
        if (request.url.endsWith(":getIamPolicy")) return { status: 200, data: structuredClone(policy) };
        expect(request.url).toMatch(/:setIamPolicy$/);
        const proposed = request.data as { policy: typeof policy };
        expect(proposed.policy.etag).toBe(policy.etag);
        policy = structuredClone(proposed.policy); policy.etag = `etag-${++etag}`;
        if (loseResponse) throw new Error("Synthetic lost response after IAM side effect");
        return { status: 200, data: structuredClone(policy) };
      });
      const grant = async (email: string) => {
        expect((await reconcilePlantAdmissions(admission!, admissionOptions, transport)).errors).toBe(0);
        expect(await admission!.get({ sqlite: "", postgres:
          "SELECT state,mutation_token FROM plant_admissions WHERE email=$1" }, [email])).toEqual({ state: "granted", mutation_token: null });
      };
      await grant(`admin-${suffix}@example.com`);
      const members = new PlantMemberships(runtime, tenant, "site"), restarted = new PlantMemberships(second, tenant, "site");
      const admin = await members.authenticate("https://cloud.google.com/iap", `accounts.google.com:admin-${suffix}`, `admin-${suffix}@example.com`);
      const add = async (email: string, role: "worker" | "engineer") => {
        await members.save(admin, { email, role, engineer: false });
        await grant(email);
        return members.authenticate("https://cloud.google.com/iap", `accounts.google.com:${email.split("@")[0]}`, email);
      };
      const worker = await add(`worker-${suffix}@example.com`, "worker"), engineer = await add(`engineer-${suffix}@example.com`, "engineer");
      await expect(runtime.transaction(tx => tx.get({ sqlite: "", postgres: "SELECT value FROM meta WHERE key='data_version' FOR UPDATE" })))
        .rejects.toThrow(/permission denied/);
      const client = new MaintainXClient({ apiKey: "synthetic-only-key", organizationId: 55 });
      await expect(new MaintainXExecutor(runtime, client, 55, 77, true).ready()).rejects.toThrow(/permission denied/);
      await expect(new MaintainXExecutor(runtime, client, 55, 78, true, { prebound: true }).ready())
        .rejects.toMatchObject({ code: "database_scope_mismatch" });
      const writerCfg = defaultConfig({ deploymentMode: "cloud-run", plantDemoEnabled: true, cmmsProvider: "maintainx",
        maintainxReadOnly: true, maintainxWritesEnabled: true, maintainxOrganizationId: 55, maintainxLocationId: 77,
        plantTenant: tenant, plantSite: "site", plantCmmsWritePolicy: JSON.stringify({ version: 1, syntheticOnly: true,
          tenant, site: "site", rootPolicySha256: rootBefore[0].version, plantVersion: engineer.plantVersion,
          organizationId: 55, locationId: 77, operations: ["add_ticket_note"], assets: [901], parts: [],
          tickets: [123], schedules: [], technicians: [], createdTickets: false }) });
      const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        expect(init?.method).toBe("GET");
        const path = new URL(String(url)).pathname;
        const value = path === "/v1/workorders/123" ? { workOrder: { id: 123, organizationId: 55, locationId: 77,
          assetId: 901, title: "[SYNTHETIC DEMO] Restricted runtime", status: "OPEN", priority: "LOW", updatedAt: "2026-12-01T00:00:00Z" } }
          : path === "/v1/assets/901" ? { asset: { id: 901, organizationId: 55, locationId: 77, name: "Synthetic selected motor" } }
          : undefined;
        if (!value) throw new Error("Unapproved fake vendor route");
        return new Response(JSON.stringify(value));
      });
      try {
        const scopeBefore = await db.all({ sqlite: "", postgres: "SELECT * FROM cmms_scope" });
        const metaBefore = await db.all({ sqlite: "", postgres: "SELECT * FROM meta" });
        expect(await scopedMaintainXWriter(writerCfg, runtime, "synthetic-only-key", async () => engineer)
          .prepareNote(123, "Synthetic preview only")).toMatchObject({ name: "add_ticket_note" });
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(await db.all({ sqlite: "", postgres: "SELECT * FROM cmms_scope" })).toEqual(scopeBefore);
        expect(await db.all({ sqlite: "", postgres: "SELECT * FROM meta" })).toEqual(metaBefore);
      } finally { fetcher.mockRestore(); }
      await runtime.run({ sqlite: "", postgres: "UPDATE plant_members SET assets='[]',parts='[]' WHERE id=$1" }, [worker.membershipId]);
      expect(await restarted.require(worker)).toMatchObject({ assets: ["MX-A-901"], parts: ["MX-P-902"] });
      const workflow = new PlantWorkflow(runtime, members), reopened = new PlantWorkflow(second, restarted);
      const action = newAction("request_lockout", { machineId: "MX-A-901", machineLabel: "Synthetic selected motor" });
      const created = await workflow.create(worker, action, suffix);
      expect((await reopened.create(worker, action, suffix)).created).toBe(false);
      await reopened.decide(engineer, Number(created.id), { decision: "approved", reason: "Synthetic internal review only", version: 1 });
      expect((await workflow.list(worker)).requests[0]).toMatchObject({ status: "approved", vendor_ticket_id: null });
      expect(await workflow.pendingNotices(worker)).toHaveLength(1);
      await workflow.markNoticesSent(worker, [Number(created.id)]);
      expect(await reopened.pendingNotices(worker)).toHaveLength(0);
      const prototypeCfg = { ...writerCfg, plantPrototypeSelfApprovalEnabled: true };
      const prototype = new PlantWorkflow(runtime, members, prototypeCfg);
      const secondPrototype = new PlantWorkflow(second, restarted, prototypeCfg);
      const own = Number((await prototype.create(engineer, newAction("report_breakdown", {
        machineId: "MX-A-901", issue: "test noise" }), randomUUID().replaceAll("-", ""))).id);
      const before = (await prototype.list(engineer)).requests.find(row => row.id === own)!;
      await expect(workflow.decide(engineer, own, { decision: "approved", reason: "Default off", version: 1 }))
        .rejects.toMatchObject({ code: "self_approval" });
      const decisions = await Promise.allSettled([prototype, secondPrototype].map(service =>
        service.decide(engineer, own, { decision: "approved", reason: "Prototype internal review only", version: 1 })));
      expect(decisions.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(decisions.filter(result => result.status === "rejected")).toHaveLength(1);
      prototypeCfg.plantPrototypeSelfApprovalEnabled = false;
      expect((await reopened.list(engineer)).requests.find(row => row.id === own))
        .toMatchObject({ payload: before.payload, status: "approved", version: 2,
          reviewMode: "prototype-self-approval", vendor_ticket_id: null, cmms: null });
      const decisionsAudit = await second.all<{ payload: string }>({ sqlite: "", postgres:
        "SELECT payload FROM audit WHERE kind='plant_request_decided'" });
      expect(decisionsAudit.map(row => JSON.parse(row.payload)).filter(row => row.request === own))
        .toMatchObject([{ reviewMode: "prototype-self-approval", actor: engineer.subject }]);
      const sessions = new CloudSessions(runtime);
      await sessions.create({ headers: {} } as http.IncomingMessage, worker.subject);
      await members.save(admin, { role: "worker", engineer: false, enabled: false, version: worker.membershipVersion }, worker.membershipId);
      await expect(restarted.require(worker)).rejects.toThrow();
      expect(await second.get({ sqlite: "", postgres: "SELECT id FROM cloud_sessions WHERE subject=$1" }, [worker.subject])).toBeUndefined();
      await expect(runtime.run({ sqlite: "", postgres: "UPDATE plant_access SET assets='[]'" })).rejects.toThrow(/permission denied/);
      await expect(runtime.run({ sqlite: "", postgres: "UPDATE plant_admissions SET state='granted'" })).rejects.toThrow(/permission denied/);
      await expect(runtime.run({ sqlite: "", postgres: "UPDATE plant_admissions SET mutation_token=NULL" })).rejects.toThrow(/permission denied/);
      await expect(admission.run({ sqlite: "", postgres: "UPDATE plant_members SET role='admin'" })).rejects.toThrow(/permission denied/);
      await expect(admission.run({ sqlite: "", postgres: "UPDATE plant_admissions SET desired_version=999" })).rejects.toThrow(/permission denied/);
      await expect(admission.run({ sqlite: "", postgres: "SELECT * FROM cloud_sessions" })).rejects.toThrow(/permission denied/);
      expect((await reconcilePlantAdmissions(admission, admissionOptions, transport)).errors).toBe(0);
      const unknownEmail = `unknown-${suffix}@example.com`;
      await members.save(admin, { email: unknownEmail, role: "worker", engineer: false });
      loseResponse = true;
      expect((await reconcilePlantAdmissions(admission, admissionOptions, transport)).errors).toBe(1);
      expect(await admission.get({ sqlite: "", postgres:
        "SELECT state,error,mutation_token FROM plant_admissions WHERE email=$1" }, [unknownEmail]))
        .toMatchObject({ state: "error", error: "iam_mutation_unknown", mutation_token: expect.any(String) });
      const calls = transport.mock.calls.length;
      expect((await reconcilePlantAdmissions(admission, admissionOptions, transport)).errors).toBe(1);
      expect(transport).toHaveBeenCalledTimes(calls);
      await expect(members.authenticate("https://cloud.google.com/iap", `accounts.google.com:unknown-${suffix}`, unknownEmail)).rejects.toThrow();
      expect(policy.bindings.flatMap(binding => binding.members)).toContain("user:preexisting@example.com");
      expect(await db.all({ sqlite: "", postgres: "SELECT * FROM cloud_policy" })).toEqual(rootBefore);
    } finally {
      await runtime?.close(); await admission?.close(); await second.close();
      for (const role of [runtimeRole, admissionRole]) {
        await db.run({ sqlite: "", postgres: `DROP OWNED BY "${role}"` });
        await db.run({ sqlite: "", postgres: `DROP ROLE "${role}"` });
      }
      await db.close();
    }
  });
});
