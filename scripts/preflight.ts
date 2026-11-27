/**
 * npm run check — can this machine reach Gemini, with which model, in which region?
 *
 * Run it before the first real session. Nothing here throws: it reports what worked, what did not, and the
 * exact lines to put in secrets.env.
 *
 * The awkward part it exists to solve: a model can be listed as visible to the project and still answer 404,
 * because publisher models are served per region and the list is not per region. So when a call fails, this
 * sweeps a few regions and the model names the project actually reports, and tells you which pair works.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Modality } from "@google/genai";
import { type Config, configFromEnv } from "../src/config.js";
import { NO_CREDENTIALS_MESSAGE, describeRoute, makeClient, route } from "../src/genai.js";
import { pcmToWav } from "../src/secondListen.js";

for (const file of ["secrets.env", ".env"]) if (existsSync(file)) process.loadEnvFile(file);

const cfg = configFromEnv();
const BAR = "─".repeat(72);
const pass = (s: string) => console.log(`  ✓ ${s}`);
const fail = (s: string) => console.log(`  ✗ ${s}`);
const note = (s: string) => console.log(`    ${s}`);
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
const short = (e: unknown) => text(e).replace(/\s+/g, " ").slice(0, 160);

function hint(e: unknown): string | null {
  const m = text(e).toLowerCase();
  if (m.includes("could not load the default credentials") || m.includes("application default credentials")) {
    return "Run:  gcloud auth application-default login";
  }
  if (m.includes("service_disabled") || m.includes("has not been used in project")) {
    return `Run:  gcloud services enable aiplatform.googleapis.com --project=${cfg.vertexProject || "<project>"}`;
  }
  if (m.includes("permission") || m.includes("403")) return "The sign-in works but this account lacks the Vertex AI User role on the project.";
  if (m.includes("quota") || m.includes("429")) return "Quota. Wait a moment, or ask for more in the Cloud console.";
  if (m.includes("billing")) return "Billing is not enabled on this project.";
  return null;
}

const at = (location: string): Config => ({ ...cfg, vertexLocation: location });

const PROMPT = "Reply with the single word: ready";
const tone = () => {
  const pcm = Buffer.alloc(Math.floor(16000 * 0.4) * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.trunc(3000 * Math.sin((2 * Math.PI * 220 * i) / 16000)), i * 2);
  return pcm;
};

/** Returns null on success, else a short error. */
async function tryText(location: string, model: string, withAudio = false): Promise<string | null> {
  try {
    const parts: Record<string, unknown>[] = [];
    if (withAudio) parts.push({ inlineData: { data: pcmToWav(tone()).toString("base64"), mimeType: "audio/wav" } });
    parts.push({ text: PROMPT });
    await makeClient(at(location)).models.generateContent({
      model, contents: [{ role: "user", parts }], config: { temperature: 0, maxOutputTokens: 8 },
    });
    return null;
  } catch (e) {
    return short(e);
  }
}

async function tryLive(location: string, model: string): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("no answer in 15 s"), 15_000);
    const done = (s: string | null) => {
      clearTimeout(timer);
      resolve(s);
    };
    makeClient(at(location)).live.connect({
      model,
      config: { responseModalities: [Modality.AUDIO] },
      callbacks: {
        onmessage: () => {},
        onerror: (e: { message?: string }) => done(short(e?.message ?? e)),
        onclose: (e: { code?: number; reason?: string }) => done(`code ${e?.code}: ${short(e?.reason || "closed")}`),
      },
    }).then((s) => {
      done(null);
      try {
        s.close();
      } catch { /* already closing */ }
    }, (e) => done(short(e)));
  });
}

console.log(`\n${BAR}\nChaukas preflight\n${BAR}`);

// ---------------------------------------------------------------- 1. credentials
console.log("\n1. Credentials");
if (route(cfg) === "none") {
  fail("No credentials configured.");
  note(NO_CREDENTIALS_MESSAGE);
  process.exit(1);
}
pass(describeRoute(cfg));
if (cfg.useVertex) {
  const adc = process.env.GOOGLE_APPLICATION_CREDENTIALS
    || path.join(homedir(), ".config", "gcloud", "application_default_credentials.json");
  if (existsSync(adc)) pass(`Sign-in found at ${adc}`);
  else {
    fail(`No sign-in file at ${adc}`);
    note("Run:  gcloud auth application-default login");
  }
}

// ---------------------------------------------------------------- 2. what the project reports
console.log("\n2. Models the project reports");
let listed: string[] = [];
for (const config of [{ queryBase: true }, {}]) {
  try {
    const out: string[] = [];
    for await (const m of await makeClient(cfg).models.list({ config })) {
      const n = (m.name ?? "").replace(/^(publishers\/google\/)?models\//, "");
      if (n) out.push(n);
    }
    if (out.length) {
      listed = out;
      break;
    }
  } catch { /* try the other shape */ }
}
// Transcribe-only and translate-only Live models cannot call tools, so they cannot drive Chaukas.
const liveNames = listed.filter((n) => /live|realtime|native-audio/.test(n) && !/transcribe|translate/.test(n));
const flashNames = listed.filter((n) => /flash/.test(n) && !/live|realtime|image|tts|lite/.test(n));
if (listed.length) {
  pass(`${listed.length} visible. Being listed does NOT mean a region serves it.`);
  note(`live, tool-capable: ${liveNames.join(", ") || "none"}`);
  note(`flash:              ${flashNames.slice(0, 8).join(", ") || "none"}`);
} else {
  fail("Could not list models. The calls below are the real test anyway.");
}

const REGIONS = [...new Set([cfg.vertexLocation || "global", "us-central1", "asia-south1", "europe-west4"])];
const flashTries = [...new Set([cfg.secondListenModel, ...flashNames])].slice(0, 4);
const liveTries = [...new Set([cfg.liveModel, ...liveNames])].slice(0, 3);

// ---------------------------------------------------------------- 3. the second-listen model
console.log(`\n3. A text call: "${cfg.secondListenModel}" in ${cfg.vertexLocation || "global"}`);
let good: { region: string; model: string } | null = null;
const first = await tryText(cfg.vertexLocation || "global", cfg.secondListenModel);
if (first === null) {
  pass("answered");
  good = { region: cfg.vertexLocation || "global", model: cfg.secondListenModel };
} else {
  fail(first);
  const h = hint(first);
  if (h) note(h);
  console.log("\n   Sweeping regions and the names this project reports:");
  outer: for (const region of REGIONS) {
    for (const model of flashTries) {
      const err = await tryText(region, model);
      if (err === null) {
        pass(`${model} works in ${region}`);
        good = { region, model };
        break outer;
      }
      note(`✗ ${model} in ${region}`);
    }
  }
  if (!good) fail("No combination answered. The errors above say why.");
}

// ---------------------------------------------------------------- 4. audio
if (good) {
  console.log(`\n4. The same call with audio (what the second listen really does)`);
  const err = await tryText(good.region, good.model, true);
  if (err === null) pass("audio accepted");
  else {
    fail(err);
    note("That model answers text but not audio. Try another flash name from step 2.");
  }
}

// ---------------------------------------------------------------- 5. the Live model
console.log(`\n5. A Live session: "${cfg.liveModel}" in ${cfg.vertexLocation || "global"}`);
let goodLive: { region: string; model: string } | null = null;
const firstLive = await tryLive(cfg.vertexLocation || "global", cfg.liveModel);
if (firstLive === null) {
  pass("the session opened, so voice will work");
  goodLive = { region: cfg.vertexLocation || "global", model: cfg.liveModel };
} else {
  fail(firstLive);
  console.log("\n   Sweeping regions and the live names this project reports:");
  outer2: for (const region of REGIONS) {
    for (const model of liveTries) {
      const err = await tryLive(region, model);
      if (err === null) {
        pass(`${model} opens in ${region}`);
        goodLive = { region, model };
        break outer2;
      }
      note(`✗ ${model} in ${region}`);
    }
  }
  if (!goodLive) fail("No live model opened anywhere. Paste this output and we will work out why.");
}

// ---------------------------------------------------------------- what to write down
console.log(`\n${BAR}`);
if (good && goodLive && good.region === goodLive.region
  && good.model === cfg.secondListenModel && goodLive.model === cfg.liveModel
  && good.region === (cfg.vertexLocation || "global")) {
  console.log("Ready. Start the app and press Start in the browser.\n");
} else if (good && goodLive) {
  console.log("Put these in secrets.env, then run `npm run check` again:\n");
  if (good.region !== goodLive.region) {
    console.log(`  (the two models work in different regions: text in ${good.region}, voice in ${goodLive.region}.`);
    console.log(`   Use the voice one, since Live is the harder constraint.)`);
  }
  console.log(`  GOOGLE_CLOUD_LOCATION=${goodLive.region}`);
  console.log(`  LIVE_MODEL=${goodLive.model}`);
  console.log(`  SECOND_LISTEN_MODEL=${good.model}\n`);
} else {
  console.log("Paste this whole output into the chat and we will take it from there.\n");
}
