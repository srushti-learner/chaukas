/**
 * Local roster: named technician and engineer accounts, each with a PIN, and the browser sessions they hold.
 *
 * Technicians use voice and chat. Engineers additionally upload and remove documents, decide approvals,
 * handle tickets and manage the roster. The server is loopback-only (src/localPlant.ts), so the roster
 * separates the people sharing this computer; it is not internet-facing account security.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import type { Db } from "../db.js";
import { AdminError } from "./http.js";

export type Role = "technician" | "engineer";
export const ROLES: readonly Role[] = ["technician", "engineer"];

export interface RosterUser {
  id: number;
  name: string;
  role: Role;
  active: boolean;
  created_at: number;
}

export const SESSION_COOKIE = "chaukas_session";
export const SESSION_TTL_S = 12 * 3600;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 5 * 60_000;

export class RosterError extends AdminError {
  constructor(code: string, message: string, httpStatus = 400) {
    super(code, message, httpStatus);
    this.name = "RosterError";
  }
}

const now = () => Date.now() / 1000;
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

function hashPin(pin: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${scryptSync(pin, salt, 32).toString("hex")}`;
}

function pinMatches(pin: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = scryptSync(pin, Buffer.from(salt, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

export function validName(value: unknown): string {
  if (typeof value !== "string") throw new RosterError("invalid_request", "Supply a name.");
  const name = value.trim().replace(/\s+/g, " ");
  if (!name || name.length > 80 || /[\u0000-\u001f]/.test(name)) throw new RosterError("invalid_request", "A name is 1 to 80 printable characters.");
  return name;
}

export function validPin(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4,12}$/.test(value)) throw new RosterError("invalid_request", "A PIN is 4 to 12 digits.");
  return value;
}

export function validRole(value: unknown): Role {
  if (!ROLES.includes(value as Role)) throw new RosterError("invalid_request", "Role must be technician or engineer.");
  return value as Role;
}

export function sessionToken(req: http.IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === SESSION_COOKIE && rest.length) return rest.join("=");
  }
  return undefined;
}

export function sessionCookie(token: string | null): string {
  return token === null
    ? `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
    : `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_S}`;
}

type Row = Record<string, unknown>;
const toUser = (row: Row): RosterUser => ({
  id: Number(row.id), name: String(row.name), role: row.role as Role, active: Number(row.active) === 1, created_at: Number(row.created_at),
});

export class Roster {
  private failures = new Map<string, { count: number; until: number }>();

  constructor(private conn: Db) {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS users(
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        role TEXT NOT NULL CHECK(role IN ('technician','engineer')), pin_hash TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS user_sessions(
        token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at REAL NOT NULL);
    `);
  }

  isEmpty(): boolean {
    return !this.conn.prepare("SELECT 1 FROM users LIMIT 1").get();
  }

  list(): RosterUser[] {
    return this.conn.prepare("SELECT id,name,role,active,created_at FROM users ORDER BY name").all().map(toUser);
  }

  get(id: number): RosterUser | undefined {
    const row = this.conn.prepare("SELECT id,name,role,active,created_at FROM users WHERE id=?").get(id);
    return row ? toUser(row) : undefined;
  }

  /** The first account. Only while the roster is empty, and always an engineer so someone can add the rest. */
  setup(name: unknown, pin: unknown): RosterUser {
    if (!this.isEmpty()) throw new RosterError("already_set_up", "The roster already has users. Sign in instead.", 409);
    return this.create(name, "engineer", pin);
  }

  create(name: unknown, role: unknown, pin: unknown): RosterUser {
    const clean = validName(name);
    const r = validRole(role);
    const p = validPin(pin);
    if (this.conn.prepare("SELECT 1 FROM users WHERE name=?").get(clean)) {
      throw new RosterError("name_taken", "A user with that name already exists.", 409);
    }
    const info = this.conn.prepare("INSERT INTO users(name,role,pin_hash,active,created_at) VALUES(?,?,?,1,?)").run(clean, r, hashPin(p), now());
    return this.get(Number(info.lastInsertRowid))!;
  }

  update(id: number, changes: { active?: unknown; role?: unknown; pin?: unknown }): RosterUser {
    const user = this.get(id);
    if (!user) throw new RosterError("not_found", "No such user.", 404);
    const role = changes.role === undefined ? user.role : validRole(changes.role);
    if (changes.active !== undefined && typeof changes.active !== "boolean") throw new RosterError("invalid_request", "active must be true or false.");
    const active = changes.active === undefined ? user.active : changes.active as boolean;
    if (user.role === "engineer" && user.active && (role !== "engineer" || !active) && this.activeEngineers() <= 1) {
      throw new RosterError("last_engineer", "Keep at least one active engineer.", 409);
    }
    const pin = changes.pin === undefined ? undefined : validPin(changes.pin);
    this.conn.prepare("UPDATE users SET role=?,active=? WHERE id=?").run(role, active ? 1 : 0, id);
    if (pin !== undefined) this.conn.prepare("UPDATE users SET pin_hash=? WHERE id=?").run(hashPin(pin), id);
    // A changed role, PIN or deactivation takes effect immediately: existing browser sessions must sign in again.
    if (role !== user.role || !active || pin !== undefined) this.conn.prepare("DELETE FROM user_sessions WHERE user_id=?").run(id);
    return this.get(id)!;
  }

  /** Returns a fresh session token, or throws. Repeated failures for one name lock it out for a while. */
  login(name: unknown, pin: unknown): { token: string; user: RosterUser } {
    const clean = validName(name).toLowerCase();
    const failure = this.failures.get(clean);
    if (failure && failure.until > Date.now()) {
      throw new RosterError("locked_out", "Too many wrong PINs. Try again in a few minutes.", 429);
    }
    const row = this.conn.prepare("SELECT id,name,role,active,created_at,pin_hash FROM users WHERE name=?").get(clean);
    const ok = typeof pin === "string" && row !== undefined && Number(row.active) === 1 && pinMatches(pin, String(row.pin_hash));
    if (!ok) {
      const count = (failure && failure.until <= Date.now() && failure.until !== 0 ? 0 : failure?.count ?? 0) + 1;
      this.failures.set(clean, { count, until: count >= MAX_FAILURES ? Date.now() + LOCKOUT_MS : 0 });
      throw new RosterError("invalid_login", "Name or PIN is not correct.", 401);
    }
    this.failures.delete(clean);
    const token = randomBytes(32).toString("base64url");
    this.conn.prepare("DELETE FROM user_sessions WHERE expires_at<?").run(now());
    this.conn.prepare("INSERT INTO user_sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").run(tokenHash(token), row!.id as number, now() + SESSION_TTL_S);
    return { token, user: toUser(row!) };
  }

  logout(token: string | undefined): void {
    if (token) this.conn.prepare("DELETE FROM user_sessions WHERE token_hash=?").run(tokenHash(token));
  }

  /** The active user behind a session token, or undefined if it is missing, expired or revoked. */
  userFor(token: string | undefined): RosterUser | undefined {
    if (!token) return undefined;
    const row = this.conn.prepare(`SELECT u.id,u.name,u.role,u.active,u.created_at FROM user_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>? AND u.active=1`).get(tokenHash(token), now());
    return row ? toUser(row) : undefined;
  }

  private activeEngineers(): number {
    return Number((this.conn.prepare("SELECT COUNT(*) c FROM users WHERE role='engineer' AND active=1").get() as { c: number }).c);
  }
}
