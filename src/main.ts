/**
 * Entry point: local dotenv startup or the explicit authenticated cloud bootstrap.
 */
import { existsSync } from "node:fs";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Chaukas needs Node.js 22.13 or newer (for the built-in SQLite). You have ${process.versions.node}.`);
  console.error("Install the current LTS from https://nodejs.org or with: brew install node");
  process.exit(1);
}

// Deployment mode is selected by the runtime, never by a credential file.
const cloud = process.env.DEPLOYMENT_MODE === "cloud-run";
if (!cloud) {
  for (const file of ["secrets.env", ".env"]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
  if (process.env.DEPLOYMENT_MODE === "cloud-run") throw new Error("Cloud deployment mode must be set before startup, not in an env file.");
}

const { createApp, createCloudApp, hasCredentials, describeRoute, NO_CREDENTIALS_MESSAGE } = await import("./server.js");
const { configFromEnv } = await import("./config.js");
const cfg = configFromEnv();
if (cfg.environment !== "development") process.umask(0o077);
const { isLoopbackHost } = await import("./localPlant.js");

const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || (cloud ? "0.0.0.0" : "127.0.0.1");
if (!cloud && !isLoopbackHost(host)) throw new Error("HOST must be a localhost/loopback address. Remote hosting is not supported.");
const app = cloud ? await createCloudApp({ cfg }) : createApp({ cfg });

app.server.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") console.error(`Port ${port} is already in use. Stop the other server, or run with PORT=8081 npm start.`);
  else console.error(e);
  process.exit(1);
});

app.server.listen(port, host, () => {
  console.log(`\nChaukas is running at ${cloud ? cfg.canonicalOrigin : `http://localhost:${port}`}  (Ctrl+C to stop)`);
  if (hasCredentials(cfg)) console.log(`Using ${describeRoute(cfg)}`);
  else console.log(`\nNote: ${NO_CREDENTIALS_MESSAGE}\nVoice requires configured Gemini access.`);
  console.log(`Environment: ${cfg.environment}. Deployment: ${cfg.deploymentMode}.`);
  console.log("Trouble reaching Gemini? Run `npm run check` for a one-screen diagnosis.");
  console.log("");
});

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 8000);
  void app.close().then(() => { clearTimeout(deadline); process.exit(0); },
    error => { console.error("Shutdown failed:", error); clearTimeout(deadline); process.exit(1); });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
