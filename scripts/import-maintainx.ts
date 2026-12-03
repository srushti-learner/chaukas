import { configFromEnv } from "../src/config.js";
import { cloudMaintainXKey } from "../src/cloudMaintainx.js";
import { CmmsError, MaintainXClient } from "../src/maintainx.js";
import { importMaintainXSelection, parseMaintainXImport } from "../src/maintainxImport.js";
import { connectPostgres } from "../src/postgres.js";

try {
  if (!process.env.CLOUD_RUN_JOB || process.env.CHAUKAS_MAINTAINX_IMPORT !== "apply") throw new CmmsError("operator_job_required");
  const cfg = configFromEnv(), raw = process.env.MAINTAINX_IMPORT_JSON ?? "";
  parseMaintainXImport(raw, cfg);
  const key = await cloudMaintainXKey(cfg);
  const db = await connectPostgres({ instanceConnectionName: cfg.cloudSqlInstance,
    database: cfg.postgresDatabase, iamUser: cfg.postgresUser, max: 1 });
  try {
    const client = new MaintainXClient({ apiKey: key, organizationId: cfg.maintainxOrganizationId,
      readOnly: true, timeoutMs: 5000, signal: AbortSignal.timeout(60000) });
    console.log(JSON.stringify(await importMaintainXSelection(db, client, cfg, raw)));
  } finally { await db.close(); }
} catch (error) {
  console.error(error instanceof CmmsError ? error.message : "MaintainX selected import failed; no vendor mutation is permitted.");
  process.exitCode = 1;
}
