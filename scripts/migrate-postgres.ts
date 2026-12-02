import { connectPostgres, migratePostgres } from "../src/postgres.js";
import { grantRuntimeAccess } from "../src/storage/grants.js";
import { installCloudPolicy } from "../src/storage/cloudPolicy.js";

if (process.env.CHAUKAS_MIGRATION !== "apply" || !process.env.CLOUD_RUN_JOB) {
  throw new Error("Run migrations explicitly in a separately permissioned Cloud Run job with CHAUKAS_MIGRATION=apply.");
}
if (["DATABASE_URL", "PGHOST", "PGPORT", "PGPASSWORD", "PGSSLMODE", "PGSERVICE", "PGPASSFILE",
  "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"].some(name => process.env[name])) {
  throw new Error("Migration requires attached IAM identity and the Cloud SQL connector, not credential/transport overrides.");
}
const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
};
const db = await connectPostgres({
  instanceConnectionName: required("CLOUD_SQL_INSTANCE"),
  database: required("PGDATABASE"),
  iamUser: required("PGUSER"),
  max: 1,
  migrate: true,
});
try {
  await migratePostgres(db);
  await grantRuntimeAccess(db, required("RUNTIME_IAM_USER"));
  if (process.env.CHAUKAS_POLICY_ACTION || process.env.CLOUD_IDENTITY_POLICY) {
    if (process.env.CHAUKAS_POLICY_ACTION !== "apply") throw new Error("Policy changes require CHAUKAS_POLICY_ACTION=apply.");
    const version = await installCloudPolicy(db, required("CLOUD_IDENTITY_POLICY"), required("CLOUD_IDENTITY_POLICY_EXPECTED_VERSION"));
    console.log(`Shared identity policy installed at version ${version}.`);
  }
  console.log("Schema migrations and restricted runtime grants applied.");
} finally {
  await db.close();
}
