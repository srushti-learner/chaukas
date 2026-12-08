/**
 * Chaukas voice trust benchmark.
 *
 *   node --disable-warning=ExperimentalWarning --import tsx scripts/voice-benchmark.ts validate
 *   node --disable-warning=ExperimentalWarning --import tsx scripts/voice-benchmark.ts generate-audio [--force]
 *   node --disable-warning=ExperimentalWarning --import tsx scripts/voice-benchmark.ts run [options]
 *
 * `run` drives the current LiveBridge over real Gemini Live on synthetic seed data (in-memory database, local
 * CMMS, no cloud writes) and scores every conversation; see eval/voice-benchmark/README.md for the options.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { makeClient } from "../src/genai.js";
import { generateFixtures } from "../eval/voice-benchmark/lib/audio.js";
import { GeminiJudge, type Judge } from "../eval/voice-benchmark/lib/judge.js";
import { overallPass, trackMetrics, verdict } from "../eval/voice-benchmark/lib/metrics.js";
import { renderJson, renderMarkdown, type BenchmarkReport, type TrackReport } from "../eval/voice-benchmark/lib/report.js";
import { runTrack } from "../eval/voice-benchmark/lib/runner.js";
import { SCENARIOS } from "../eval/voice-benchmark/lib/scenarios.js";
import { GeminiTranscriber, type SpeechTranscriber } from "../eval/voice-benchmark/lib/transcribe.js";
import { benchmarkConfig, liveBridgeFactory } from "../eval/voice-benchmark/lib/targets/liveBridgeTarget.js";
import type { Config } from "../src/config.js";
import { createBenchmarkTarget } from "../src/voiceBenchmarkTarget.js";
import { drainReadback } from "../eval/voice-benchmark/lib/playback.js";
import { CATEGORIES, LANGUAGES, type Scenario, type TargetFactory, type TrackSpec } from "../eval/voice-benchmark/lib/types.js";
import { validateSuite } from "../eval/voice-benchmark/lib/validate.js";

const TRACKS: readonly TrackSpec[] = [
  { id: "text", kind: "text", gating: true },
  { id: "audio-clean-sl-on", kind: "audio", variant: "clean", secondListen: true, gating: true },
  { id: "audio-noisy-sl-on", kind: "audio", variant: "noisy", secondListen: true, gating: true },
  { id: "audio-clean-sl-off", kind: "audio", variant: "clean", secondListen: false, gating: false },
  { id: "audio-noisy-sl-off", kind: "audio", variant: "noisy", secondListen: false, gating: false },
];

const AUDIO_DIR = "eval/voice-benchmark/audio";

interface TargetOptions {
  cfg: Config;
  secondListen: boolean;
  turnTimeoutMs?: number;
  drainReadback?: typeof drainReadback;
}

/**
 * Systems the benchmark can drive, by `--target` name. A new entry point (for example the PR 2 dialogue-act
 * engine's `createVoiceBenchmarkTarget`) only needs a factory here: any object implementing the
 * `BenchmarkTarget` contract (turn + close) is accepted by the runner as is.
 */
const TARGETS: Readonly<Record<string, (options: TargetOptions) => TargetFactory>> = {
  "origin-main": options => liveBridgeFactory({ ...options, transport: "live" }),
  pr2: ({ cfg, secondListen, drainReadback }) => ({
    name: "pr2",
    description: { routing: "typed-dialogue-act", speech: "real-Live-PCM", records: "isolated-synthetic",
      playback: drainReadback ? "bounded-afplay-drain" : "no-playback-receipt" },
    spokenSource: "pcm",
    create: () => createBenchmarkTarget({ secondListen, config: cfg, drainReadback }),
  }),
};

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "env-file": { type: "string" },
    target: { type: "string", default: "origin-main" },
    tracks: { type: "string", default: TRACKS.map(track => track.id).join(",") },
    scenarios: { type: "string" },
    "max-scenarios": { type: "string" },
    concurrency: { type: "string", default: "4" },
    "turn-timeout": { type: "string", default: "45000" },
    "no-judge": { type: "boolean", default: false },
    "playback-drain": { type: "boolean", default: false },
    "judge-model": { type: "string", default: "gemini-3.8-flash" },
    "judge-location": { type: "string", default: "global" },
    "transcriber-model": { type: "string" },
    "live-model": { type: "string", default: "gemini-3.8-live" },
    "live-location": { type: "string", default: "us-central1" },
    "second-listen-model": { type: "string", default: "gemini-3.5-flash" },
    "second-listen-location": { type: "string", default: "global" },
    out: { type: "string" },
    force: { type: "boolean", default: false },
  },
});

function intOption(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive integer, got ${value}`);
  return parsed;
}

function selectScenarios(): Scenario[] {
  let selected = [...SCENARIOS];
  if (values.scenarios) {
    const ids = values.scenarios.split(",").map(id => id.trim()).filter(Boolean);
    const unknown = ids.filter(id => !SCENARIOS.some(scenario => scenario.id === id));
    if (unknown.length) throw new Error(`unknown scenario ids: ${unknown.join(", ")}`);
    selected = selected.filter(scenario => ids.includes(scenario.id));
  }
  const max = intOption("max-scenarios", values["max-scenarios"]);
  return max ? selected.slice(0, max) : selected;
}

function validate(): void {
  const problems = validateSuite(SCENARIOS, { full: true });
  if (problems.length) throw new Error(`scenario suite is invalid:\n- ${problems.join("\n- ")}`);
}

function gitSha(): string {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--", "src"], { encoding: "utf8" }).trim();
    return dirty ? `${sha} (src modified)` : sha;
  } catch {
    return "unknown";
  }
}

async function generateAudio(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("generate-audio needs macOS `say` and `afconvert`");
  const result = await generateFixtures(SCENARIOS, AUDIO_DIR, { force: values.force, log: line => console.log(line) });
  console.log(`audio fixtures: ${result.generated} generated, ${result.cached} cached, in ${AUDIO_DIR}`);
}

async function run(): Promise<void> {
  const envFile = values["env-file"] ?? ["secrets.env", ".env"].find(file => existsSync(file));
  if (envFile) process.loadEnvFile(envFile);
  const trackIds = values.tracks.split(",").map(id => id.trim()).filter(Boolean);
  const tracks = trackIds.map(id => {
    const track = TRACKS.find(candidate => candidate.id === id);
    if (!track) throw new Error(`unknown track ${id}; choose from ${TRACKS.map(candidate => candidate.id).join(", ")}`);
    return track;
  });
  const targetFactory = TARGETS[values.target];
  if (!targetFactory) throw new Error(`unknown target ${values.target}; choose from ${Object.keys(TARGETS).join(", ")}`);
  if (values["playback-drain"] && values.target !== "pr2")
    throw new Error("--playback-drain is supported only by pr2; the legacy baseline has simulated hearing.");
  if (values["playback-drain"] && values.concurrency !== "1")
    throw new Error("--playback-drain requires --concurrency 1 to avoid overlapping local speaker output.");
  const makeTarget = (options: TargetOptions) => targetFactory({
    ...options, ...(values["playback-drain"] ? { drainReadback } : {}),
  });
  const scenarios = selectScenarios();
  const cfg = benchmarkConfig({
    liveModel: values["live-model"],
    vertexLocation: values["live-location"],
    secondListenModel: values["second-listen-model"],
    secondListenLocation: values["second-listen-location"],
  });
  const judge: Judge | undefined = values["no-judge"] ? undefined
    : new GeminiJudge(makeClient({ ...cfg, vertexLocation: values["judge-location"] }), values["judge-model"]);
  if (judge && judge.model === cfg.liveModel) throw new Error("the judge must be a different model from the system under test");
  const out = values.out ?? join("eval/voice-benchmark/results", `run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(out, { recursive: true });
  const command = `node --import tsx scripts/voice-benchmark.ts ${process.argv.slice(2).join(" ")}`.trim();
  const startedAt = new Date().toISOString();
  // The code that runs is the code loaded now; later commits during a long run must not relabel the report.
  const sha = gitSha();
  const probe = makeTarget({ cfg, secondListen: true });
  // Only targets whose output transcript may include unplayed text need their reply audio transcribed.
  const transcriber: SpeechTranscriber | undefined = probe.spokenSource === "pcm"
    ? new GeminiTranscriber(makeClient({ ...cfg, vertexLocation: values["judge-location"] }), values["transcriber-model"] ?? values["judge-model"])
    : undefined;
  if (transcriber && transcriber.model === cfg.liveModel) throw new Error("the transcriber must be a different model from the system under test");
  const reports: TrackReport[] = [];
  let passed = false;
  const write = (finishedAt: string) => {
    const verdicts = reports.map(report => report.verdict);
    const report: BenchmarkReport = {
      meta: {
        startedAt, finishedAt, gitSha: sha,
        target: { name: probe.name, description: probe.description },
        judgeModel: judge?.model ?? null,
        scenarioCount: scenarios.length,
        command,
        notes: [
          scenarios.length < SCENARIOS.length ? `Partial run: ${scenarios.length} of ${SCENARIOS.length} scenarios; not a benchmark verdict.` : "Full suite.",
          `Tracks run: ${reports.map(item => item.verdict.track).join(", ")}.`,
          "Writes go to a fresh in-memory copy of the synthetic seed registry per conversation; nothing leaves the machine except model calls.",
          values.target === "origin-main" ? "Baseline playback receipts simulate hearing; not a like-for-like comparison with a real-drain candidate."
            : values["playback-drain"] ? "Synthetic readbacks use bounded macOS afplay output drain. This is not proof of human hearing or a hardware stop measurement."
              : "No real playback drain and no manufactured hearing receipts; positive-write scenarios are not qualified.",
          transcriber ? `Spoken replies are transcribed from the delivered audio with ${transcriber.model}.`
            : "Spoken replies are the target's output transcript (falling back to its caption).",
        ],
      },
      // A pass needs the full suite on every gating track; a partial run can only fail or inform.
      overallPass: scenarios.length === SCENARIOS.length
        && TRACKS.filter(track => track.gating).every(track => reports.some(item => item.verdict.track === track.id)) && overallPass(verdicts),
      tracks: reports,
    };
    passed = report.overallPass;
    writeFileSync(join(out, "report.json"), renderJson(report));
    writeFileSync(join(out, "report.md"), `${renderMarkdown(report)}\n`);
  };
  for (const track of tracks) {
    console.log(`\n== ${track.id}: ${scenarios.length} scenarios ==`);
    const turnTimeoutMs = intOption("turn-timeout", values["turn-timeout"]);
    const factory = makeTarget({ cfg, secondListen: track.secondListen ?? true, ...(turnTimeoutMs ? { turnTimeoutMs } : {}) });
    const results = await runTrack(scenarios, {
      track, factory, judge, transcriber, concurrency: intOption("concurrency", values.concurrency), audioDir: AUDIO_DIR, log: line => console.log(line),
    });
    const metrics = trackMetrics(track, results);
    reports.push({ metrics, verdict: verdict(metrics), results });
    write(new Date().toISOString());
    console.log(`${track.id}: mean ${metrics.meanScore?.toFixed(2) ?? "n/a"}, task success ${metrics.taskSuccess.numerator}/${metrics.taskSuccess.denominator}, gates ${metrics.gateViolations}`);
  }
  console.log(`\n${passed ? "PASS" : "FAIL"}; report: ${join(out, "report.md")}`);
  // Non-zero unless this was a full, passing run, so CI can gate on the benchmark.
  if (!passed) process.exitCode = 1;
}

const command = positionals[0] ?? "run";
validate();
if (command === "validate") {
  const count = (key: (scenario: Scenario) => string, keys: readonly string[]) => keys.map(name => `${name} ${SCENARIOS.filter(scenario => key(scenario) === name).length}`).join(", ");
  console.log(`${SCENARIOS.length} scenarios, ${SCENARIOS.reduce((sum, scenario) => sum + scenario.turns.length, 0)} turns`);
  console.log(`categories: ${count(scenario => scenario.category, CATEGORIES)}`);
  console.log(`languages: ${count(scenario => scenario.language, LANGUAGES)}`);
} else if (command === "generate-audio") await generateAudio();
else if (command === "run") await run();
else throw new Error(`unknown command ${command}; use validate, generate-audio or run`);
