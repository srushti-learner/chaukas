import http from "node:http";
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { GoogleSignIn } from "../src/googleSignIn.js";

const client = "123456789-testwebclient123.apps.googleusercontent.com";
const nonce = "n".repeat(43), now = 1_800_000_000;
const pair = await generateKeyPair("RS256"), key = await exportJWK(pair.publicKey);
key.kid = "test"; key.alg = "RS256";
const verifier = new GoogleSignIn(client, () => now * 1000, createLocalJWKSet({ keys: [key] }));
const request = (cookie = `__Host-chaukas-login=${nonce}`) => ({ headers: { cookie } }) as http.IncomingMessage;
const token = (claims = {}, kid = "test") => new SignJWT({
  sub: "123", iss: "https://accounts.google.com", aud: client, nonce, email: "worker@example.com",
  email_verified: true, iat: now, exp: now + 3600, ...claims,
}).setProtectedHeader({ alg: "RS256", kid }).sign(pair.privateKey);

test("Google login requires its own signed audience, verified account, fresh nonce and bounded credential", async () => {
  expect(await verifier.verify(request(), await token())).toMatchObject({
    subject: "accounts.google.com:123", email: "worker@example.com", expiresAt: (now + 3600) * 1000,
  });
  for (const claims of [
    { iss: "https://attacker.example" }, { aud: "foreign-client" }, { aud: [client, "other"] },
    { azp: "foreign-client" }, { email_verified: false }, { email: undefined }, { sub: "sample-engineer" },
    { nonce: "different" }, { iat: now - 301 }, { iat: now + 31 }, { exp: now }, { exp: now + 3661 },
  ]) await expect(verifier.verify(request(), await token(claims))).rejects.toMatchObject({ httpStatus: 401 });
  for (const cookie of ["", `__Host-chaukas-login=${nonce}; __Host-chaukas-login=${nonce}`]) {
    await expect(verifier.verify(request(cookie), await token())).rejects.toThrow();
  }
  await expect(verifier.verify(request(), await token({}, "unknown"))).rejects.toThrow();
  const other = await generateKeyPair("RS256");
  const forged = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "test" }).sign(other.privateKey);
  await expect(verifier.verify(request(), forged)).rejects.toThrow();
  await expect(verifier.verify(request(), "x".repeat(16_385))).rejects.toThrow();
});

test("only the explicit real-plant sign-in page loads Google, with hashed authored code and a secure challenge cookie", () => {
  const page = verifier.page(nonce);
  expect(page.cookie).toContain("Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300");
  expect(page.html).toContain("Sample aliases cannot access this workspace");
  expect(page.html).toContain("auto_select: false");
  const script = page.html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  expect(page.policy).toContain(`'sha256-${createHash("sha256").update(script).digest("base64")}'`);
  expect(page.policy).toContain("frame-ancestors 'none'");
  expect(page.policy).not.toContain("script-src 'unsafe-inline'");
});
