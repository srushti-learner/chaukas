import { createHash, randomBytes } from "node:crypto";
import type http from "node:http";
import { KnowledgeError } from "./knowledge.js";
import type { Storage } from "./storage.js";

const COOKIE = "__Host-chaukas-session";
const LIFETIME = 8 * 60 * 60 * 1000;
const required = () => new KnowledgeError("app_session_required", "Sign in to Chaukas to start a new application session.", 401);
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export class CloudSessions {
  constructor(private storage: Storage, private now: () => number = Date.now,
    private cookieName: typeof COOKIE | "__Host-chaukas-web-session" | "__Host-chaukas-prototype-session" = COOKIE) {}
  private digest(token: string): string {
    return digest(this.cookieName === COOKIE ? token : this.cookieName + ":" + token);
  }
  private token(req: http.IncomingMessage): string | undefined {
    const matches = (req.headers.cookie ?? "").split(";").map(value => value.trim()).filter(value => value.startsWith(this.cookieName + "="));
    if (matches.length !== 1) return undefined;
    const token = matches[0].slice(this.cookieName.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  }
  hash(req: http.IncomingMessage): string {
    const token = this.token(req);
    if (!token) throw required();
    return this.digest(token);
  }
  async require(hash: string, subject: string): Promise<number> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const row = await Promise.race([
        this.storage.get<{ expires_at: number }>({
          sqlite: "SELECT expires_at FROM cloud_sessions WHERE id=? AND subject=?",
          postgres: "SELECT expires_at FROM cloud_sessions WHERE id=$1 AND subject=$2",
        }, [hash, subject]),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Application session lookup timed out.")), 2000); timer.unref(); }),
      ]);
      if (!row || !Number.isFinite(row.expires_at) || row.expires_at <= this.now()) throw required();
      return row.expires_at;
    } finally { if (timer) clearTimeout(timer); }
  }
  async lookup(req: http.IncomingMessage): Promise<{ subject: string; expiresAt: number }> {
    const hash = this.hash(req);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const row = await Promise.race([
        this.storage.get<{ subject: string; expires_at: number }>({
          sqlite: "SELECT subject,expires_at FROM cloud_sessions WHERE id=?",
          postgres: "SELECT subject,expires_at FROM cloud_sessions WHERE id=$1",
        }, [hash]),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Application session lookup timed out.")), 2000); timer.unref();
        }),
      ]);
      if (!row || typeof row.subject !== "string" || !row.subject
        || !Number.isFinite(row.expires_at) || row.expires_at <= this.now()) throw required();
      return { subject: row.subject, expiresAt: row.expires_at };
    } finally { if (timer) clearTimeout(timer); }
  }
  async create(req: http.IncomingMessage, subject: string, maximumExpiry?: number): Promise<string> {
    const { token, expiry, now } = await this.issue(req, subject, maximumExpiry);
    return `${this.cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor((expiry - now) / 1000)}`;
  }
  async createLoginChallenge(): Promise<string> {
    return (await this.issue(undefined, "google-login-challenge", this.now() + 300_000)).token;
  }
  async consumeLoginChallenge(nonce: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw required();
    const result = await this.storage.run({
      sqlite: "DELETE FROM cloud_sessions WHERE id=? AND subject=? AND expires_at>?",
      postgres: "DELETE FROM cloud_sessions WHERE id=$1 AND subject=$2 AND expires_at>$3",
    }, [this.digest(nonce), "google-login-challenge", this.now()]);
    if (result.changes !== 1) throw required();
  }
  private async issue(req: http.IncomingMessage | undefined, subject: string, maximumExpiry?: number) {
    const token = randomBytes(32).toString("base64url"), now = this.now();
    const expiry = Math.min(now + LIFETIME, maximumExpiry ?? now + LIFETIME);
    if (!Number.isFinite(expiry) || expiry < now + 1000) throw required();
    await this.storage.transaction(async tx => {
      if (this.cookieName === "__Host-chaukas-prototype-session") {
        await tx.run({ sqlite: "SELECT 1", postgres: "SET TRANSACTION ISOLATION LEVEL READ COMMITTED" });
        await tx.run({ sqlite: "SELECT 1", postgres: "SELECT pg_advisory_xact_lock(73420518)" });
      }
      await tx.run({ sqlite: "DELETE FROM cloud_sessions WHERE expires_at<=?", postgres: "DELETE FROM cloud_sessions WHERE expires_at<=$1" }, [now]);
      const previous = req && this.token(req);
      if (previous) await tx.run({ sqlite: "DELETE FROM cloud_sessions WHERE id=? AND subject=?",
        postgres: "DELETE FROM cloud_sessions WHERE id=$1 AND subject=$2" }, [this.digest(previous), subject]);
      if (this.cookieName === "__Host-chaukas-prototype-session") {
        const count = await tx.get<{ n: number }>({ sqlite: "SELECT COUNT(*) AS n FROM cloud_sessions",
          postgres: "SELECT COUNT(*)::integer AS n FROM cloud_sessions" });
        if (Number(count?.n) >= 100) throw new KnowledgeError("workspace_busy", "The prototype workspace is busy. Try again later.", 429);
      }
      await tx.run({ sqlite: "INSERT INTO cloud_sessions(id,subject,expires_at) VALUES(?,?,?)",
        postgres: "INSERT INTO cloud_sessions(id,subject,expires_at) VALUES($1,$2,$3)" }, [this.digest(token), subject, expiry]);
    });
    return { token, expiry, now };
  }
  async revoke(req: http.IncomingMessage, subject: string): Promise<string | undefined> {
    const token = this.token(req);
    if (!token) return undefined;
    const hash = this.digest(token);
    const result = await this.storage.run({ sqlite: "DELETE FROM cloud_sessions WHERE id=? AND subject=?",
      postgres: "DELETE FROM cloud_sessions WHERE id=$1 AND subject=$2" }, [hash, subject]);
    return result.changes ? hash : undefined;
  }
  clearCookie(): string { return `${this.cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`; }
}
