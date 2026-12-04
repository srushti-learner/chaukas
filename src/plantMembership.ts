import { randomUUID } from "node:crypto";
import { KnowledgeError, type PlantIdentity } from "./knowledge.js";
import type { Storage, Statement } from "./storage.js";
import { Audit } from "./audit.js";
import type { Config } from "./config.js";
import { AdmissionError, validatedEmail } from "./plantAdmission.js";

export type PlantRole = "worker" | "engineer" | "admin";
export type PlantPermission = "requests:create" | "requests:review" | "documents:upload" | "documents:approve" | "people:manage" | "cmms:read" | "cmms:write";
export interface ManagedIdentity extends PlantIdentity {
  membershipId: string;
  membershipVersion: number;
  plantVersion: number;
  plantRole: PlantRole;
  maintenanceEngineer: boolean;
}
interface Member {
  id: string; tenant: string; site: string; email: string; issuer: string | null; subject: string | null;
  role: PlantRole; engineer: number; enabled: number; assets: string; parts: string; version: number;
  created_at: number; admitted_at: number | null;
}
interface Ceiling { tenant: string; site: string; assets: string; parts: string; groups_json: string; version: number }
interface Admission { desired_version: number; applied_version: number; state: string; error: string | null; dispatch_error: string | null; mutation_token: string | null }
export const statement = (sqlite: string, postgres: string): Statement => ({ sqlite, postgres });
const denied = () => new KnowledgeError("forbidden", "Current plant membership and role permission are required.", 403);
export const admissionNotice = "Google/IAP admission is separately controlled. Pending or failed admission does not grant access; account or Workspace restrictions may still apply.";
export function plantEmail(value: unknown): string {
  try { return validatedEmail(value); }
  catch (error) {
    if (error instanceof AdmissionError) throw new KnowledgeError("invalid_email", "Supply a valid Google account email.");
    throw error;
  }
}
function list(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1000 || value.some(v => typeof v !== "string" || !v || v !== v.trim() || v.length > 500)
    || new Set(value).size !== value.length) throw new KnowledgeError("invalid_scope", "Use an explicit unique equipment scope.");
  return value as string[];
}
const storedList = (raw: string) => list(JSON.parse(raw));
export function managed(identity: PlantIdentity): ManagedIdentity {
  if (!("membershipId" in identity) || !("membershipVersion" in identity) || !("plantVersion" in identity)
    || !("plantRole" in identity) || typeof identity.membershipId !== "string"
    || !Number.isSafeInteger(identity.membershipVersion) || !Number.isSafeInteger(identity.plantVersion)
    || !["worker", "engineer", "admin"].includes(String(identity.plantRole))) throw denied();
  return identity as ManagedIdentity;
}
export function hasPlantPermission(identity: PlantIdentity, permission: PlantPermission): boolean {
  const member = managed(identity);
  if (permission === "people:manage") return member.plantRole === "admin";
  if (permission === "requests:create") return member.plantRole !== "admin" || member.maintenanceEngineer;
  return member.maintenanceEngineer;
}
export async function lockPlant(tx: Storage, tenant: string, site: string): Promise<void> {
  const locked = await tx.run(statement("UPDATE plant_guard SET version=version+1 WHERE tenant=? AND site=?",
    "UPDATE plant_guard SET version=version+1 WHERE tenant=$1 AND site=$2"), [tenant, site]);
  if (locked.changes !== 1) throw denied();
}
async function queueAdmission(tx: Storage, email: string): Promise<void> {
  await tx.run(statement(
    "INSERT INTO plant_admissions(email,desired_version,updated_at) VALUES(?,1,?) ON CONFLICT(email) DO UPDATE SET desired_version=plant_admissions.desired_version+1,updated_at=excluded.updated_at,dispatch_error=NULL",
    "INSERT INTO plant_admissions(email,desired_version,updated_at) VALUES($1,1,$2) ON CONFLICT(email) DO UPDATE SET desired_version=plant_admissions.desired_version+1,updated_at=EXCLUDED.updated_at,dispatch_error=NULL"),
  [email, Date.now() / 1000]);
}
export class PlantMemberships {
  constructor(readonly db: Storage, readonly tenant: string, readonly site: string, readonly prototype = false) {
    if (prototype && !tenant.startsWith("prototype-")) throw new Error("Aliases cannot authenticate to a non-prototype plant.");
  }
  get admissionNotice(): string {
    return this.prototype ? "Sample aliases access the shared prototype workspace; no Google sign-in is required." : admissionNotice;
  }
  async authenticateAlias(alias: unknown): Promise<ManagedIdentity> {
    if (!this.prototype || typeof alias !== "string" || !alias.endsWith("@plant.example") || plantEmail(alias) !== alias) throw denied();
    const row = await this.db.get<Member>(statement("SELECT * FROM plant_members WHERE tenant=? AND site=? AND email=?",
      "SELECT * FROM plant_members WHERE tenant=$1 AND site=$2 AND email=$3"), [this.tenant, this.site, alias]);
    const ceiling = await this.ceiling();
    if (!row || !ceiling) throw denied();
    return this.identity(row, ceiling);
  }
  async authenticateSession(subject: string): Promise<ManagedIdentity> {
    const row = await this.db.get<{ email: string }>(statement(
      "SELECT email FROM plant_members WHERE tenant=? AND site=? AND issuer=? AND subject=? AND enabled=1",
      "SELECT email FROM plant_members WHERE tenant=$1 AND site=$2 AND issuer=$3 AND subject=$4 AND enabled=1"),
    [this.tenant, this.site, this.prototype ? "urn:chaukas:prototype" : "https://cloud.google.com/iap", subject]);
    if (!row) throw denied();
    if (this.prototype) return this.authenticateAlias(row.email);
    return this.authenticate("https://cloud.google.com/iap", subject, row.email);
  }
  private ceiling(db = this.db): Promise<Ceiling | undefined> {
    return db.get(statement("SELECT a.* FROM plant_access a JOIN cloud_policy p ON p.singleton=1 AND p.version=a.policy_version WHERE a.tenant=? AND a.site=?",
      "SELECT a.* FROM plant_access a JOIN cloud_policy p ON p.singleton=1 AND p.version=a.policy_version WHERE a.tenant=$1 AND a.site=$2"), [this.tenant, this.site]);
  }
  private identity(row: Member, ceiling: Ceiling): ManagedIdentity {
    const assets = storedList(ceiling.assets), parts = storedList(ceiling.parts);
    if (!row.enabled || !row.subject || row.issuer !== (this.prototype ? "urn:chaukas:prototype" : "https://cloud.google.com/iap")
      || this.prototype && row.subject !== `prototype:${row.id}`) throw denied();
    const engineer = row.role === "engineer" || (row.role === "admin" && row.engineer === 1);
    return { subject: row.subject, user: row.subject, tenant: row.tenant, site: row.site,
      role: engineer ? "engineer" : "reader", groups: storedList(ceiling.groups_json), assets, parts,
      membershipId: row.id, membershipVersion: row.version, plantVersion: ceiling.version,
      plantRole: row.role, maintenanceEngineer: engineer };
  }
  async authenticate(issuer: string, subject: string, email: unknown): Promise<ManagedIdentity> {
    if (this.prototype) throw denied();
    if (issuer !== "https://cloud.google.com/iap" || !/^accounts\.google\.com:[^\s:]{1,400}$/.test(subject)) throw denied();
    const normalEmail = plantEmail(email);
    const row = await this.db.get<Member>(statement("SELECT * FROM plant_members WHERE tenant=? AND site=? AND email=?",
      "SELECT * FROM plant_members WHERE tenant=$1 AND site=$2 AND email=$3"), [this.tenant, this.site, normalEmail]);
    if (!row?.enabled || (row.subject !== null && (row.subject !== subject || row.issuer !== issuer))) throw denied();
    const admitted = await this.db.get<Admission>(statement("SELECT * FROM plant_admissions WHERE email=?",
      "SELECT * FROM plant_admissions WHERE email=$1"), [normalEmail]);
    if (!admitted || admitted.mutation_token !== null || admitted.state !== "granted" || admitted.desired_version !== admitted.applied_version) throw denied();
    if (!row.subject) {
      await this.db.transaction(async tx => {
        await lockPlant(tx, this.tenant, this.site);
        const changed = await tx.run(statement(
          "UPDATE plant_members SET issuer=?,subject=?,admitted_at=? WHERE id=? AND subject IS NULL AND enabled=1 AND version=?",
          "UPDATE plant_members SET issuer=$1,subject=$2,admitted_at=$3 WHERE id=$4 AND subject IS NULL AND enabled=1 AND version=$5"),
        [issuer, subject, Date.now() / 1000, row.id, row.version]);
        if (changed.changes !== 1) throw denied();
        await new Audit(tx).log(randomUUID(), "plant_subject_bound", { member: row.id, tenant: row.tenant, site: row.site, subject });
      });
      row.subject = subject; row.issuer = issuer;
    }
    const ceiling = await this.ceiling();
    if (!ceiling) throw denied();
    return this.identity(row, ceiling);
  }
  async require(identity: PlantIdentity, permission?: PlantPermission, db = this.db): Promise<ManagedIdentity> {
    const old = managed(identity);
    if (old.tenant !== this.tenant || old.site !== this.site) throw denied();
    const [row, ceiling] = await Promise.all([
      db.get<Member>(statement("SELECT * FROM plant_members WHERE id=?", "SELECT * FROM plant_members WHERE id=$1"), [old.membershipId]),
      this.ceiling(db),
    ]);
    if (!row || !ceiling || row.tenant !== old.tenant || row.site !== old.site || row.subject !== old.subject
      || row.version !== old.membershipVersion || ceiling.version !== old.plantVersion) throw denied();
    const admission = await db.get<Admission>(statement("SELECT * FROM plant_admissions WHERE email=?",
      "SELECT * FROM plant_admissions WHERE email=$1"), [row.email]);
    if (!this.prototype && (!admission || admission.mutation_token !== null || admission.state !== "granted"
      || admission.applied_version !== admission.desired_version)) throw denied();
    const current = this.identity(row, ceiling);
    if (JSON.stringify([...old.assets].sort()) !== JSON.stringify([...current.assets].sort())
      || JSON.stringify([...(old.parts ?? [])].sort()) !== JSON.stringify([...(current.parts ?? [])].sort())) throw denied();
    if (permission && !hasPlantPermission(current, permission)) throw denied();
    return current;
  }
  async context(identity: PlantIdentity) {
    const current = await this.require(identity);
    const [member, assets, parts] = await Promise.all([
      this.db.get<{ email: string }>(statement("SELECT email FROM plant_members WHERE id=?", "SELECT email FROM plant_members WHERE id=$1"), [current.membershipId]),
      this.db.all<{ id: string; name: string }>(statement("SELECT id,name FROM machines ORDER BY id", "SELECT id,name FROM machines ORDER BY id")),
      this.db.all<{ id: string; name: string }>(statement("SELECT id,name FROM parts ORDER BY id", "SELECT id,name FROM parts ORDER BY id")),
    ]);
    return { email: member?.email, role: current.plantRole, engineer: current.maintenanceEngineer, tenant: current.tenant, site: current.site, plantVersion: current.plantVersion,
      assets: assets.filter(row => current.assets.includes(row.id)), parts: parts.filter(row => current.parts?.includes(row.id)),
      permissions: { requestsCreate: hasPlantPermission(current, "requests:create"), requestsReview: current.maintenanceEngineer,
        documentsUpload: current.maintenanceEngineer, documentsApprove: current.maintenanceEngineer,
        peopleManage: current.plantRole === "admin", cmmsRead: current.maintenanceEngineer }, admissionNotice: this.admissionNotice };
  }
  async people(identity: PlantIdentity) {
    const current = await this.require(identity, "people:manage");
    const rows = await this.db.all<Member>(statement("SELECT * FROM plant_members WHERE tenant=? AND site=? ORDER BY created_at,id LIMIT 200",
      "SELECT * FROM plant_members WHERE tenant=$1 AND site=$2 ORDER BY created_at,id LIMIT 200"), [identity.tenant, identity.site]);
    const people = [];
    for (const row of rows) {
      const admission = await this.db.get<Admission>(statement("SELECT * FROM plant_admissions WHERE email=?", "SELECT * FROM plant_admissions WHERE email=$1"), [row.email]);
      people.push({ id: row.id, email: row.email, role: row.role, engineer: row.engineer === 1,
        enabled: row.enabled === 1, version: row.version, assets: current.assets, parts: current.parts, scopeMode: "plant",
        status: !row.enabled ? "suspended" : this.prototype ? "active" : row.subject && admission?.mutation_token === null && admission.state === "granted"
          && admission.applied_version === admission.desired_version ? "active" : "pending_admission",
        admission: this.prototype ? "not_required" : admission && admission.applied_version === admission.desired_version ? admission.state : "pending",
        admissionError: this.prototype || admission?.mutation_token === null && admission.state === "granted" && admission.applied_version === admission.desired_version
          ? null : admission?.dispatch_error ?? admission?.error ?? null });
    }
    return { people, admissionNotice: this.admissionNotice };
  }
  async save(identity: PlantIdentity, input: unknown, id?: string): Promise<{ id: string; admissionPending: boolean }> {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new KnowledgeError("invalid_request", "Expected membership fields.");
    const body = input as Record<string, unknown>;
    if ("assets" in body || "parts" in body) {
      throw new KnowledgeError("plant_scope_only", "Equipment and part access now follows plant membership. Reload before editing people.");
    }
    const keys = id ? ["version", "role", "engineer", "enabled"] : ["email", "role", "engineer"];
    if (Object.keys(body).some(key => !keys.includes(key)) || !["worker", "engineer", "admin"].includes(String(body.role))
      || typeof body.engineer !== "boolean" || (body.role !== "admin" && body.engineer)
      || (id && (!Number.isSafeInteger(body.version) || typeof body.enabled !== "boolean"))) {
      throw new KnowledgeError("invalid_request", "Supply an explicit role, dual capability and current version.");
    }
    const email = id ? undefined : plantEmail(body.email);
    if (this.prototype && email && !email.endsWith("@plant.example")) {
      throw new KnowledgeError("invalid_email", "Use a sample alias ending in @plant.example.");
    }
    return this.db.transaction(async tx => {
      await lockPlant(tx, this.tenant, this.site);
      const actor = await this.require(identity, "people:manage", tx);
      const assets = actor.assets, parts = actor.parts ?? [];
      const existing = id ? await tx.get<Member>(statement("SELECT * FROM plant_members WHERE id=?",
        "SELECT * FROM plant_members WHERE id=$1"), [id]) : undefined;
      if (id && (!existing || existing.tenant !== actor.tenant || existing.site !== actor.site)) throw denied();
      if (existing && existing.version !== body.version) throw new KnowledgeError("conflict", "Membership changed. Refresh before editing.", 409);
      const enabled = id ? body.enabled === true : true;
      if (existing?.role === "admin" && existing.enabled && (!enabled || body.role !== "admin")) {
        const count = await tx.get<{ n: number }>(this.prototype ? statement(
          "SELECT COUNT(*) AS n FROM plant_members WHERE tenant=? AND site=? AND id<>? AND role='admin' AND enabled=1 AND issuer='urn:chaukas:prototype'",
          "SELECT COUNT(*)::integer AS n FROM plant_members WHERE tenant=$1 AND site=$2 AND id<>$3 AND role='admin' AND enabled=1 AND issuer='urn:chaukas:prototype'") : statement(
          "SELECT COUNT(*) AS n FROM plant_members m JOIN plant_admissions a ON a.email=m.email WHERE m.tenant=? AND m.site=? AND m.id<>? AND m.role='admin' AND m.enabled=1 AND m.subject IS NOT NULL AND a.mutation_token IS NULL AND a.state='granted' AND a.desired_version=a.applied_version",
          "SELECT COUNT(*)::integer AS n FROM plant_members m JOIN plant_admissions a ON a.email=m.email WHERE m.tenant=$1 AND m.site=$2 AND m.id<>$3 AND m.role='admin' AND m.enabled=1 AND m.subject IS NOT NULL AND a.mutation_token IS NULL AND a.state='granted' AND a.desired_version=a.applied_version"),
        [actor.tenant, actor.site, existing.id]);
        if (Number(count?.n) < 1) throw new KnowledgeError("last_admin", "Keep at least one admitted, enabled plant administrator.", 409);
      }
      const memberId = id ?? randomUUID();
      if (existing) {
        await tx.run(statement("UPDATE plant_members SET role=?,engineer=?,assets=?,parts=?,enabled=?,version=version+1 WHERE id=?",
          "UPDATE plant_members SET role=$1,engineer=$2,assets=$3,parts=$4,enabled=$5,version=version+1 WHERE id=$6"),
        [String(body.role), body.engineer ? 1 : 0, JSON.stringify(assets), JSON.stringify(parts), enabled ? 1 : 0, memberId]);
        if (existing.subject) await tx.run(statement("DELETE FROM cloud_sessions WHERE subject=?", "DELETE FROM cloud_sessions WHERE subject=$1"), [existing.subject]);
      } else {
        const inserted = await tx.run(statement(
          "INSERT INTO plant_members(id,tenant,site,email,role,engineer,enabled,assets,parts,version,created_at) VALUES(?,?,?,?,?,?,1,?,?,1,?) ON CONFLICT(tenant,site,email) DO NOTHING",
          "INSERT INTO plant_members(id,tenant,site,email,role,engineer,enabled,assets,parts,version,created_at) VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,1,$9) ON CONFLICT(tenant,site,email) DO NOTHING"),
        [memberId, actor.tenant, actor.site, email!, String(body.role), body.engineer ? 1 : 0, JSON.stringify(assets), JSON.stringify(parts), Date.now() / 1000]);
        if (inserted.changes !== 1) throw new KnowledgeError("conflict", "This email already has a plant membership.", 409);
        if (this.prototype) await tx.run(statement("UPDATE plant_members SET issuer=?,subject=? WHERE id=?",
          "UPDATE plant_members SET issuer=$1,subject=$2 WHERE id=$3"), ["urn:chaukas:prototype", `prototype:${memberId}`, memberId]);
      }
      const admissionPending = !this.prototype && (!existing || !!existing.enabled !== enabled);
      if (admissionPending) await queueAdmission(tx, existing?.email ?? email!);
      await new Audit(tx).log(randomUUID(), "plant_membership_changed", { actor: actor.subject, member: memberId,
        tenant: actor.tenant, site: actor.site, role: body.role, enabled, assets, parts });
      return { id: memberId, admissionPending };
    });
  }
  async retryAdmission(identity: PlantIdentity, id: string): Promise<void> {
    if (this.prototype) throw new KnowledgeError("admission_not_required", this.admissionNotice, 409);
    await this.db.transaction(async tx => {
      await lockPlant(tx, this.tenant, this.site);
      const actor = await this.require(identity, "people:manage", tx);
      const row = await tx.get<Member>(statement("SELECT * FROM plant_members WHERE id=?", "SELECT * FROM plant_members WHERE id=$1"), [id]);
      if (!row || row.tenant !== actor.tenant || row.site !== actor.site) throw denied();
      await queueAdmission(tx, row.email);
      await new Audit(tx).log(randomUUID(), "plant_admission_retry", { actor: actor.subject, member: id, tenant: actor.tenant, site: actor.site });
    });
  }
  async recordAdmissionDispatch(id: string, error: "admission_job_unavailable" | null): Promise<void> {
    await this.db.run(statement(
      "UPDATE plant_admissions SET dispatch_error=? WHERE email IN (SELECT email FROM plant_members WHERE id=? AND tenant=? AND site=?)",
      "UPDATE plant_admissions SET dispatch_error=$1 WHERE email IN (SELECT email FROM plant_members WHERE id=$2 AND tenant=$3 AND site=$4)"),
    [error, id, this.tenant, this.site]);
  }
}

export async function bootstrapPlant(db: Storage, raw: string): Promise<void> {
  if (raw.length > 32_000) throw new KnowledgeError("invalid_request", "Bootstrap manifest is too large.");
  const body = JSON.parse(raw) as Record<string, unknown>;
  if (!body || Object.keys(body).some(key => !["version", "tenant", "site", "assets", "parts", "groups", "adminEmail"].includes(key))
    || body.version !== 1 || [body.tenant, body.site].some(v => typeof v !== "string" || !v || v !== v.trim() || v.length > 100)) {
    throw new KnowledgeError("invalid_request", "Supply a versioned operator plant bootstrap.");
  }

  const assets = list(body.assets), parts = list(body.parts), groups = list(body.groups), email = plantEmail(body.adminEmail);
  await db.transaction(async tx => {
    for (const [ids, table] of [[assets, "machines"], [parts, "parts"]] as const) {
      for (const id of ids) {
        if (!await tx.get(statement(`SELECT id FROM ${table} WHERE id=?`, `SELECT id FROM ${table} WHERE id=$1`), [id])) {
          throw new KnowledgeError("invalid_scope", "Import the selected plant registry before bootstrapping its scope.");
        }
      }
    }
    const tenant = String(body.tenant), site = String(body.site);
    const existing = await tx.get(statement("SELECT tenant FROM plant_access WHERE tenant=? AND site=?",
      "SELECT tenant FROM plant_access WHERE tenant=$1 AND site=$2"), [tenant, site]);
    if (existing) throw new KnowledgeError("conflict", "Plant already bootstrapped; operator review is required for ceiling changes.", 409);
    const policy = await tx.get<{ version: string }>(statement("SELECT version FROM cloud_policy WHERE singleton=1", "SELECT version FROM cloud_policy WHERE singleton=1"));
    if (!policy || !/^[a-f0-9]{64}$/.test(policy.version)) throw new KnowledgeError("invalid_request", "Install and review the root cloud policy before plant bootstrap.");
    await tx.run(statement("INSERT INTO plant_access(tenant,site,assets,parts,groups_json,policy_version) VALUES(?,?,?,?,?,?)",
      "INSERT INTO plant_access(tenant,site,assets,parts,groups_json,policy_version) VALUES($1,$2,$3,$4,$5,$6)"),
    [tenant, site, JSON.stringify(assets), JSON.stringify(parts), JSON.stringify(groups), policy.version]);
    await tx.run(statement("INSERT INTO plant_guard(tenant,site) VALUES(?,?)", "INSERT INTO plant_guard(tenant,site) VALUES($1,$2)"), [tenant, site]);
    await tx.run(statement(
      "INSERT INTO plant_members(id,tenant,site,email,role,engineer,assets,parts,created_at) VALUES(?,?,?,?,'admin',0,?,?,?)",
      "INSERT INTO plant_members(id,tenant,site,email,role,engineer,assets,parts,created_at) VALUES($1,$2,$3,$4,'admin',0,$5,$6,$7)"),
    [randomUUID(), tenant, site, email, JSON.stringify(assets), JSON.stringify(parts), Date.now() / 1000]);
    await queueAdmission(tx, email);
    await new Audit(tx).log(randomUUID(), "plant_bootstrapped", { tenant, site, adminEmail: email, assets, parts });
  });
}

export async function checkPlantDeployment(db: Storage, cfg: Config): Promise<void> {
  const anyPlant = await db.get(statement("SELECT tenant FROM plant_access LIMIT 1", "SELECT tenant FROM plant_access LIMIT 1"));
  if (anyPlant && !cfg.plantDemoEnabled) throw new Error("Bootstrapped plant membership cannot be bypassed by disabling PLANT_DEMO_ENABLED. Use a membership-aware recovery.");
  if (cfg.plantDemoEnabled && !await db.get(statement(
    "SELECT a.tenant FROM plant_access a JOIN cloud_policy p ON p.singleton=1 AND p.version=a.policy_version WHERE a.tenant=? AND a.site=?",
    "SELECT a.tenant FROM plant_access a JOIN cloud_policy p ON p.singleton=1 AND p.version=a.policy_version WHERE a.tenant=$1 AND a.site=$2"),
  [cfg.plantTenant, cfg.plantSite])) throw new Error("Bootstrap this exact plant against the reviewed root policy before enabling the demo.");
  if (cfg.cloudAuthMode === "prototype") {
    const foreign = await db.get(statement(
      "SELECT tenant FROM plant_access WHERE tenant<>? OR site<>? LIMIT 1",
      "SELECT tenant FROM plant_access WHERE tenant<>$1 OR site<>$2 LIMIT 1"), [cfg.plantTenant, cfg.plantSite]);
    const realMembers = await db.get(statement(
      "SELECT id FROM plant_members WHERE tenant<>? OR site<>? OR email NOT LIKE '%@plant.example' OR (issuer IS NOT NULL AND issuer<>'urn:chaukas:prototype') LIMIT 1",
      "SELECT id FROM plant_members WHERE tenant<>$1 OR site<>$2 OR email NOT LIKE '%@plant.example' OR (issuer IS NOT NULL AND issuer<>'urn:chaukas:prototype') LIMIT 1"),
    [cfg.plantTenant, cfg.plantSite]);
    if (foreign || realMembers) throw new Error("Public aliases cannot run against a database containing another plant or real account memberships.");
  }
}

export async function initialisePrototypeAliases(db: Storage, cfg: Config): Promise<void> {
  if (cfg.cloudAuthMode !== "prototype") throw new Error("Prototype alias initialisation requires explicit prototype authentication.");
  await checkPlantDeployment(db, cfg);
  await db.transaction(async tx => {
    await tx.run(statement("SELECT 1", "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"));
    await lockPlant(tx, cfg.plantTenant, cfg.plantSite);
    await checkPlantDeployment(tx, cfg);
    const ceiling = await tx.get<Ceiling>(statement("SELECT * FROM plant_access WHERE tenant=? AND site=?",
      "SELECT * FROM plant_access WHERE tenant=$1 AND site=$2"), [cfg.plantTenant, cfg.plantSite]);
    if (!ceiling) throw denied();
    for (const role of ["worker", "engineer", "admin"] as const) {
      const id = randomUUID(), email = `${role}@plant.example`;
      await tx.run(statement(
        "INSERT INTO plant_members(id,tenant,site,email,role,engineer,enabled,assets,parts,created_at) VALUES(?,?,?,?,?,?,1,?,?,?) ON CONFLICT(tenant,site,email) DO NOTHING",
        "INSERT INTO plant_members(id,tenant,site,email,role,engineer,enabled,assets,parts,created_at) VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,$9) ON CONFLICT(tenant,site,email) DO NOTHING"),
      [id, cfg.plantTenant, cfg.plantSite, email, role, role === "admin" ? 1 : 0, ceiling.assets, ceiling.parts, Date.now() / 1000]);
      const row = await tx.get<Member>(statement("SELECT * FROM plant_members WHERE tenant=? AND site=? AND email=?",
        "SELECT * FROM plant_members WHERE tenant=$1 AND site=$2 AND email=$3"), [cfg.plantTenant, cfg.plantSite, email]);
      if (!row) throw denied();
      if (row.issuer === null && row.subject === null) {
        await tx.run(statement("UPDATE plant_members SET issuer=?,subject=?,engineer=? WHERE id=?",
          "UPDATE plant_members SET issuer=$1,subject=$2,engineer=$3 WHERE id=$4"),
        ["urn:chaukas:prototype", `prototype:${row.id}`, role === "admin" ? 1 : row.engineer, row.id]);
        await new Audit(tx).log(randomUUID(), "prototype_alias_initialised", { member: row.id, tenant: row.tenant, site: row.site, alias: email });
      }
    }
  });
}
