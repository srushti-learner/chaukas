import http from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

function workspaceOrigin(value: string): string {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || url.protocol === "http:" && loopback)
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("LANDING_WORKSPACE_ORIGIN must be the protected workspace HTTPS origin (or loopback HTTP for local development).");
  }
  return url.origin;
}

export async function createPublicLanding(protectedWorkspace: string): Promise<http.Server> {
  const origin = workspaceOrigin(protectedWorkspace);
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  let html = await readFile(new URL("../client/signed-out.html", import.meta.url), "utf8");
  let entries = 0, authScripts = 0;
  html = html.replace(/<button([^>]*\bdata-workspace-entry\b[^>]*)>([\s\S]*?)<\/button>/g, (_, attributes: string, label: string) => {
    entries++;
    return `<a${attributes.replace(/\s+type="button"/g, "")} href="${escape(origin + "/")}">${label}</a>`;
  }).replace(/<script data-workspace-auth>[\s\S]*?<\/script>/g, () => { authScripts++; return ""; })
    .replace('href="/?gcp-iap-mode=CLEAR_LOGIN_COOKIE"', `href="${escape(origin + "/?gcp-iap-mode=CLEAR_LOGIN_COOKIE")}"`)
    .replace("Signed out of Chaukas", "Welcome to Chaukas");
  if (entries !== 3 || authScripts !== 1 || /<script\b/i.test(html)) {
    throw new Error("The shared home template must contain three workspace entries and one removable authentication script.");
  }
  const fonts = new Map([
    ["/fonts/inter-latin.woff2", new URL("../client/fonts/inter-latin.woff2", import.meta.url)],
    ["/fonts/dm-sans-latin.woff2", new URL("../client/fonts/dm-sans-latin.woff2", import.meta.url)],
  ]);
  return http.createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("permissions-policy", "microphone=(), camera=(), geolocation=()");
    res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const serve = async () => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path !== "/" && !fonts.has(path)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { allow: "GET, HEAD" }).end();
        return;
      }
      const body = path === "/" ? html : await readFile(fonts.get(path)!);
      res.writeHead(200, {
        "content-type": path === "/" ? "text/html; charset=utf-8" : "font/woff2",
        "content-length": Buffer.byteLength(body),
      }).end(req.method === "HEAD" ? undefined : body);
    };
    void serve().catch(error => {
      console.error("Public landing request failed:", error);
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Page unavailable");
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origin = process.env.LANDING_WORKSPACE_ORIGIN;
  if (!origin) throw new Error("Set LANDING_WORKSPACE_ORIGIN to the existing protected workspace origin.");
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
  const host = process.env.HOST ?? "127.0.0.1";
  const server = await createPublicLanding(origin);
  server.on("error", error => { console.error("Public landing startup failed:", error); process.exitCode = 1; });
  server.listen(port, host, () => console.log(`Chaukas public landing is running at http://${host}:${port}`));
  const shutdown = () => {
    const deadline = setTimeout(() => process.exit(1), 8000);
    server.close(error => { clearTimeout(deadline); process.exit(error ? 1 : 0); });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
