import type { Db } from "./db.js";

export type SqlValue = string | number | bigint | Uint8Array | null;
export interface Statement { sqlite: string; postgres: string }
export interface RunResult { changes: number; lastInsertRowid?: number | bigint }
export interface Storage {
  readonly dialect: "sqlite" | "postgres";
  all<T = Record<string, unknown>>(sql: Statement, params?: readonly SqlValue[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: Statement, params?: readonly SqlValue[]): Promise<T | undefined>;
  run(sql: Statement, params?: readonly SqlValue[]): Promise<RunResult>;
  transaction<T>(work: (tx: Storage) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const adapters = new WeakMap<Db, Storage>();
class SQLiteStorage implements Storage {
  readonly dialect = "sqlite" as const;
  private queue: Promise<void> = Promise.resolve();
  constructor(private db: Db, private inTransaction = false) {}
  private async exclusive<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.inTransaction) return work();
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  }
  all<T = Record<string, unknown>>(sql: Statement, params: readonly SqlValue[] = []): Promise<T[]> {
    return this.exclusive(() => this.db.prepare(sql.sqlite).all(...params) as T[]);
  }
  async get<T = Record<string, unknown>>(sql: Statement, params: readonly SqlValue[] = []): Promise<T | undefined> {
    return (await this.all<T>(sql, params))[0];
  }
  run(sql: Statement, params: readonly SqlValue[] = []): Promise<RunResult> {
    return this.exclusive(() => {
      const result = this.db.prepare(sql.sqlite).run(...params);
      return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
    });
  }
  transaction<T>(work: (tx: Storage) => Promise<T>): Promise<T> {
    if (this.inTransaction) return Promise.reject(new Error("Nested transactions are not supported"));
    return this.exclusive(async () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = await work(new SQLiteStorage(this.db, true));
        this.db.exec("COMMIT");
        return result;
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    });
  }
  close(): Promise<void> { return this.exclusive(() => { this.db.close(); }); }
}
export function asStorage(input: Db | Storage): Storage {
  if ("dialect" in input) return input;
  let adapter = adapters.get(input);
  if (!adapter) { adapter = new SQLiteStorage(input); adapters.set(input, adapter); }
  return adapter;
}
export async function readDataVersion(db: Storage): Promise<string> {
  const row = await db.get<{ value: string }>({
    sqlite: "SELECT value FROM meta WHERE key='data_version'",
    postgres: "SELECT value FROM meta WHERE key='data_version'",
  });
  if (!row || typeof row.value !== "string" || !/^[1-9]\d*$/.test(row.value)) throw new Error("Missing or invalid storage data version");
  return row.value;
}
export async function bumpStorageVersion(db: Storage): Promise<string> {
  const row = await db.get<{ value: string }>({
    sqlite: "UPDATE meta SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='data_version' RETURNING value",
    postgres: "UPDATE meta SET value=((value::bigint)+1)::text WHERE key='data_version' RETURNING value",
  });
  if (!row) throw new Error("Missing storage data version");
  return row.value;
}

/** Claims are never leased: an ambiguous dispatch remains blocked until read-only reconciliation. */
export async function claimResources(tx: Storage, owner: string, resources: readonly string[]): Promise<boolean> {
  for (const resource of [...new Set(resources)].sort()) {
    const result = await tx.run({
      sqlite: "INSERT INTO cmms_resource_claims(resource,owner) VALUES(?,?) ON CONFLICT(resource) DO NOTHING",
      postgres: "INSERT INTO cmms_resource_claims(resource,owner) VALUES($1,$2) ON CONFLICT(resource) DO NOTHING",
    }, [resource, owner]);
    if (!result.changes) return false;
  }
  return true;
}
export async function releaseResources(db: Storage, owner: string): Promise<void> {
  await db.run({
    sqlite: "DELETE FROM cmms_resource_claims WHERE owner=?",
    postgres: "DELETE FROM cmms_resource_claims WHERE owner=$1",
  }, [owner]);
}
