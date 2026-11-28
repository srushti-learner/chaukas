import { randomBytes } from "node:crypto";
import type http from "node:http";
import { OAuth2Client } from "google-auth-library";
import { KnowledgeError, type PlantIdentity } from "./knowledge.js";

export interface VerifiedAccount { subject: string; expiresAt: number }
export type VerifyAccount = (credential: string) => Promise<VerifiedAccount>;
function validIdentity(value: unknown): value is PlantIdentity {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  const list = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && !!s);
  return ["subject", "user", "tenant", "site"].every((key) => typeof r[key] === "string" && !!r[key])
    && list(r.groups) && list(r.assets) && (r.role === "reader" || r.role === "engineer");
}

export function parsePlantRoster(value: unknown): PlantIdentity[] {
  if (!Array.isArray(value) || !value.every(validIdentity)) throw new KnowledgeError("setup_required", "Invalid plant roster configuration.");
  return value;
}

export class PlantAuth {
  private sessions = new Map<string, { identity: PlantIdentity; expiresAt: number }>();
  private verify: VerifyAccount;
  constructor(readonly clientId: string, readonly origin: string, private roster: PlantIdentity[], verify?: VerifyAccount) {
    if (!clientId || !/^https?:\/\/[^/]+$/.test(origin) || !Array.isArray(roster) || !roster.length
        || !roster.every(validIdentity)
        || (origin.startsWith("http:") && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname))
        || new Set(roster.map((r) => r.subject)).size !== roster.length
        ) {
      throw new KnowledgeError("setup_required", "Plant sign-in requires a Google web client ID, exact app origin and valid subject-to-plant roster.");
    }
    const client = new OAuth2Client(clientId);
    this.verify = verify ?? (async (credential) => {
      const ticket = await client.verifyIdToken({ idToken: credential, audience: clientId });
      const payload = ticket.getPayload();
      if (!payload?.sub || !payload.exp || payload.email_verified !== true) {
        throw new KnowledgeError("unauthenticated", "Google account must have a verified email.", 401);
      }
      return { subject: payload.sub, expiresAt: payload.exp * 1000 };
    });
  }

  checkOrigin(req: http.IncomingMessage): void {
    if (req.headers.origin !== this.origin) throw new KnowledgeError("forbidden", "Request origin is not authorised.", 403);
  }

  async login(credential: unknown): Promise<string> {
    if (typeof credential !== "string" || !credential || credential.length > 20_000) {
      throw new KnowledgeError("unauthenticated", "A Google sign-in credential is required.", 401);
    }
    let account: VerifiedAccount;
    try { account = await this.verify(credential); }
    catch (e) {
      console.error("[chaukas] Google sign-in verification failed:", e instanceof Error ? e.message : String(e));
      throw new KnowledgeError("unauthenticated", "Google sign-in could not be verified.", 401);
    }
    const identity = this.roster.find((r) => r.subject === account.subject);
    if (!identity || account.expiresAt <= Date.now()) throw new KnowledgeError("forbidden", "This account has no active plant assignment.", 403);
    for (const [id, s] of this.sessions) if (s.expiresAt <= Date.now()) this.sessions.delete(id);
    if (this.sessions.size >= 1000) throw new KnowledgeError("unavailable", "Too many active sessions.", 503);
    const token = randomBytes(32).toString("hex");
    this.sessions.set(token, { identity, expiresAt: Math.min(account.expiresAt, Date.now() + 3_600_000) });
    return `chaukas_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600${this.origin.startsWith("https:") ? "; Secure" : ""}`;
  }

  identity(req: http.IncomingMessage): PlantIdentity {
    const token = req.headers.cookie?.split(";").map((s) => s.trim()).find((s) => s.startsWith("chaukas_session="))?.slice(16);
    const session = token ? this.sessions.get(token) : undefined;
    if (!session || session.expiresAt <= Date.now()) throw new KnowledgeError("unauthenticated", "Sign in to Chaukas first.", 401);
    return session.identity;
  }
}
