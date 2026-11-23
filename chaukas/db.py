"""SQLite storage. In the prototype SQLite IS the plant system (a mock CMMS) behind a thin interface,
so a real CMMS connector can replace it later without touching the pipeline."""
import sqlite3

SCHEMA = """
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
"""


def connect(path: str = ":memory:") -> sqlite3.Connection:
    conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
    conn.row_factory = sqlite3.Row
    # LATENCY: WAL + relaxed fsync keep local writes in the sub-millisecond range for a prototype.
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(SCHEMA)
    conn.execute("INSERT OR IGNORE INTO meta(key,value) VALUES('data_version','1')")
    return conn


def data_version(conn: sqlite3.Connection) -> str:
    row = conn.execute("SELECT value FROM meta WHERE key='data_version'").fetchone()
    return row["value"] if row else "1"


def bump_data_version(conn: sqlite3.Connection) -> str:
    v = str(int(data_version(conn)) + 1)
    conn.execute("UPDATE meta SET value=? WHERE key='data_version'", (v,))
    return v
