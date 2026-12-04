import { createHash } from "node:crypto";
import type http from "node:http";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { KnowledgeError } from "./knowledge.js";

const CHALLENGE = "__Host-chaukas-login";
const denied = () => new KnowledgeError("authentication_required", "A fresh verified Google sign-in is required.", 401);

export class GoogleSignIn {
  private readonly key: JWTVerifyGetKey;
  constructor(private clientId: string, private now: () => number = Date.now, key?: JWTVerifyGetKey) {
    this.key = key ?? createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"), {
      timeoutDuration: 3000, cooldownDuration: 30_000, cacheMaxAge: 300_000,
    });
  }
  clearChallenge(): string {
    return `${CHALLENGE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
  }
  page(nonce: string): { html: string; cookie: string; policy: string } {
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw denied();
    const script = `
const status = document.getElementById("status");
const sdk = document.createElement("script"); sdk.src = "https://accounts.google.com/gsi/client";
sdk.onerror = () => { status.textContent = "Google sign-in could not load. Reload to try again."; };
sdk.onload = () => {
  google.accounts.id.initialize({ client_id: ${JSON.stringify(this.clientId)}, nonce: ${JSON.stringify(nonce)},
    auto_select: false, callback: async ({credential}) => {
      status.textContent = "Checking plant access...";
      try {
        const response = await fetch("/auth/google", { method: "POST",
          headers: {"content-type": "application/json"}, body: JSON.stringify({credential}) });
        if (!response.ok) throw new Error("Sign-in failed or this account has no current plant access. Reload to try again.");
        location.replace("/");
      } catch (error) { status.textContent = error.message; }
    } });
  google.accounts.id.renderButton(document.getElementById("google"), {theme: "outline", size: "large"});
};
document.head.append(sdk);`;
    const hash = createHash("sha256").update(script).digest("base64");
    return {
      cookie: `${CHALLENGE}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300`,
      policy: `default-src 'none'; script-src 'sha256-${hash}' https://accounts.google.com/gsi/client; connect-src 'self' https://accounts.google.com/gsi/; frame-src https://accounts.google.com/gsi/; style-src 'unsafe-inline' https://accounts.google.com/gsi/style; img-src https://accounts.google.com data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      html: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Chaukas - Plant sign-in</title><style>body{font:18px system-ui;max-width:36rem;margin:12vh auto;padding:24px;color:#eee;background:#0d1030}a{color:#ffb595}</style>
<main><a href="/">Chaukas</a><h1>Sign in to your plant</h1><p>Use your own authorized Google account. Sample aliases cannot access this workspace.</p>
<div id="google"></div><p id="status" role="status"></p></main><script>${script}</script></html>`,
    };
  }
  async verify(req: http.IncomingMessage, credential: unknown): Promise<{ subject: string; email: string; expiresAt: number; nonce: string }> {
    const cookies = (req.headers.cookie ?? "").split(";").map(value => value.trim()).filter(value => value.startsWith(CHALLENGE + "="));
    const nonce = cookies.length === 1 ? cookies[0]!.slice(CHALLENGE.length + 1) : "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce) || typeof credential !== "string" || !credential || credential.length > 16_384) throw denied();
    try {
      const { payload, protectedHeader } = await jwtVerify(credential, this.key, {
        algorithms: ["RS256"], issuer: ["https://accounts.google.com", "accounts.google.com"], audience: this.clientId,
        currentDate: new Date(this.now()), clockTolerance: 30, requiredClaims: ["sub", "exp", "iat", "iss", "aud", "nonce"],
      });
      const now = this.now() / 1000;
      if (!protectedHeader.kid || payload.aud !== this.clientId || payload.azp !== undefined && payload.azp !== this.clientId
        || typeof payload.sub !== "string" || !/^[0-9]{1,100}$/.test(payload.sub)
        || typeof payload.email !== "string" || payload.email_verified !== true || payload.nonce !== nonce
        || typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat > now + 30 || payload.iat < now - 300
        || typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= now
        || payload.exp <= payload.iat || payload.exp - payload.iat > 3660) throw denied();
      return { subject: `accounts.google.com:${payload.sub}`, email: payload.email, expiresAt: payload.exp * 1000, nonce };
    } catch { throw denied(); }
  }
}
