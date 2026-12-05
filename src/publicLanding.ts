import http from "node:http";
import { createHash } from "node:crypto";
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

interface LandingOptions { demoEnabled?: boolean; plantSignIn?: boolean; voiceEnabled?: boolean; prototypeAliases?: boolean }

export async function createPublicLanding(protectedWorkspace: string, options: LandingOptions = {}): Promise<http.Server> {
  return http.createServer(await createPublicLandingHandler(protectedWorkspace, options));
}

export async function createPublicLandingHandler(protectedWorkspace: string, options: LandingOptions = {}): Promise<http.RequestListener> {
  const origin = workspaceOrigin(protectedWorkspace);
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  let html = await readFile(new URL("../client/signed-out.html", import.meta.url), "utf8");
  let entries = 0, authScripts = 0;
  html = html.replace(/<button([^>]*\bdata-workspace-entry\b[^>]*)>([\s\S]*?)<\/button>/g, (_, attributes: string, label: string) => {
    entries++;
    if (options.demoEnabled || options.prototypeAliases) return `<button${attributes}>${label}</button>`;
    return `<a${attributes.replace(/\s+type="button"/g, "")} href="${escape(origin + "/")}">${label}</a>`;
  }).replace(/<script data-workspace-auth>[\s\S]*?<\/script>/g, () => { authScripts++; return ""; })
    .replace('href="/?gcp-iap-mode=CLEAR_LOGIN_COOKIE"', `href="${escape(origin + "/?gcp-iap-mode=CLEAR_LOGIN_COOKIE")}"`)
    .replace("Signed out of Chaukas", "Welcome to Chaukas");
  if (entries !== 3 || authScripts !== 1 || /<script\b/i.test(html)) {
    throw new Error("The shared home template must contain three workspace entries and one removable authentication script.");
  }
  if (options.voiceEnabled && (!options.demoEnabled || options.plantSignIn)) throw new Error("Live test voice requires an isolated alias workspace.");
  if (options.prototypeAliases && (options.demoEnabled || options.plantSignIn || options.voiceEnabled)) {
    throw new Error("Full-platform aliases cannot use the browser preview or Google sign-in.");
  }
  const policy = `default-src 'none'; connect-src ${options.voiceEnabled || options.prototypeAliases ? "'self'" : "'none'"}; style-src 'unsafe-inline'; img-src data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
    + (options.voiceEnabled ? "; worker-src blob:" : "");
  const asset = (body: string | Buffer, type: string, scripts = false) => {
    const hashes = scripts ? [...String(body).matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map(match => `'sha256-${createHash("sha256").update(match[1]!).digest("base64")}'`) : [];
    return { body: Buffer.from(body), type, policy: policy + (scripts ? `; script-src 'self' ${options.voiceEnabled ? "blob: " : ""}${hashes.join(" ")}` : "") };
  };
  const routes = new Map([
    ["/fonts/inter-latin.woff2", asset(await readFile(new URL("../client/fonts/inter-latin.woff2", import.meta.url)), "font/woff2")],
    ["/fonts/dm-sans-latin.woff2", asset(await readFile(new URL("../client/fonts/dm-sans-latin.woff2", import.meta.url)), "font/woff2")],
  ]);
  let workspace: ReturnType<typeof asset> | undefined;
  if (options.demoEnabled || options.prototypeAliases) {
    html = html.replace(/<html\b/, `<html data-public-demo="true" data-sample-home="true"${options.voiceEnabled ? ' data-prototype-voice="true"' : ""}${options.prototypeAliases ? ' data-prototype-platform="true"' : ""}`)
      .replace("Use your work account. Chaukas opens the workspace your plant and role allow.",
        "Choose your role to open the workspace.")
      .replace("Sign in with your work account to open your plant workspace.",
        "Choose Worker, Engineer or Admin to get started.")
      .replace(/<details><summary>About sign-in<\/summary>[\s\S]*?<\/details>/,
        options.prototypeAliases
          ? "<details><summary>About this workspace</summary><p>Sample aliases open the shared Chaukas platform. Requests, decisions and documents are saved in this prototype workspace. Voice and configured AI assistance send audio or approved evidence to Google.</p></details>"
          : options.voiceEnabled
          ? "<details><summary>About this workspace</summary><p>Shared role aliases use isolated test records. Voice sends your microphone audio and questions to Gemini. No real plant systems are connected. Voice access is time-limited.</p></details>"
          : "<details><summary>About this workspace</summary><p>Preview access uses shared role aliases. Changes stay in your browser and reset on reload. Nothing is sent to plant systems; the microphone stays off.</p></details>")
      .replace("</body>", '<script src="/preview.js"></script>\n</body>');
    routes.set("/preview.js", asset(await readFile(new URL("../client/preview.js", import.meta.url)), "text/javascript; charset=utf-8"));
  }
  if (options.demoEnabled) {
    if (options.plantSignIn) html = html.replace("</main>",
      '<p style="text-align:center"><a class="btn" href="/auth/plant">Real plant sign-in</a></p></main>');
    let app = await readFile(new URL("../client/index.html", import.meta.url), "utf8");
    const interfaceScript = '<script src="/interface.js"></script>';
    const audioScript = '<script src="/audio/progress-speech.js"></script>';
    const startupScript = '<script src="/audio/voice-start-buffer.js"></script>';
    const playbackScript = '<script src="/audio/playback-queue.js"></script>';
    if (!app.includes(interfaceScript) || !app.includes(audioScript) || !app.includes(startupScript) || !app.includes(playbackScript))
      throw new Error("The sample workspace script layout changed.");
    app = app.replace(/<html\b/, `<html data-public-demo="true"${options.voiceEnabled ? ' data-prototype-voice="true"' : ""}`)
      .replace(interfaceScript, '<script src="/preview.js"></script>\n' + interfaceScript);
    if (!options.voiceEnabled) app = app.replace(audioScript, "").replace(startupScript, "");
    workspace = asset(app, "text/html; charset=utf-8", true);
    routes.set("/interface.js", asset(await readFile(new URL("../client/interface.js", import.meta.url)), "text/javascript; charset=utf-8"));
    // The workspace script constructs its playback queue at load, so this asset is served even without voice.
    routes.set("/audio/playback-queue.js",
      asset(await readFile(new URL("../client/playback-queue.js", import.meta.url)), "text/javascript; charset=utf-8"));
    if (options.voiceEnabled) for (const name of ["progress-speech.js", "voice-start-buffer.js"])
      routes.set(`/audio/${name}`, asset(await readFile(new URL(`../client/${name}`, import.meta.url)), "text/javascript; charset=utf-8"));
    routes.set("/preview/workspace", asset(html, "text/html; charset=utf-8", true));
  }
  routes.set("/", asset(html, "text/html; charset=utf-8", options.demoEnabled || options.prototypeAliases));
  return (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("permissions-policy", `microphone=${options.voiceEnabled ? "(self)" : "()"}, camera=(), geolocation=()`);
    const serve = async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      let resource = routes.get(url.pathname);
      if (!resource) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { allow: "GET, HEAD" }).end();
        return;
      }
      if (workspace && url.pathname === "/" && url.searchParams.has("preview")) {
        if (url.searchParams.getAll("preview").length !== 1 || !["worker", "engineer", "admin"].includes(url.searchParams.get("preview")!)) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Choose Worker, Engineer or Admin.");
          return;
        }
        resource = workspace;
      }
      res.setHeader("content-security-policy", resource.policy);
      res.writeHead(200, {
        "content-type": resource.type,
        "content-length": resource.body.length,
      }).end(req.method === "HEAD" ? undefined : resource.body);
    };
    void serve().catch(error => {
      console.error("Public landing request failed:", error);
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Page unavailable");
    });
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origin = process.env.LANDING_WORKSPACE_ORIGIN;
  if (!origin) throw new Error("Set LANDING_WORKSPACE_ORIGIN to the existing protected workspace origin.");
  if (process.env.LANDING_DEMO_ENABLED && !["true", "false"].includes(process.env.LANDING_DEMO_ENABLED)) {
    throw new Error("LANDING_DEMO_ENABLED must be true or false.");
  }
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
  const host = process.env.HOST ?? "127.0.0.1";
  const server = await createPublicLanding(origin, { demoEnabled: process.env.LANDING_DEMO_ENABLED === "true" });
  server.on("error", error => { console.error("Public landing startup failed:", error); process.exitCode = 1; });
  server.listen(port, host, () => console.log(`Chaukas public landing is running at http://${host}:${port}`));
  const shutdown = () => {
    const deadline = setTimeout(() => process.exit(1), 8000);
    server.close(error => { clearTimeout(deadline); process.exit(error ? 1 : 0); });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
