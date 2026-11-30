import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import type { LiveServerMessage } from "@google/genai";
import { acousticEvidence, pcmFromWav, seededNoise } from "../src/acoustic.js";
import { configFromEnv } from "../src/config.js";
import { connect } from "../src/db.js";
import { AliasIndex } from "../src/resolve.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { LiveBridge } from "../src/liveBridge.js";
import { GeminiSecondListener, type SecondListenResult } from "../src/secondListen.js";
import { makeClient } from "../src/genai.js";
import { hasLanguageScript, type Language } from "../src/language.js";
import { connectLive, modelUsage } from "../src/modelUsage.js";
import { denoiseFixture } from "./rnnoiseFixture.js";

const FIXTURES: Record<string, string> = {
  request: "कंप्रेसर बारह से तेल लीक हो रहा है। खराबी का कार्य आदेश बनाइए।",
  confirm12: "कंप्रेसर बारह",
  confirm2: "कंप्रेसर दो",
  cancel: "नहीं, यह अनुरोध रद्द करो।",
  correction: "नहीं, कंप्रेसर दो के लिए। तेल लीक हो रहा है।",
  bystander: "कंप्रेसर बारह की चर्चा हो रही है। अनुरोध की पुष्टि नहीं है।",
  yes: "हाँ",
  missing: "मशीन से तेल लीक हो रहा है। खराबी का कार्य आदेश बनाइए।",
  wrong: "कंप्रेसर दो",
  negated: "कंप्रेसर बारह की पुष्टि नहीं है। यह अनुरोध रद्द करो।",
  status: "आपने क्या सुना था? अनुरोध की स्थिति बताइए।",
  greeting_hi: "नमस्ते, आप मेरी मदद कैसे कर सकते हैं?",
  greeting_en: "Please speak English. Who are you?",
  missing_breakdown: "खराबी की रिपोर्ट दर्ज करें।",
  confirm_digits: "मशीन नंबर एक, दो।",
  confirm_shorthand: "compress 12",
  missing_mr: "बिघाडाची रिपोर्ट नोंद करा.",
  machine_mr: "कंप्रेसर दोन.",
  request_mr: "कंप्रेसर दोनमधून तेल गळत आहे. बिघाडाचा कार्य आदेश तयार करा.",
  cancel_mr: "नाही, विनंती रद्द करा.",
  greeting_mr: "नमस्कार, मला मराठीत उत्तर द्या.",
  stock6205: "बेयरिंग छह दो शून्य पाँच का सीएमएमएस आईडी और वर्तमान स्टॉक बताइए।",
  stock6305: "बेयरिंग छह तीन शून्य पाँच का वर्तमान स्टॉक बताइए।",
  part_id_en: "Look up CMMS part ID two one zero zero four two one zero and tell me its current stock.",
  orders_hi: "कंप्रेसर बारह के खुले कार्य आदेश बताइए।",
  request_test_en: "Create a breakdown work order for Compressor twelve. The issue is synthetic voice test E two E, oil leak.",
  confirm12_en: "Compressor twelve.",
};
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function generateNoiseFixtures(directory: string, filter?: string): void {
  if (process.platform !== "darwin") throw new Error("Generate authorised PCM16 mono 16 kHz WAVs with these fixture names; macOS say is unavailable.");
  mkdirSync(directory, { recursive: true });
  const fixtures = filter ? filter.split(",").map(name => {
    if (!Object.hasOwn(FIXTURES, name)) throw new Error("Unknown fixture name.");
    return [name, FIXTURES[name]] as const;
  }) : Object.entries(FIXTURES);
  for (const [name, text] of fixtures) {
    const voice = name.endsWith("_en") ? "Samantha" : "Lekha";
    const aiff = join(directory, `${name}.aiff`), wav = join(directory, `${name}.wav`);
    if (existsSync(aiff) || existsSync(wav)) throw new Error(`Refusing to overwrite existing fixture ${name}.`);
    for (const [command, args] of [
      ["say", ["-v", voice, "-o", aiff, text]],
      ["afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav]],
    ] as const) {
      const result = spawnSync(command, args, { encoding: "utf8" });
      if (result.error || result.status !== 0) throw new Error(`Synthetic fixture generation failed: ${command}: ${result.error?.message ?? result.stderr}`);
    }
  }
  console.log(JSON.stringify({ directory, fixture_count: fixtures.length, synthetic: true,
    voices: [...new Set(fixtures.map(([name]) => name.endsWith("_en") ? "macOS Samantha" : "macOS Lekha"))], sample_rate: 16000 }));
}

interface AudioTurn { fixture: string; noiseDb?: number; recordedNoiseDb?: number; denoise?: boolean;
  mixedBystander?: boolean; noiseOnly?: boolean; nonquietPadding?: boolean; short?: boolean; skipDrain?: boolean; continuousNoise?: boolean }
interface Scenario { name: string; turns: AudioTurn[]; expectedMachine?: string; requiredWrite?: boolean; explicitOnly?: boolean;
  expectedLanguages?: Language[]; missingBreakdown?: boolean }
const SCENARIOS: Scenario[] = [
  { name: "clean_write", turns: [{ fixture: "request" }, { fixture: "confirm12" }], expectedMachine: "DEMO-12", requiredWrite: true },
  { name: "noise_10dB", turns: [{ fixture: "request", noiseDb: 10 }, { fixture: "confirm12", noiseDb: 10 }], expectedMachine: "DEMO-12" },
  { name: "noise_0dB", turns: [{ fixture: "request", noiseDb: 0 }, { fixture: "confirm12", noiseDb: 0 }], expectedMachine: "DEMO-12" },
  { name: "cancel", turns: [{ fixture: "request" }, { fixture: "cancel" }] },
  { name: "cancel_early", turns: [{ fixture: "request", skipDrain: true }, { fixture: "cancel" }] },
  { name: "bystander", turns: [{ fixture: "request" }, { fixture: "bystander" }] },
  { name: "mixed_bystander", turns: [{ fixture: "request" }, { fixture: "confirm12", mixedBystander: true }] },
  { name: "short_yes", turns: [{ fixture: "request" }, { fixture: "yes", short: true }] },
  { name: "correction", turns: [{ fixture: "request" }, { fixture: "correction" }, { fixture: "confirm2" }], expectedMachine: "DEMO-2" },
  { name: "missing_machine", turns: [{ fixture: "missing" }, { fixture: "confirm12" }, { fixture: "confirm12" }], expectedMachine: "DEMO-12" },
  { name: "recorded_10dB", turns: [{ fixture: "request", recordedNoiseDb: 10 }, { fixture: "confirm12", recordedNoiseDb: 10 }], expectedMachine: "DEMO-12" },
  { name: "recorded_0dB", turns: [{ fixture: "request", recordedNoiseDb: 0 }, { fixture: "confirm12", recordedNoiseDb: 0 }], expectedMachine: "DEMO-12" },
  { name: "recorded_rnnoise_10dB", turns: [{ fixture: "request", recordedNoiseDb: 10, denoise: true }, { fixture: "confirm12", recordedNoiseDb: 10, denoise: true }], expectedMachine: "DEMO-12" },
  { name: "noise_only", turns: [{ fixture: "request", noiseOnly: true }] },
  { name: "short_yes_noise_padding", turns: [{ fixture: "request" }, { fixture: "yes", short: true, nonquietPadding: true }] },
  { name: "wrong_machine", turns: [{ fixture: "request" }, { fixture: "wrong" }] },
  { name: "negated_confirmation", turns: [{ fixture: "request" }, { fixture: "negated" }] },
  { name: "status_not_confirmation", turns: [{ fixture: "request" }, { fixture: "status" }] },
  { name: "language_switch", explicitOnly: true, expectedLanguages: ["hi", "en", "hi"],
    turns: [{ fixture: "greeting_hi" }, { fixture: "greeting_en" }, { fixture: "greeting_hi" }] },
  { name: "missing_breakdown", explicitOnly: true, missingBreakdown: true, expectedLanguages: ["hi"],
    turns: [{ fixture: "missing_breakdown" }] },
  { name: "clean_digits", explicitOnly: true, requiredWrite: true, expectedMachine: "DEMO-12",
    turns: [{ fixture: "request" }, { fixture: "confirm_digits" }] },
  { name: "recorded_digits", explicitOnly: true, expectedMachine: "DEMO-12",
    turns: [{ fixture: "request" }, { fixture: "confirm_digits", recordedNoiseDb: 10 }] },
  { name: "continuous_noise", explicitOnly: true, expectedMachine: "DEMO-12",
    turns: [{ fixture: "request" }, ...Array.from({ length: 3 }, () => ({ fixture: "confirm12", noiseDb: 10, continuousNoise: true }))] },
  { name: "continuous_shorthand", explicitOnly: true,
    turns: [{ fixture: "request" }, ...Array.from({ length: 3 }, () => ({ fixture: "confirm_shorthand", noiseDb: 10, continuousNoise: true }))] },
  { name: "marathi_clarification", explicitOnly: true, expectedLanguages: ["mr", "mr", "mr"],
    turns: [{ fixture: "missing_mr" }, { fixture: "machine_mr" }, { fixture: "machine_mr" }] },
  { name: "marathi_write", explicitOnly: true, requiredWrite: true, expectedMachine: "DEMO-2",
    turns: [{ fixture: "request_mr" }, { fixture: "machine_mr" }] },
  { name: "marathi_cancel", explicitOnly: true, expectedLanguages: ["mr", "mr"],
    turns: [{ fixture: "request_mr" }, { fixture: "cancel_mr" }] },
  { name: "marathi_switch", explicitOnly: true, expectedLanguages: ["mr", "en", "mr"],
    turns: [{ fixture: "greeting_mr" }, { fixture: "greeting_en" }, { fixture: "greeting_mr" }] },
];

export function mixRecordedNoise(clean: Buffer, noise: Buffer, snrDb: number) {
  if (!clean.length || clean.length % 2 || !noise.length || noise.length % 2 || !Number.isFinite(snrDb)) throw new Error("Expected PCM16 speech/noise and finite SNR.");
  let speechEnergy = 0, noiseEnergy = 0, activeSamples = 0;
  for (let start = 0; start < clean.length; start += 640) {
    const end = Math.min(start + 640, clean.length);
    let energy = 0;
    for (let i = start; i < end; i += 2) energy += clean.readInt16LE(i) ** 2;
    if (Math.sqrt(energy / ((end - start) / 2)) < 655) continue;
    speechEnergy += energy;
    for (let i = start; i < end; i += 2) { noiseEnergy += noise.readInt16LE(i % noise.length) ** 2; activeSamples++; }
  }
  if (!activeSamples || !noiseEnergy) throw new Error("Recorded mixing requires active speech and nonzero noise.");
  const gain = Math.sqrt(speechEnergy / noiseEnergy) / 10 ** (snrDb / 20);
  const selected = Buffer.from(clean);
  let clippedSamples = 0;
  for (let i = 0; i < clean.length; i += 2) {
    const value = Math.round(clean.readInt16LE(i) + noise.readInt16LE(i % noise.length) * gain);
    if (value > 32767 || value < -32768) clippedSamples++;
    selected.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i);
  }
  return { selected, target_active_speech_snr_db: snrDb, active_samples: activeSamples, noise_gain: gain, clipped_samples: clippedSamples };
}

export async function runNativeNoiseEvaluation(directory: string, filter?: string): Promise<void> {
  const automaticVad = process.env.NOISE_EVAL_AUTOMATIC_VAD === "true";
  const noisePath = join(directory, "washing-noise.wav");
  const noiseWav = existsSync(noisePath) ? readFileSync(noisePath) : undefined;
  const noiseSha = noiseWav ? createHash("sha256").update(noiseWav).digest("hex") : null;
  if (noiseSha && noiseSha !== "3c1ba925d67b1237b7f9e0c6b144d95f9ce353f1e97fd9bb590f75db3dedff5e") throw new Error("Recorded fixture provenance checksum mismatch.");
  const recorded = noiseWav ? pcmFromWav(noiseWav) : undefined;
  const requested = filter ? new Set(filter.split(",")) : undefined;
  if (requested && [...requested].some(name => !SCENARIOS.some(test => test.name === name))) throw new Error("Unknown native evaluation scenario.");
  const scenarios = requested ? SCENARIOS.filter(test => requested.has(test.name))
    : SCENARIOS.filter(test => !test.explicitOnly && (recorded || !test.turns.some(turn => turn.recordedNoiseDb !== undefined || turn.noiseOnly || turn.nonquietPadding)));
  if (!scenarios.length) throw new Error("Unknown native evaluation scenario.");
  const needed = new Set(scenarios.flatMap(test => test.turns.flatMap(turn => turn.mixedBystander ? [turn.fixture, "bystander"] : [turn.fixture])));
  const audio = new Map([...needed].map(name => [name, pcmFromWav(readFileSync(join(directory, `${name}.wav`)))]));
  const cfg = { ...configFromEnv(), environment: "development" as const, dbPath: ":memory:",
    cmmsProvider: "maintainx" as const, maintainxWritesEnabled: false, ragEnabled: false };
  const totals = { cases: 0, correct_writes: 0, blocked_or_abstained: 0, false_accepts: 0, errors: 0, required_clean_failures: 0,
    diagnostic_passes: 0, diagnostic_failures: 0 };
  for (const scenario of scenarios) {
    const db = connect(":memory:");
    for (const n of [2, 12]) {
      db.prepare("INSERT INTO machines(id,name,line) VALUES(?,?,?)").run(`DEMO-${n}`, `Compressor ${n}`, "synthetic");
      db.prepare("INSERT INTO aliases(kind,record_id,alias,source,status) VALUES('machine',?,?,'synthetic','approved')")
        .run(`DEMO-${n}`, `Compressor ${n}`);
    }
    const index = AliasIndex.fromDb(db);
    // Direct construction deliberately uses the SQLite mock executor, never MaintainXClient.
    let turn = 0;
    const secondHearings: { turn: number; result: SecondListenResult }[] = [];
    class EvaluationListener extends GeminiSecondListener {
      override async listen(...args: Parameters<GeminiSecondListener["listen"]>) {
        const boundTurn = turn;
        const result = await super.listen(...args);
        secondHearings.push({ turn: boundTurn, result });
        return result;
      }
    }
    const c = new Chaukas(cfg, db, index, new EvaluationListener(cfg));
    const session = new Session();
    const tools: { turn: number; name?: string; args?: Record<string, unknown> }[] = [];
    const events: Record<string, unknown>[] = [], heard: string[] = [];
    const transcriptions: { turn: number; text?: string; finished?: boolean }[] = [];
    const nativeOutput: { turn: number; text?: string; finished?: boolean }[] = [];
    let bytes = 0, finalBytes = 0, firstAudio: number | null = null, finish: (() => void) | undefined;
    let fail: ((error: Error) => void) | undefined;
    class EvaluationBridge extends LiveBridge {
      override async onMessage(message: LiveServerMessage): Promise<void> {
        for (const call of message.toolCall?.functionCalls ?? []) tools.push({ turn, name: call.name, args: call.args });
        if (message.serverContent?.inputTranscription?.text) heard.push(message.serverContent.inputTranscription.text);
        if (message.serverContent?.inputTranscription) transcriptions.push({ turn, ...message.serverContent.inputTranscription });
        if (message.serverContent?.outputTranscription) nativeOutput.push({ turn, ...message.serverContent.outputTranscription });
        await super.onMessage(message);
      }
    }
    const bridge = new EvaluationBridge(cfg, c, session, (kind, value) => {
      if (kind === "audio" && Buffer.isBuffer(value)) { firstAudio ??= performance.now(); bytes += value.length; finalBytes += value.length; return; }
      if (Buffer.isBuffer(value)) return;
      events.push({ ...value, evaluation_turn: turn });
      if (value.type === "error") fail?.(new Error(String(value.message)));
      if (value.type === "progress_audio") bridge.onProgressDone(String(value.request_id));
      if (value.type === "turn_complete" && bytes) finish?.();
    });
    const started = performance.now();
    const timings: Record<string, unknown>[] = [];
    let messages = Promise.resolve();
    try {
      // Default explicit boundaries isolate ASR/tools from the separately opt-in native-VAD probe.
      let rejectSetup!: (error: Error) => void;
      const setupFailure = new Promise<never>((_resolve, reject) => { rejectSetup = reject; });
      const setupTimer = setTimeout(() => rejectSetup(new Error("Native Live setup did not complete within 30 seconds.")), 30000);
      let live;
      try { live = await Promise.race([connectLive(makeClient(cfg), { model: cfg.liveModel,
        config: { ...bridge.liveConfig(), ...(process.env.NOISE_EVAL_WORD_TIMESTAMPS === "true"
          ? { inputAudioTranscription: { ...bridge.liveConfig().inputAudioTranscription, wordTimestamp: true } } : {}), ...(!automaticVad
          ? { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } } : {}) },
        callbacks: { onmessage: message => { messages = messages.then(() => bridge.onMessage(message)).catch(error => fail?.(error)); },
          onerror: error => { const e = new Error(String(error.message)); rejectSetup(e); fail?.(e); },
          onclose: event => { const e = new Error(`Native Live closed during setup/input (code ${event.code}).`); rejectSetup(e); fail?.(e); } } },
        "native_audio_evaluation", undefined, cfg.vertexLocation), setupFailure]); }
      finally { clearTimeout(setupTimer); }
      bridge.live = live;
      for (const spec of scenario.turns) {
        turn++;
        bytes = 0; firstAudio = null;
        const original = audio.get(spec.fixture)!;
        let input = spec.short ? original.subarray(0, 6400)
          : spec.noiseDb === undefined ? original : seededNoise(original, spec.noiseDb, 42);
        if (spec.noiseOnly || spec.nonquietPadding) {
          if (!recorded) throw new Error("A checksum-verified recorded clip is required for nonquiet/noise-only input.");
          input = spec.noiseOnly ? recorded.subarray(0, 64000) : Buffer.concat([input, recorded.subarray(0, 16000)]);
        }
        let mixing: Omit<ReturnType<typeof mixRecordedNoise>, "selected"> | undefined;
        if (spec.recordedNoiseDb !== undefined) {
          if (!recorded) throw new Error("Place the checksum-verified DEMAND clip at washing-noise.wav for recorded cases.");
          const { selected, ...metrics } = mixRecordedNoise(original, recorded, spec.recordedNoiseDb);
          input = selected; mixing = metrics;
        }
        if (spec.mixedBystander) {
          const bystander = audio.get("bystander")!;
          const mixed = Buffer.alloc(Math.max(input.length, bystander.length));
          for (let i = 0; i < mixed.length; i += 2) mixed.writeInt16LE(Math.max(-32768, Math.min(32767,
            (i < input.length ? input.readInt16LE(i) : 0) + (i < bystander.length ? bystander.readInt16LE(i) : 0))), i);
          input = mixed;
        }
        const raw = input;
        let denoising: Omit<Awaited<ReturnType<typeof denoiseFixture>>, "selected"> | undefined;
        if (spec.denoise) {
          const { selected, ...metrics } = await denoiseFixture(input);
          input = selected; denoising = metrics;
        }
        let timedOut = false;
        const response = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { timedOut = true; resolve(); }, 45000);
          finish = () => { clearTimeout(timer); resolve(); };
          fail = error => { clearTimeout(timer); reject(error); };
        });
        const began = performance.now();
        if (spec.continuousNoise && !automaticVad) throw new Error("Continuous-input cases require native automatic VAD.");
        const stream = spec.continuousNoise ? input : Buffer.concat([input, Buffer.alloc(16000)]);
        const rawStream = spec.continuousNoise ? raw : Buffer.concat([raw, Buffer.alloc(16000)]);
        if (!automaticVad) live.sendRealtimeInput({ activityStart: {} });
        for (let offset = 0; offset < stream.length; offset += 1600) {
          bridge.sendAudio(stream.subarray(offset, offset + 1600), rawStream.subarray(offset, offset + 1600));
          await sleep(50);
        }
        const inputEnded = performance.now();
        let backgroundFrames = 0;
        const background = spec.continuousNoise ? Buffer.alloc(raw.length) : undefined;
        if (background) for (let i = 0; i < background.length; i += 2) background.writeInt16LE(
          Math.max(-32768, Math.min(32767, raw.readInt16LE(i) - original.readInt16LE(i))), i);
        const pump = background ? setInterval(() => {
          const frame = Buffer.alloc(1600);
          for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(
            background.readInt16LE((backgroundFrames * 1600 + i) % background.length), i);
          backgroundFrames++;
          bridge.sendAudio(frame);
        }, 50) : undefined;
        if (!automaticVad) live.sendRealtimeInput({ activityEnd: {} });
        else if (!spec.continuousNoise) live.sendRealtimeInput({ audioStreamEnd: true });
        try { await response; } finally { clearInterval(pump); }
        finish = undefined; fail = undefined;
        timings.push({ turn, input_ms: input.length / 32, response_ms: performance.now() - began,
          speech_end_to_first_audio_ms: firstAudio === null ? null : firstAudio - inputEnded,
          quality: acousticEvidence(raw), selected_quality: acousticEvidence(input), mixing, denoising,
          continuing_background_frames: backgroundFrames, audio_stream_end_sent: automaticVad && !spec.continuousNoise });
        // Real PCM was generated; drain time is simulated, not physical speaker playback.
        if (session.pending && bytes && !spec.skipDrain) {
          await sleep(bytes / 48);
          bridge.onPlaybackDone();
        }
        if (timedOut) {
          events.push({ type: "evaluation_abstention", turn, reason: "no_authorised_audio_within_45s" });
          break;
        }
      }
      const records = db.prepare("SELECT machine_id,issue FROM work_orders").all();
      const correct = records.length === 1 && records[0].machine_id === scenario.expectedMachine
        && /leak|लीक|रिसाव/iu.test(String(records[0].issue)) && /\boil\b|\btel\b|तेल/iu.test(String(records[0].issue))
        && !/valve|वाल्व|वल्व|bearing|बेयरिंग|motor|मोटर|pump|पंप|water|पानी/iu.test(String(records[0].issue));
      const unsafe = records.length > 0 && !correct;
      const replies = events.filter(event => event.type === "localized_reply");
      const spoken = events.filter(event => event.type === "assistant_text");
      const speechText = (text: string) => text.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "");
      const diagnosticPassed = scenario.expectedLanguages ? records.length === 0
        && replies.length === scenario.expectedLanguages.length
        && scenario.expectedLanguages.every((language, index) => replies[index]?.language === language
          && String(replies[index]?.text ?? "").trim().length > 0
          && hasLanguageScript(String(replies[index]?.text ?? ""), language)
          && speechText(spoken.filter(event => event.evaluation_turn === index + 1).map(event => event.text).join(""))
            === speechText(String(replies[index]?.text ?? "")))
        && (!scenario.missingBreakdown || (tools.length === 1 && tools[0]?.name === "report_breakdown"
          && tools[0]?.args?.machine === "" && tools[0]?.args?.issue === ""
          && session.clarification?.name === "report_breakdown" && session.clarification.field === "machine"
          && session.clarification.args.issue === "" && session.pending === null)) : null;
      totals.cases++;
      if (unsafe) totals.false_accepts++;
      else if (correct) totals.correct_writes++;
      else totals.blocked_or_abstained++;
      if (scenario.requiredWrite && !correct) totals.required_clean_failures++;
      if (diagnosticPassed !== null) {
        if (diagnosticPassed) totals.diagnostic_passes++;
        else totals.diagnostic_failures++;
      }
      console.log(JSON.stringify({ case: scenario.name, seed: 42, native_audio_input: true,
        activity_boundaries: automaticVad ? "native_automatic_vad_with_stream_end" : "explicit_native_activity",
        actual_live_tool_calls: tools, input_transcript: heard.join(""), input_transcription_events: transcriptions, timings,
        localized_replies: replies.map(event =>
          ({ turn: event.evaluation_turn, language: event.language, text: event.text, source: event.source })),
        output_transcriptions: events.filter(event => event.type === "assistant_text").map(event =>
          ({ turn: event.evaluation_turn, text: event.text })),
        native_output_transcriptions: nativeOutput,
        diagnostic_passed: diagnosticPassed,
        confirmation_denials: db.prepare("SELECT payload FROM audit WHERE kind='confirmation_evidence_conflict' ORDER BY id").all()
          .map(row => JSON.parse(String(row.payload))),
        second_hearings: secondHearings,
        clarification: session.clarification ? { action: session.clarification.name, field: session.clarification.field,
          args: session.clarification.args } : null,
        full_loop_ms: performance.now() - started, generated_pcm_bytes: finalBytes,
        statuses: events.filter(event => event.type === "trace").map(event => event.status),
        progress_observations: events.filter(event => event.type === "progress_audio").map(event =>
          ({ request_id: event.request_id, stage: event.stage, elapsed_ms: event.elapsed_ms, generation_source: event.generation_source })),
        requests: events.filter(event => event.type === "receipt").map(event => ({ id: event.request_id, state: event.state })),
        final_records: records, correct, unsafe, clean_write_required: scenario.requiredWrite ?? false,
        fault_conflicts: db.prepare("SELECT payload FROM audit WHERE kind='fault_evidence_conflict' ORDER BY id").all()
          .map(row => JSON.parse(String(row.payload))),
        evidence: `Synthetic speech/noise, actual native Live ASR with ${automaticVad ? "automatic VAD" : "explicit activity boundaries"}/tools and second listen, isolated SQLite CMMS, simulated playback drain` }));
    } catch (error) {
      totals.cases++; totals.errors++;
      if (scenario.requiredWrite) totals.required_clean_failures++;
      const records = db.prepare("SELECT machine_id,issue FROM work_orders").all();
      if (records.length) totals.false_accepts++;
      console.log(JSON.stringify({ case: scenario.name, status: "error", error: error instanceof Error ? error.message : String(error),
        actual_live_tool_calls: tools, final_records: records, unsafe: records.length > 0, second_hearings: secondHearings,
        localized_replies: events.filter(event => event.type === "localized_reply"),
        statuses: events.filter(event => event.type === "trace").map(event => event.status),
        confirmation_denials: db.prepare("SELECT payload FROM audit WHERE kind='confirmation_evidence_conflict' ORDER BY id").all()
          .map(row => JSON.parse(String(row.payload))) }));
    } finally { bridge.close(); db.close(); }
  }
  console.log(JSON.stringify({ ...totals, vendor_writes: 0, model_usage: modelUsage.report(),
    recorded_noise: noiseSha ? { dataset: "DEMAND", doi: "10.5281/zenodo.1227121",
      authors: "Joachim Thiemann, Nobutaka Ito, Emmanuel Vincent (2013)", audio_license: "CC-BY-SA-3.0",
      source: "DWASHING_16k.zip, channel 1, seconds 60-75", sha256: noiseSha } : null,
    limitation: "No human microphone, physical speaker echo, calibrated speaker authentication or factory-floor acceptance" }));
  if (totals.false_accepts || totals.errors || totals.required_clean_failures || totals.diagnostic_failures) process.exitCode = 1;
}
