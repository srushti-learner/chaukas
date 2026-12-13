import { Connector, AuthTypes, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import pg from "pg";
import type { Storage, Statement, SqlValue, RunResult } from "./storage.js";
import { migrations } from "./storage/migrations.js";

class PostgresStorage implements Storage {
  readonly dialect = "postgres" as const;
  constructor(private pool: pg.Pool, private client?: pg.PoolClient, private cleanup?: () => void) {}
  async all<T = Record<string, unknown>>(sql: Statement, params: readonly SqlValue[] = []): Promise<T[]> {
    const result = await (this.client ?? this.pool).query(sql.postgres, [...params]);
    return result.rows as T[];
  }
  async get<T = Record<string, unknown>>(sql: Statement, params: readonly SqlValue[] = []): Promise<T | undefined> {
    return (await this.all<T>(sql, params))[0];
  }
  async run(sql: Statement, params: readonly SqlValue[] = []): Promise<RunResult> {
    const result = await (this.client ?? this.pool).query(sql.postgres, [...params]);
    return { changes: result.rowCount ?? 0 };
  }
  async transaction<T>(work: (tx: Storage) => Promise<T>): Promise<T> {
    if (this.client) throw new Error("Nested transactions are not supported");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const result = await work(new PostgresStorage(this.pool, client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  async close(): Promise<void> {
    if (this.client) throw new Error("Cannot close a transaction");
    try { await this.pool.end(); } finally { this.cleanup?.(); }
  }
}
export interface PostgresOptions {
  instanceConnectionName: string;
  database: string;
  iamUser: string;
  max?: number;
  migrate?: boolean;
}
export async function connectPostgres(options: PostgresOptions): Promise<Storage> {
  if (!/^[a-z][a-z0-9-]*:[a-z0-9-]+:[a-z][a-z0-9-]*$/.test(options.instanceConnectionName)
    || !options.database || !options.iamUser) throw new Error("Invalid Cloud SQL IAM configuration");
  const connector = new Connector();
  try {
    const connection = await connector.getOptions({
      instanceConnectionName: options.instanceConnectionName, authType: AuthTypes.IAM, ipType: IpAddressTypes.PUBLIC,
    });
    const pool = new pg.Pool({ ...connection, user: options.iamUser, database: options.database,
      max: options.max ?? 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
      // Connector owns TLS/IAM; never consult PGPASSWORD, PGSSLMODE or a .pgpass file.
      password: () => "", ssl: false,
      options: "-c search_path=chaukas -c statement_timeout=15000 -c idle_in_transaction_session_timeout=15000 -c lock_timeout=10000",
      // A connection silently dropped by NAT/firewall otherwise hangs until the OS TCP timeout; fail fast instead.
      keepAlive: true, keepAliveInitialDelayMillis: 10000, query_timeout: 20000 });
    // An idle client dropped by the network must not crash the process; pg discards it and reconnects on demand.
    pool.on("error", error => console.error(`[chaukas] idle database connection dropped: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
    const storage = new PostgresStorage(pool, undefined, () => connector.close());
    try { if (!options.migrate) await checkPostgresSchema(storage); } catch (error) { await storage.close(); throw error; }
    return storage;
  } catch (error) { connector.close(); throw error; }
}
/** Integration runners only; production never accepts a database URL or password. */
export function connectLoopbackPostgres(url: string): Storage {
  const parsed = new URL(url);
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname)
    || parsed.search || parsed.hash) throw new Error("Integration PostgreSQL must be explicit loopback");
  return new PostgresStorage(new pg.Pool({ connectionString: url, max: 5,
    options: "-c search_path=chaukas -c statement_timeout=15000 -c idle_in_transaction_session_timeout=15000 -c lock_timeout=10000" }));
}
export async function checkPostgresSchema(storage: Storage): Promise<void> {
  const rows = await storage.all<{ version: number; checksum: string }>({
    sqlite: "SELECT version,checksum FROM schema_migrations ORDER BY version",
    postgres: "SELECT version,checksum FROM schema_migrations ORDER BY version",
  });
  if (rows.length !== migrations.length || migrations.some((m, i) => rows[i]?.version !== m.version || rows[i]?.checksum !== m.checksum)) {
    throw new Error("Database migration required or migration checksum mismatch");
  }
}
export async function migratePostgres(storage: Storage): Promise<void> {
  if (storage.dialect !== "postgres") throw new Error("PostgreSQL storage required");
  await storage.transaction(async tx => {
    await tx.run({ sqlite: "", postgres: "SET TRANSACTION ISOLATION LEVEL READ COMMITTED" });
    await tx.run({ sqlite: "", postgres: "SELECT pg_advisory_xact_lock(682352234)" });
    await tx.run({ sqlite: "", postgres: "CREATE SCHEMA IF NOT EXISTS chaukas" });
    await tx.run({ sqlite: "", postgres: "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL)" });
    const applied = await tx.all<{ version: number; checksum: string }>({ sqlite: "", postgres: "SELECT version,checksum FROM schema_migrations ORDER BY version" });
    for (const row of applied) {
      if (!migrations.some(m => m.version === row.version && m.checksum === row.checksum)) throw new Error("Migration checksum mismatch");
    }
    for (const migration of migrations) {
      if (applied.some(m => m.version === migration.version)) continue;
      await tx.run({ sqlite: "", postgres: migration.sql });
      await tx.run({ sqlite: "", postgres: "INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)" },
        [migration.version, migration.checksum]);
    }
  });
}
