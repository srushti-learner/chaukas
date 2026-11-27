/**
 * Which route Chaukas uses to reach Google, and what it tells you about it.
 *
 * Two routes: an AI Studio API key, or Vertex AI on Google Cloud signed in with Application Default
 * Credentials. Vertex needs no key at all, which matters when an organisation's policy disallows API keys,
 * and it is how this authenticates on Cloud Run.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { defaultConfig } from "../src/config.js";
import { NO_CREDENTIALS_MESSAGE, describeRoute, hasCredentials, route } from "../src/genai.js";

const KEYS = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "USE_VERTEX", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"] as const;
let saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test("no credentials at all", () => {
  const cfg = defaultConfig();
  expect(route(cfg)).toBe("none");
  expect(hasCredentials(cfg)).toBe(false);
  expect(describeRoute(cfg)).toBe("no credentials");
});

test("an AI Studio key is enough", () => {
  process.env.GEMINI_API_KEY = "AIza-not-a-real-key";
  const cfg = defaultConfig();
  expect(route(cfg)).toBe("api_key");
  expect(hasCredentials(cfg)).toBe(true);
  expect(describeRoute(cfg)).toContain("GEMINI_API_KEY");
  expect(describeRoute(cfg)).not.toContain("AIza"); // never print the key itself
});

test("Vertex needs no key, and says which project it is using", () => {
  const cfg = defaultConfig({ useVertex: true, vertexProject: "my-first-project", vertexLocation: "asia-south1" });
  expect(route(cfg)).toBe("vertex");
  expect(hasCredentials(cfg)).toBe(true);
  expect(describeRoute(cfg)).toContain("my-first-project");
  expect(describeRoute(cfg)).toContain("asia-south1");
});

test("Vertex wins over a key that is also present", () => {
  process.env.GEMINI_API_KEY = "AIza-not-a-real-key";
  expect(route(defaultConfig({ useVertex: true }))).toBe("vertex");
});

test("the environment turns Vertex on, by either variable name", async () => {
  const { configFromEnv } = await import("../src/config.js");
  expect(configFromEnv().useVertex).toBe(false);
  process.env.GOOGLE_GENAI_USE_VERTEXAI = "true"; // the library's own variable
  expect(configFromEnv().useVertex).toBe(true);
  delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
  process.env.USE_VERTEX = "yes"; // the short form for secrets.env
  process.env.GOOGLE_CLOUD_PROJECT = "chaukas-demo";
  const cfg = configFromEnv();
  expect(cfg.useVertex).toBe(true);
  expect(cfg.vertexProject).toBe("chaukas-demo");
});

test("the no-credentials message offers both routes", () => {
  expect(NO_CREDENTIALS_MESSAGE).toContain("GEMINI_API_KEY");
  expect(NO_CREDENTIALS_MESSAGE).toContain("secrets.env");
  expect(NO_CREDENTIALS_MESSAGE).toContain("gcloud auth application-default login");
  expect(NO_CREDENTIALS_MESSAGE).toContain("GOOGLE_CLOUD_PROJECT");
});
