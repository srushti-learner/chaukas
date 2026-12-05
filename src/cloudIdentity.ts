import type http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Config } from "./config.js";
import { KnowledgeError, type PlantIdentity } from "./knowledge.js";
import type { Storage } from "./storage.js";
import { CloudSessions, LOCAL_COOKIE } from "./cloudSessions.js";
import { PlantMemberships, hasPlantPermission } from "./plantMembership.js";
import { GoogleSignIn } from "./googleSignIn.js";
import { Audit } from "./audit.js";

export type CloudCapability = "read" | "voice" | "diagnostics" | "admin";
export interface CloudPrincipal {
  identity: PlantIdentity;
  expiresAt: number;
  capabilities: readonly CloudCapability[];
  policyVersion: string;
  policyDigest: string;
  appSession?: string;
}
interface Binding {
  enabled: boolean;
  tenant: string;
  site: string;
  role: "reader" | "engineer";
  groups: string[];
  assets: string[];
  parts?: string[];
  capabilities: CloudCapability[];
}
const denied = () => new KnowledgeError("authentication_required", "A fresh authorised IAP session is required.", 401);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 1000
  && value.every(item => typeof item === "string" && !!item.trim() && item === item.trim() && item.length <= 500);

function parsePolicy(raw: string): Record<string, Binding> {
  if (typeof raw !== "string" || raw.length > 1_000_000) throw denied();
  const policy = JSON.parse(raw) as { version?: unknown; bindings?: unknown };
  if (!policy || typeof policy !== "object" || policy.version !== 1
    || Object.keys(policy).some(key => !["version", "bindings"].includes(key))
    || !policy.bindings || typeof policy.bindings !== "object" || Array.isArray(policy.bindings)) throw denied();
  const bindings = Object.create(null) as Record<string, Binding>;
  for (const [subject, rawBinding] of Object.entries(policy.bindings)) {
    const b = rawBinding as Binding;
    if (!subject.trim() || subject.length > 500 || !b || typeof b !== "object" || Array.isArray(b)
      || Object.keys(b).some(key => !["enabled", "tenant", "site", "role", "groups", "assets", "parts", "capabilities"].includes(key))
      || typeof b.enabled !== "boolean" || !["reader", "engineer"].includes(b.role)
      || ![b.tenant, b.site].every(s => typeof s === "string" && !!s.trim() && s === s.trim() && s.length <= 500)
      || !strings(b.groups) || !strings(b.assets) || (b.parts !== undefined && !strings(b.parts)) || !strings(b.capabilities)
      || b.capabilities.some(c => !["read", "voice", "diagnostics", "admin"].includes(c))
      || (b.role === "reader" && b.capabilities.some(c => c !== "read" && c !== "voice"))) throw denied();
    bindings[subject] = b;
  }
  return bindings;
}

export function validateCloudIdentityPolicy(raw: string): void {
  parsePolicy(raw);
}

/** Every operation reads the shared policy; neither mappings nor revocation results are cached. */
export class CloudIdentityService {
  readonly sessions: CloudSessions;
  readonly memberships?: PlantMemberships;
  readonly googleSignIn?: GoogleSignIn;
  private readonly key: JWTVerifyGetKey;
  private readonly audience: string;
  constructor(readonly cfg: Config, private readonly storage: Storage, options: { key?: JWTVerifyGetKey; googleKey?: JWTVerifyGetKey; now?: () => number; localDemoCookie?: boolean } = {}) {
    this.now = options.now ?? Date.now;
    if (options.localDemoCookie && (cfg.deploymentMode === "cloud-run" || cfg.cloudAuthMode !== "prototype")) throw new Error("The local demo cookie is loopback-only.");
    this.sessions = new CloudSessions(storage, this.now, options.localDemoCookie ? LOCAL_COOKIE : cfg.cloudAuthMode === "prototype" ? "__Host-chaukas-prototype-session"
      : cfg.cloudAuthMode === "google" ? "__Host-chaukas-web-session" : "__Host-chaukas-session");
    if (cfg.plantDemoEnabled) this.memberships = new PlantMemberships(storage, cfg.plantTenant, cfg.plantSite, cfg.cloudAuthMode === "prototype");
    if (cfg.cloudAuthMode === "google") this.googleSignIn = new GoogleSignIn(cfg.googleWebClientId, this.now, options.googleKey);
    this.audience = `/projects/453264103690/locations/us-central1/services/${cfg.iapService}`;
    this.key = options.key ?? createRemoteJWKSet(new URL("https://www.gstatic.com/iap/verify/public_key-jwk"), {
      timeoutDuration: 3000, cooldownDuration: 30_000, cacheMaxAge: 300_000,
    });
  }
  private readonly now: () => number;

  private async requireLegacyModeUnbootstrapped(): Promise<void> {
    if (await this.storage.get({ sqlite: "SELECT tenant FROM plant_access LIMIT 1", postgres: "SELECT tenant FROM plant_access LIMIT 1" })) throw denied();
  }

  private async policy(): Promise<{ version: string; digest: string; bindings: Record<string, Binding> }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const row = await Promise.race([
        this.storage.get<{ version: string; policy: string }>({
          sqlite: "SELECT version,policy FROM cloud_policy WHERE singleton=1",
          postgres: "SELECT version,policy FROM cloud_policy WHERE singleton=1",
        }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(denied()), 2000); timer.unref(); }),
      ]);
      if (!row || typeof row.version !== "string" || !/^[a-f0-9]{64}$/.test(row.version)
        || typeof row.policy !== "string" || row.policy.length > 1_000_000) throw denied();
      const digest = createHash("sha256").update(row.policy).digest("hex");
      if (row.version !== digest) throw denied();
      return { version: row.version, digest, bindings: parsePolicy(row.policy) };
    } catch { throw denied(); }
    finally { if (timer) clearTimeout(timer); }
  }

  async authenticate(req: http.IncomingMessage): Promise<CloudPrincipal> {
    if (this.cfg.cloudAuthMode === "google" || this.cfg.cloudAuthMode === "prototype") {
      if (!this.memberships) throw denied();
      const session = await this.sessions.lookup(req), policy = await this.policy();
      const identity = await this.memberships.authenticateSession(session.subject);
      return { identity, expiresAt: Math.min(session.expiresAt, this.now() + 600_000),
        capabilities: hasPlantPermission(identity, "requests:create") ? ["read", "voice"] : ["read"],
        policyVersion: policy.version, policyDigest: policy.digest };
    }
    const token = req.headers["x-goog-iap-jwt-assertion"];
    if (typeof token !== "string" || !token || token.length > 16_384) throw denied();
    try {
      const { payload, protectedHeader } = await jwtVerify(token, this.key, {
        algorithms: ["ES256"], issuer: "https://cloud.google.com/iap", audience: this.audience,
        clockTolerance: 30, currentDate: new Date(this.now()), requiredClaims: ["sub", "exp", "iat", "iss", "aud"],
      });
      const now = this.now() / 1000;
      if (!protectedHeader.kid || typeof payload.sub !== "string"
        || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)
        || typeof payload.iat !== "number" || !Number.isFinite(payload.iat)
        || payload.iat > now + 30 || payload.exp <= now || payload.exp <= payload.iat
        || payload.exp - payload.iat > 660 || now - payload.iat > 690
        || payload.aud !== this.audience) throw denied();
      const policy = await this.policy();
      if (this.memberships) {
        const identity = await this.memberships.authenticate(String(payload.iss), payload.sub, payload.email);
        if (this.now() >= payload.exp * 1000) throw denied();
        return { identity, expiresAt: Math.min(payload.exp * 1000, this.now() + 600_000),
          capabilities: hasPlantPermission(identity, "requests:create") ? ["read", "voice"] : ["read"],
          policyVersion: policy.version, policyDigest: policy.digest };
      }
      await this.requireLegacyModeUnbootstrapped();
      const binding = policy.bindings[payload.sub];
      if (!binding?.enabled || !binding.capabilities.includes("read")) throw denied();
      if (this.now() >= payload.exp * 1000) throw denied();
      return {
        identity: { subject: payload.sub, user: payload.sub, tenant: binding.tenant, site: binding.site,
          role: binding.role, groups: [...binding.groups], assets: [...binding.assets], parts: [...(binding.parts ?? [])] },
        expiresAt: Math.min(payload.exp * 1000, this.now() + 600_000),
        capabilities: [...binding.capabilities],
        policyVersion: policy.version,
        policyDigest: policy.digest,
      };
    } catch { throw denied(); }
  }

  async signInWithGoogle(req: http.IncomingMessage, credential: unknown): Promise<CloudPrincipal> {
    if (this.cfg.cloudAuthMode !== "google" || !this.googleSignIn || !this.memberships) throw denied();
    const account = await this.googleSignIn.verify(req, credential);
    await this.sessions.consumeLoginChallenge(account.nonce);
    const policy = await this.policy();
    // IAP uses this same immutable Google subject with a prefix; preserve existing member bindings.
    const identity = await this.memberships.authenticate("https://cloud.google.com/iap", account.subject, account.email);
    return { identity, expiresAt: account.expiresAt,
      capabilities: hasPlantPermission(identity, "requests:create") ? ["read", "voice"] : ["read"],
      policyVersion: policy.version, policyDigest: policy.digest };
  }

  async signInWithAlias(alias: unknown): Promise<CloudPrincipal> {
    if (this.cfg.cloudAuthMode !== "prototype" || !this.memberships) throw denied();
    const policy = await this.policy(), identity = await this.memberships.authenticateAlias(alias);
    await new Audit(this.storage).log(randomUUID(), "prototype_alias_sign_in",
      { member: identity.membershipId, tenant: identity.tenant, site: identity.site });
    return { identity, expiresAt: this.now() + 8 * 60 * 60 * 1000,
      capabilities: hasPlantPermission(identity, "requests:create") ? ["read", "voice"] : ["read"],
      policyVersion: policy.version, policyDigest: policy.digest };
  }

  async authorise(principal: CloudPrincipal, capability: CloudCapability = "read"): Promise<PlantIdentity> {
    if (this.now() >= principal.expiresAt) throw denied();
    const policy = await this.policy();
    if (this.memberships) {
      if (this.now() >= principal.expiresAt || policy.version !== principal.policyVersion || policy.digest !== principal.policyDigest) throw denied();
      const current = await this.memberships.require(principal.identity);
      if (!principal.capabilities.includes(capability)) throw new KnowledgeError("forbidden", "This capability is not granted by membership.", 403);
      if (principal.appSession) await this.sessions.require(principal.appSession, current.subject);
      if (this.now() >= principal.expiresAt) throw denied();
      return current;
    }
    await this.requireLegacyModeUnbootstrapped();
    const b = policy.bindings[principal.identity.subject];
    if (this.now() >= principal.expiresAt || policy.version !== principal.policyVersion
      || policy.digest !== principal.policyDigest || !b?.enabled || !b.capabilities.includes("read")) throw denied();
    if (!b.capabilities.includes(capability)) throw new KnowledgeError("forbidden", "This capability is not granted by policy.", 403);
    if (principal.appSession) await this.sessions.require(principal.appSession, principal.identity.subject);
    if (this.now() >= principal.expiresAt) throw denied();
    return { subject: principal.identity.subject, user: principal.identity.subject, tenant: b.tenant, site: b.site,
      role: b.role, groups: [...b.groups], assets: [...b.assets], parts: [...(b.parts ?? [])] };
  }

  async attachSession(req: http.IncomingMessage, principal: CloudPrincipal): Promise<void> {
    principal.appSession = this.sessions.hash(req);
    const expires = await this.sessions.require(principal.appSession, principal.identity.subject);
    principal.expiresAt = Math.min(principal.expiresAt, expires);
  }
}

export function checkCloudRequest(req: http.IncomingMessage, cfg: Config, websocket = false): void {
  const origin = new URL(cfg.canonicalOrigin);
  const externalRootNavigation = !websocket && req.method === "GET" && req.url === "/"
    && req.headers["sec-fetch-site"] === "cross-site" && req.headers["sec-fetch-mode"] === "navigate"
    && req.headers["sec-fetch-dest"] === "document";
  if (req.headers.host !== origin.host || (req.headers.origin !== undefined && req.headers.origin !== origin.origin)
    || (req.headers["sec-fetch-site"] !== undefined && req.headers["sec-fetch-site"] !== "same-origin"
      && req.headers["sec-fetch-site"] !== "none" && !externalRootNavigation)) throw new KnowledgeError("forbidden", "Canonical same-origin access required.", 403);
  const mutation = !["GET", "HEAD"].includes(req.method ?? "");
  if ((mutation || websocket) && (req.headers.origin !== origin.origin
    || (mutation && (req.headers["sec-fetch-site"] !== "same-origin"
      || !/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? "")))))) {
    throw new KnowledgeError("forbidden", "Same-origin JSON requests are required.", 403);
  }
}
