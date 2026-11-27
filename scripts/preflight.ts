/**
 * npm run check — can this machine actually reach Gemini, and with which model names?
 *
 * Run this before the first real session. It does four things in order and never throws: it reports what
 * worked, what did not, and the one command that fixes it. Four small checks here save a lot of guessing at
 * a half-open WebSocket.
 *
 *   1. Which route, and are the credentials where they should be
 *   2. Which models this project can actually see (names differ between AI Studio and Vertex AI)
 *   3. One text call, with the second-listen model
 *   4. One audio call with the same model, which is what the second listen actually does
 *   5. One Live session, opened and closed, with the live model
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Modality } from "@google/genai";
import { configFromEnv } from "../src/config.js";
import { NO_CREDENTIALS_MESSAGE, describeRoute, makeClient, route } from "../src/genai.js";
import { pcmToWav } from "../src/secondListen.js";

for (const file of ["secrets.env", ".env"]) if (existsSync(file)) process.loadEnvFile(file);

const cfg = configFromEnv();
const BAR = "─".repeat(72);
const pass = (s: string) => console.log(`  ✓ ${s}`);
const fail = (s: string) => console.log(`  ✗ ${s}`);
const note = (s: string) => console.log(`    ${s}`);
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Turn a raw Google error into the one thing to do about it. */
function hint(e: unknown): string | null {
  const m = text(e).toLowerCase();
  if (m.includes("could not load the default credentials") || m.includes("application default credentials")) {
    return "Run:  gcloud auth application-default login";
  }
  if (m.includes("service_disabled") || m.includes("has not been used in project") || m.includes("is disabled")) {
    return `Run:  gcloud services enable aiplatform.googleapis.com --project=${cfg.vertexProject || "<your project>"}`;
  }
  if (m.includes("permission") || m.includes("403")) {
    return "The sign-in works but this account lacks a role on the project. It needs Vertex AI User.";
  }
  if (m.includes("not found") || m.includes("404")) {
    return "That model name does not exist on this route. Use a name from step 2 and set it in secrets.env.";
  }
  if (m.includes("quota") || m.includes("429")) return "Quota. Wait a moment, or ask for more in the Cloud console.";
  if (m.includes("billing")) return "Billing is not enabled on this project.";
  return null;
}

console.log(`\n${BAR}\nChaukas preflight\n${BAR}`);

// ---------------------------------------------------------------- 1. credentials
console.log("\n1. Credentials");
const r = route(cfg);
if (r === "none") {
  fail("No credentials configured.");
  note(NO_CREDENTIALS_MESSAGE);
  process.exit(1);
}
pass(describeRoute(cfg));
if (r === "vertex") {
  const adc = process.env.GOOGLE_APPLICATION_CREDENTIALS
    || path.join(homedir(), ".config", "gcloud", "application_default_credentials.json");
  if (existsSync(adc)) pass(`Sign-in found at ${adc}`);
  else {
    fail(`No sign-in file at ${adc}`);
    note("Run:  gcloud auth application-default login");
  }
  if (!cfg.vertexProject) {
    note("GOOGLE_CLOUD_PROJECT is not set in secrets.env; the library will try to work it out itself.");
  }
}

const client = makeClient(cfg);

// ---------------------------------------------------------------- 2. model names
console.log("\n2. Models this project can see");
console.log("   (names differ between AI Studio and Vertex AI, so this is worth reading)");
let listed: string[] = [];
for (const config of [{ queryBase: true }, {}]) {
  try {
    const out: string[] = [];
    for await (const m of await client.models.list({ config })) {
      const n = (m.name ?? "").replace(/^(publishers\/google\/)?models\//, "");
      if (n) out.push(n);
    }
    if (out.length) {
      listed = out;
      break;
    }
  } catch (e) {
    if (config === (undefined as never)) note(text(e));
  }
}
if (listed.length) {
  const live = listed.filter((n) => /live|realtime|native-audio/.test(n)).sort();
  const flash = listed.filter((n) => /flash/.test(n) && !/live|realtime/.test(n)).sort();
  pass(`${listed.length} models visible`);
  note(`live-capable:  ${live.length ? live.slice(0, 12).join(", ") : "none found by name"}`);
  note(`flash:         ${flash.length ? flash.slice(0, 12).join(", ") : "none found by name"}`);
} else {
  fail("Could not list models. Not fatal: the calls below are the real test.");
}

// ---------------------------------------------------------------- 3. a text call
console.log(`\n3. One text call with "${cfg.secondListenModel}" (the second listen)`);
try {
  const res = await client.models.generateContent({
    model: cfg.secondListenModel,
    contents: [{ role: "user", parts: [{ text: "Reply with the single word: ready" }] }],
    config: { temperature: 0, maxOutputTokens: 8 },
  });
  pass(`answered: ${JSON.stringify((res.text ?? "").trim().slice(0, 40))}`);
} catch (e) {
  fail(text(e).split("\n")[0].slice(0, 300));
  const h = hint(e);
  if (h) note(h);
  if (listed.length) note(`Then set SECOND_LISTEN_MODEL=<name> in secrets.env.`);
}

// ---------------------------------------------------------------- 4. an audio call
console.log(`\n4. One audio call with "${cfg.secondListenModel}" (what the second listen really does)`);
try {
  const pcm = Buffer.alloc(16000 * 2 * 0.4 * 2); // 0.4 s of 16 kHz PCM16; content does not matter here
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.trunc(3000 * Math.sin((2 * Math.PI * 220 * i) / 16000)), i * 2);
  const res = await client.models.generateContent({
    model: cfg.secondListenModel,
    contents: [{
      role: "user",
      parts: [
        { inlineData: { data: pcmToWav(pcm).toString("base64"), mimeType: "audio/wav" } },
        { text: "Reply with the single word: ready" },
      ],
    }],
    config: { temperature: 0, maxOutputTokens: 8 },
  });
  pass(`audio accepted, answered: ${JSON.stringify((res.text ?? "").trim().slice(0, 40))}`);
} catch (e) {
  fail(text(e).split("\n")[0].slice(0, 300));
  const h = hint(e);
  if (h) note(h);
  note("The second listen needs a model that accepts audio. Try another flash name from step 2.");
}

// ---------------------------------------------------------------- 5. a Live session
console.log(`\n5. One Live session with "${cfg.liveModel}" (the voice model)`);
const liveResult = await new Promise<string>((resolve) => {
  const timer = setTimeout(() => resolve("TIMEOUT: no answer in 25 seconds"), 25_000);
  const done = (s: string) => {
    clearTimeout(timer);
    resolve(s);
  };
  client.live
    .connect({
      model: cfg.liveModel,
      config: { responseModalities: [Modality.AUDIO] },
      callbacks: {
        onmessage: () => {},
        onerror: (e: { message?: string }) => done(`ERROR: ${e?.message ?? e}`),
        onclose: (e: { code?: number; reason?: string }) => done(`CLOSED (code ${e?.code}): ${e?.reason || "no reason given"}`),
      },
    })
    .then((s) => {
      done("OK");
      try {
        s.close();
      } catch {
        /* already closing */
      }
    }, (e) => done(`ERROR: ${text(e)}`));
});
if (liveResult === "OK") {
  pass("the session opened, so voice will work");
} else {
  fail(liveResult.slice(0, 300));
  const h = hint(liveResult);
  if (h) note(h);
  if (listed.length) note("Then set LIVE_MODEL=<a live-capable name from step 2> in secrets.env.");
}

console.log(`\n${BAR}`);
console.log(liveResult === "OK"
  ? "Ready. Start the app and press Start in the browser.\n"
  : "Fix the lines marked ✗ above, then run `npm run check` again.\n");
