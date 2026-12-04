import { Connector, AuthTypes, IpAddressTypes, type ConnectorOptions } from "@google-cloud/cloud-sql-connector";
import pg from "pg";
import { admissionOptionsFromEnv, AdmissionError, createAdmissionRuntimeAuth, reconcilePlantAdmissions } from "../src/plantAdmission.js";
import type { SqlValue, Statement, Storage } from "../src/storage.js";

/** Deliberately separate from application bootstrap/schema migrations. */
function jobStorage(pool: pg.Pool, signal: AbortSignal, client?: pg.PoolClient): Storage {
  const query = async (statement: Statement, params: readonly SqlValue[] = []) => {
    if (signal.aborted) throw new AdmissionError("admission_deadline");
    try { return await (client ?? pool).query(statement.postgres, [...params]); }
    catch { throw new AdmissionError("storage_unavailable"); }
  };
  const storage: Storage = {
    dialect: "postgres",
    async all<T>(statement: Statement, params: readonly SqlValue[] = []) { return (await query(statement, params)).rows as T[]; },
    async get<T>(statement: Statement, params: readonly SqlValue[] = []) { return (await storage.all<T>(statement, params))[0]; },
    async run(statement: Statement, params: readonly SqlValue[] = []) { return { changes: (await query(statement, params)).rowCount ?? 0 }; },
    async transaction<T>(work: (tx: Storage) => Promise<T>) {
      if (client) throw new AdmissionError("storage_unavailable");
      const acquired = await pool.connect();
      try {
        await acquired.query("BEGIN");
        const result = await work(jobStorage(pool, signal, acquired));
        if (signal.aborted) throw new AdmissionError("admission_deadline");
        await acquired.query("COMMIT");
        return result;
      } catch (error) {
        await acquired.query("ROLLBACK");
        throw error;
      } finally { acquired.release(); }
    },
    async close() { await pool.end(); },
  };
  return storage;
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    listener = () => reject(new AdmissionError("admission_deadline"));
    signal.addEventListener("abort", listener, { once: true });
    if (signal.aborted) listener();
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener("abort", listener); }
}

try {
  if (process.env.CLOUD_RUN_JOB !== "chaukas-pilot-admission" || process.env.CHAUKAS_ADMISSION_RECONCILE !== "apply") {
    throw new AdmissionError("admission_configuration");
  }
  const options = admissionOptionsFromEnv();
  const instance = process.env.CLOUD_SQL_INSTANCE ?? "";
  if (!new RegExp(`^${options.projectId}:${options.region}:[a-z][a-z0-9-]*$`).test(instance)
    || !process.env.PGDATABASE || !process.env.PGUSER) {
    throw new AdmissionError("admission_configuration");
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]);
  process.once("SIGTERM", cancel);
  process.once("SIGINT", cancel);
  // The connector's nested gaxios has nominal private fields; AuthClient's public
  // request/token interface is shared with the installed runtime auth library.
  const auth = createAdmissionRuntimeAuth(signal) as unknown as NonNullable<ConnectorOptions["auth"]>;
  const connector = new Connector({ auth,
    sqlAdminAPIEndpoint: "https://sqladmin.googleapis.com/", universeDomain: "googleapis.com" });
  let db: Storage | undefined;
  try {
    const connection = await untilAborted(connector.getOptions({
      instanceConnectionName: instance, authType: AuthTypes.IAM, ipType: IpAddressTypes.PUBLIC,
    }), signal);
    db = jobStorage(new pg.Pool({ ...connection, user: process.env.PGUSER, database: process.env.PGDATABASE,
      max: 1, connectionTimeoutMillis: 5000, idleTimeoutMillis: 5000,
      password: () => "", ssl: false,
      options: "-c search_path=chaukas -c statement_timeout=5000 -c idle_in_transaction_session_timeout=45000 -c lock_timeout=5000",
    }), signal);
    const result = await reconcilePlantAdmissions(db, { ...options, signal });
    console.log(JSON.stringify(result));
    if (result.errors) process.exitCode = 1;
  } finally {
    connector.close();
    if (db) await db.close();
    process.removeListener("SIGTERM", cancel);
    process.removeListener("SIGINT", cancel);
  }
} catch (error) {
  console.error(error instanceof AdmissionError ? error.code : "admission_job_failed");
  process.exitCode = 1;
}
