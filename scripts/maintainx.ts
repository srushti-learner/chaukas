import { existsSync } from "node:fs";
import { connect } from "../src/db.js";
import { configFromEnv } from "../src/config.js";
import { CmmsError, MaintainXClient, MaintainXExecutor, syncMaintainX } from "../src/maintainx.js";

process.umask(0o077);
for (const file of ["secrets.env", ".env"]) if (existsSync(file)) process.loadEnvFile(file);
const command = process.argv[2] ?? "inspect";
try {
  const rawOrg = process.env.MAINTAINX_ORGANIZATION_ID;
  const client = new MaintainXClient({ apiKey: process.env.MAINTAINX_API_KEY ?? "",
    ...(rawOrg ? { organizationId: Number(rawOrg) } : {}) });
  if (command === "inspect") {
    const organizations = await client.list("/organizations", "organizations");
    const locations = await client.list("/locations", "locations");
    console.log(JSON.stringify({ organizations: organizations.map((x) => ({ id: x.id, name: x.name })),
      locations: locations.map((x) => ({
      id: x.id, name: x.name, organizationId: x.organizationId,
    })) }, null, 2));
    console.log("Read-only access verified. Select only the authorised demo organisation and location before sync.");
  } else {
    const cfg = configFromEnv();
    if (cfg.cmmsProvider !== "maintainx" || cfg.dbPath === ":memory:") {
      throw new CmmsError("configure_maintainx_with_persistent_database");
    }
    const conn = connect(cfg.dbPath);
    try {
      if (command === "sync") {
        console.log(await syncMaintainX(conn, client, cfg.maintainxOrganizationId, cfg.maintainxLocationId,
          process.argv.includes("--parts")));
      } else if ((command === "reconcile" || command === "reconcile-operation") && process.argv[3]) {
        const executor = new MaintainXExecutor(conn, client, cfg.maintainxOrganizationId, cfg.maintainxLocationId);
        console.log(command === "reconcile-operation" ? await executor.reconcileOperation(process.argv[3]) : await executor.reconcile(process.argv[3]));
      } else throw new CmmsError("use_inspect_sync_reconcile_or_reconcile_operation");
    } finally { conn.close(); }
  }
} catch (error) {
  console.error(error instanceof CmmsError ? error.message : "MaintainX command failed. Check local configuration and database.");
  process.exitCode = 1;
}
