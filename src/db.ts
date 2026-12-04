/**
 * SQLite storage (Node's built-in node:sqlite, no native build step). In the prototype SQLite IS the plant
 * system (a mock CMMS). In MaintainX mode it retains the approved identity index, local audit and durable
 * submission ledger; operational reads/writes go through the asynchronous connector.
 */
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS machines(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, line TEXT, type TEXT);
CREATE TABLE IF NOT EXISTS parts(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, spec TEXT, stock INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS aliases(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,            -- 'machine' | 'part'
  record_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  lang TEXT DEFAULT '',
  source TEXT DEFAULT 'seed',    -- seed | drafted | learned
  speaker TEXT DEFAULT '',       -- '' = plant-wide
  status TEXT DEFAULT 'approved' -- approved | pending
);
CREATE TABLE IF NOT EXISTS work_orders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT NOT NULL, issue TEXT,
  status TEXT NOT NULL DEFAULT 'open', idem_key TEXT UNIQUE, created_at REAL, created_by TEXT);
CREATE TABLE IF NOT EXISTS part_requests(
  id INTEGER PRIMARY KEY AUTOINCREMENT, part_id TEXT NOT NULL, qty INTEGER NOT NULL,
  machine_id TEXT, status TEXT NOT NULL DEFAULT 'open', idem_key TEXT UNIQUE,
  work_order_id INTEGER, created_at REAL, created_by TEXT);
CREATE TABLE IF NOT EXISTS approvals(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', idem_key TEXT UNIQUE, created_at REAL, requested_by TEXT);
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, turn_id TEXT, kind TEXT NOT NULL, payload TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS ix_aliases_kind ON aliases(kind, status);
CREATE INDEX IF NOT EXISTS ix_wo_machine ON work_orders(machine_id, status);
CREATE INDEX IF NOT EXISTS ix_pr_part ON part_requests(part_id, machine_id, status);
CREATE TABLE IF NOT EXISTS voice_conversations(
  id TEXT PRIMARY KEY,app_session TEXT NOT NULL,subject TEXT NOT NULL,tenant TEXT NOT NULL,site TEXT NOT NULL,
  scope TEXT NOT NULL,owner TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','paused','ended')),
  memory TEXT NOT NULL,submission TEXT,created_at REAL NOT NULL,updated_at REAL NOT NULL,expires_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS voice_conversations_expiry ON voice_conversations(expires_at);
`;

export function connect(path = ":memory:"): Db {
  const conn = new DatabaseSync(path);
  // LATENCY: WAL + relaxed fsync keep local writes in the sub-millisecond range for a prototype.
  conn.exec("PRAGMA journal_mode=WAL");
  conn.exec("PRAGMA synchronous=NORMAL");
  conn.exec(SCHEMA);
  conn.exec("INSERT OR IGNORE INTO meta(key,value) VALUES('data_version','1')");
  return conn;
}

export function count(conn: Db, table: string): number {
  return Number((conn.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c);
}

export function dataVersion(conn: Db): string {
  const row = conn.prepare("SELECT value FROM meta WHERE key='data_version'").get() as { value: string } | undefined;
  return row ? row.value : "1";
}

export function bumpDataVersion(conn: Db): string {
  const v = String(Number(dataVersion(conn)) + 1);
  conn.prepare("UPDATE meta SET value=? WHERE key='data_version'").run(v);
  return v;
}
