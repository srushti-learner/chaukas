import type http from "node:http";
import type { Db } from "./db.js";
import { KnowledgeError, type PlantIdentity } from "./knowledge.js";

export const isLoopbackHost = (host: string): boolean => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);

export function checkLocalRequest(req: http.IncomingMessage): void {
  const remote = req.socket.remoteAddress;
  const host = req.headers.host;
  let address: URL | undefined;
  try { if (host) address = new URL(`http://${host}`); } catch { /* rejected below */ }
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote ?? "")
    || !address || !isLoopbackHost(address.hostname) || address.pathname !== "/" || address.username || address.password || address.search || address.hash
    || req.headers["sec-fetch-site"] === "cross-site") {
    throw new KnowledgeError("local_access_denied", "Chaukas is available only on this computer. Use its localhost address.", 403);
  }
  if ((req.headers.origin && req.headers.origin !== address.origin)
    || (!["GET", "HEAD"].includes(req.method ?? "") && !req.headers.origin)) {
    throw new KnowledgeError("local_access_denied", "This request must originate from the Chaukas localhost page.", 403);
  }
}

export class LocalPlant {
  constructor(private conn: Db, readonly tenant: string, readonly site: string) {
    if (![tenant, site].every(value => typeof value === "string" && !!value.trim() && value.length <= 500)) {
      throw new KnowledgeError("invalid_config", "PLANT_TENANT and PLANT_SITE must be nonempty plant identifiers.");
    }
    conn.exec("CREATE TABLE IF NOT EXISTS local_plant_scope(id INTEGER PRIMARY KEY CHECK(id=1),tenant TEXT NOT NULL,site TEXT NOT NULL)");
    const scope = conn.prepare("SELECT tenant,site FROM local_plant_scope WHERE id=1").get();
    if (scope && (scope.tenant !== tenant || scope.site !== site)) {
      throw new KnowledgeError("invalid_config", "This database belongs to a different plant. Use its configured plant identifiers or a separate database.");
    }
    for (const table of ["knowledge_assets", "knowledge_documents"]) {
      if (conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
        && conn.prepare(`SELECT tenant FROM ${table} WHERE tenant<>? OR site<>? LIMIT 1`).get(tenant, site)) {
        throw new KnowledgeError("invalid_config", "Existing document metadata belongs to another plant. Configure PLANT_TENANT and PLANT_SITE to match.");
      }
    }
    conn.prepare("INSERT OR IGNORE INTO local_plant_scope VALUES(1,?,?)").run(tenant, site);
  }

  /** With no person given, the implicit local operator (CHAUKAS_AUTH=local), who has engineer rights. */
  identity(person?: { id?: number; name: string; role: "technician" | "engineer" }): PlantIdentity {
    const engineer = !person || person.role === "engineer";
    return { subject: person?.id !== undefined ? `user:${person.id}` : "local-operator", user: person?.name ?? "Local operator",
      tenant: this.tenant, site: this.site,
      groups: engineer ? ["technicians", "engineers"] : ["technicians"], role: engineer ? "engineer" : "reader",
      assets: this.conn.prepare("SELECT id FROM machines ORDER BY id").all().map(row => String(row.id)) };
  }

  context() {
    const { tenant, site, groups, assets } = this.identity();
    return { tenant, site, groups, assets };
  }
}
