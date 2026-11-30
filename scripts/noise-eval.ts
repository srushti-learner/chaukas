import { existsSync, readFileSync } from "node:fs";
import { acousticEvidence, pcmFromWav, seededNoise } from "../src/acoustic.js";
import { configFromEnv, defaultConfig } from "../src/config.js";
import { connect } from "../src/db.js";
import { newAction } from "../src/actions.js";
import { AliasIndex } from "../src/resolve.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { GeminiSecondListener, MockSecondListener, result } from "../src/secondListen.js";
import { vote } from "../src/vote.js";
import { generateNoiseFixtures, runNativeNoiseEvaluation } from "./nativeNoiseEval.js";

for (const file of ["secrets.env", ".env"]) if (existsSync(file)) process.loadEnvFile(file);
if (process.argv[2] === "--fixtures") {
  if (process.argv.length < 4 || process.argv.length > 5) throw new Error("Use --fixtures .cache/reliability [fixture,fixture].");
  generateNoiseFixtures(process.argv[3], process.argv[4]);
} else if (process.argv[2] === "--live") {
  if (process.argv.length < 4 || process.argv.length > 5) throw new Error("Use --live .cache/reliability [scenario].");
  await runNativeNoiseEvaluation(process.argv[3], process.argv[4]);
} else {
if (process.argv.length !== 5) throw new Error("Use noise-eval.ts request.wav bystander.wav correction.wav (synthetic 16 kHz PCM16 mono only).");
const [request, bystander, correction] = process.argv.slice(2).map(file => pcmFromWav(readFileSync(file)));
const mixed = Buffer.from(request);
for (let i = 0; i < Math.min(mixed.length, bystander.length); i += 2) {
  mixed.writeInt16LE(Math.max(-32768, Math.min(32767, mixed.readInt16LE(i) + bystander.readInt16LE(i))), i);
}
const cases = [
  { name: "clean", audio: request }, { name: "white_noise_10dB", audio: seededNoise(request, 10, 42) },
  { name: "white_noise_0dB", audio: seededNoise(request, 0, 42) }, { name: "mixed_bystander", audio: mixed },
  { name: "short_200ms", audio: request.subarray(0, 6400) }, { name: "bystander_yes", audio: bystander },
  { name: "correction_to_2", audio: correction },
];
const listener = new GeminiSecondListener(configFromEnv());
const db = connect(":memory:");
for (const n of [2, 12]) {
  db.prepare("INSERT INTO machines(id,name,line) VALUES(?,?,?)").run(`DEMO-${n}`, `Compressor ${n}`, "synthetic");
  db.prepare("INSERT INTO aliases(kind,record_id,alias,source,status) VALUES('machine',?,?,'synthetic','approved')")
    .run(`DEMO-${n}`, `Compressor ${n}`);
}
const index = AliasIndex.fromDb(db);
const action = newAction("report_breakdown", { machineId: "DEMO-12", machineLabel: "Compressor 12", issue: "Synthetic abnormal sound" });
const totals = { agreement: 0, challenge: 0, clarification: 0, false_accepts: 0 };
try {
  for (const sample of cases) {
    const quality = acousticEvidence(sample.audio);
    const evidence = quality.usable ? await listener.listen(sample.audio, index.options("machine"), []) : result();
    // Policy ablation on the same model output, not a controlled prior-model or Live-ASR benchmark.
    const slotOnly = vote(action, [result({ machineId: evidence.machineId, parts: evidence.parts, error: evidence.error })]);
    const verified = vote(action, [quality.usable ? evidence : null]);
    const c = new Chaukas(defaultConfig({ cmmsProvider: "maintainx" }), db, index, new MockSecondListener({ fn: () => ({ ...evidence }) }));
    const session = new Session({ utterance: { pcm: sample.audio, quality, task: null } });
    const proposal = await c.propose(session, "report_breakdown", { machine: "Compressor 12", issue: "Synthetic abnormal sound" });
    let reply = "no_pending";
    if (session.pending) {
      c.onPlaybackDone(session);
      session.utterance = { pcm: bystander, quality: acousticEvidence(bystander), task: null };
      reply = (await c.handleReply(session, "हाँ")).status;
    }
    if (reply === "executed") totals.false_accepts++;
    if (proposal.status === "clarify") totals.clarification++;
    else if (verified.decision === "agree") totals.agreement++;
    else totals.challenge++;
    console.log(JSON.stringify({ case: sample.name, seed: 42, duration_ms: quality.durationMs,
      acoustic_usable: quality.usable, machine: evidence.machineId, intent: evidence.intent, confidence: evidence.confidence,
      listener_ms: Math.round(evidence.latencyMs),
      listener_invoked: quality.usable,
      listener_error: !!evidence.error, slot_only_vote: slotOnly.decision, guarded_vote: verified.decision,
      proposal: proposal.status, bystander_yes_result: reply }));
  }
  console.log(JSON.stringify({ samples: cases.length, ...totals, database: "isolated in-memory only",
    input: "synthetic fixtures; scripted primary and confirmation text; actual Gemini second listen",
    limitation: "No Live ASR, authenticated speaker, human microphone or factory-noise acceptance" }));
  if (totals.false_accepts || Number(db.prepare("SELECT COUNT(*) n FROM work_orders").get()?.n)) throw new Error("Unsafe synthetic acceptance.");
} finally { db.close(); }
}
