/**
 * One place that decides how Chaukas authenticates to Google, because there are two routes and they are
 * paid for from different places.
 *
 *   AI Studio    an API key in secrets.env. Free tier, fastest to start, pays from AI Studio's own balance.
 *   Vertex AI    the same Gemini models through Google Cloud. No key at all: you sign in once on the machine
 *                with `gcloud auth application-default login` and the library fetches a short-lived token
 *                per call. Usage bills to the Cloud project, so a Cloud credit pays for it, and the same
 *                project also covers Chirp 3 and Cloud Run.
 *
 * Vertex is also the only route when an organisation's security policy disallows API keys, which is common,
 * and it is how this will authenticate on Cloud Run, where the service account supplies tokens and there is
 * no key to store anywhere.
 *
 * Model names are not always spelled the same on both routes, so LIVE_MODEL and SECOND_LISTEN_MODEL stay
 * settable from the environment.
 */
import { GoogleGenAI } from "@google/genai";
import type { Config } from "./config.js";

/** How this process will authenticate, if it can. */
export type Route = "vertex" | "api_key" | "none";

export function route(cfg: Config): Route {
  if (cfg.useVertex) return "vertex";
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) return "api_key";
  return "none";
}

export function hasCredentials(cfg: Config): boolean {
  return route(cfg) !== "none";
}

/**
 * Build a client for whichever route is configured.
 *
 * On Vertex the library finds Application Default Credentials by itself; there is nothing to pass but the
 * project and the region. If the sign-in is missing, the first call fails with a Google auth error, which
 * is reported to the browser like any other startup failure.
 */
export function makeClient(cfg: Config): GoogleGenAI {
  if (cfg.useVertex) {
    return new GoogleGenAI({
      vertexai: true,
      ...(cfg.vertexProject ? { project: cfg.vertexProject } : {}),
      ...(cfg.vertexLocation ? { location: cfg.vertexLocation } : {}),
    });
  }
  return new GoogleGenAI({}); // reads GEMINI_API_KEY / GOOGLE_API_KEY
}

/** One line for the startup log and /stats. Never includes the key itself. */
export function describeRoute(cfg: Config): string {
  switch (route(cfg)) {
    case "vertex":
      return `Vertex AI (project ${cfg.vertexProject || "from the environment"}, ${cfg.vertexLocation || "default region"}), signed in with Application Default Credentials`;
    case "api_key":
      return `AI Studio API key from the environment (${process.env.GEMINI_API_KEY ? "GEMINI_API_KEY" : "GOOGLE_API_KEY"})`;
    default:
      return "no credentials";
  }
}

export const NO_CREDENTIALS_MESSAGE =
  "No Gemini credentials on the server. Either put GEMINI_API_KEY=your-key in secrets.env (a free key from "
  + "aistudio.google.com), or use Google Cloud instead: run `gcloud auth application-default login`, then set "
  + "USE_VERTEX=true and GOOGLE_CLOUD_PROJECT=your-project in secrets.env. Restart the server afterwards.";
