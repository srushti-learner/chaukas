/**
 * Synthetic speech fixtures for the audio tracks. macOS `say` speaks each turn (Lekha for Hindi and Hinglish,
 * Rishi for Indian English); `afconvert` resamples to 16 kHz mono PCM16LE, the format the Live bridge streams.
 * The noisy variant mixes in seeded broadband noise plus 50 Hz mains hum at a fixed SNR, so a fixture is
 * byte-identical on every machine that produces the same clean audio.
 *
 * Fixtures are cached by a content key (voice + spoken text); the PCM files are gitignored and the committed
 * manifest records what each key contains so a stale or missing cache is detected rather than silently used.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AudioVariant, Scenario, ScenarioLanguage, ScenarioTurn } from "./types.js";

const run = promisify(execFile);

export const SAMPLE_RATE = 16_000;
export const NOISY_SNR_DB = 10;
export const HUM_HZ = 50;
/** Trailing silence after each utterance so server-side VAD closes the turn. */
export const TRAILING_SILENCE_MS = 1_200;
export const MANIFEST_VERSION = 1;

export const VOICES: Record<ScenarioLanguage, string> = { hi: "Lekha", hinglish: "Lekha", en: "Rishi" };

export interface FixtureEntry {
  voice: string;
  text: string;
  /** Clean-variant duration, excluding the trailing silence. */
  durationMs: number;
  sha256: Record<AudioVariant, string>;
}

export interface Manifest {
  version: number;
  sampleRate: number;
  noisySnrDb: number;
  entries: Record<string, FixtureEntry>;
}

export function spokenText(turn: ScenarioTurn): string {
  return turn.speech ?? turn.text;
}

export function fixtureKey(voice: string, text: string): string {
  return createHash("sha256").update(`${voice}\u0000${text.normalize("NFC")}`).digest("hex").slice(0, 20);
}

export function fixtureFile(dir: string, key: string, variant: AudioVariant): string {
  return join(dir, `${key}.${variant}.pcm`);
}

export interface Wav {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  data: Buffer;
}

/** Minimal RIFF/WAVE reader: finds `fmt ` and `data` chunks, tolerating extra chunks (afconvert adds FLLR). */
export function parseWav(buffer: Buffer): Wav {
  if (buffer.length < 12 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }
  let offset = 12;
  let format: Omit<Wav, "data"> | undefined;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      const audioFormat = buffer.readUInt16LE(body);
      if (audioFormat !== 1) throw new Error(`unsupported WAV encoding ${audioFormat} (want PCM)`);
      format = { channels: buffer.readUInt16LE(body + 2), sampleRate: buffer.readUInt32LE(body + 4), bitsPerSample: buffer.readUInt16LE(body + 14) };
    } else if (id === "data") {
      if (!format) throw new Error("WAV data chunk before fmt chunk");
      return { ...format, data: buffer.subarray(body, Math.min(buffer.length, body + size)) };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}

/** mulberry32: small, fast, and identical across platforms. */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rms(pcm: Buffer): number {
  const samples = pcm.length >> 1;
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / samples);
}

/** RMS over 20 ms frames that carry speech (above 10% of the loudest frame), so silence does not lower the SNR. */
export function speechRms(pcm: Buffer, sampleRate = SAMPLE_RATE): number {
  const frame = Math.max(2, Math.floor(sampleRate / 50) * 2);
  const levels: number[] = [];
  for (let offset = 0; offset + frame <= pcm.length; offset += frame) levels.push(rms(pcm.subarray(offset, offset + frame)));
  const peak = Math.max(0, ...levels);
  const voiced = levels.filter(level => level > peak * 0.1);
  return voiced.length ? Math.sqrt(voiced.reduce((sum, level) => sum + level * level, 0) / voiced.length) : 0;
}

/**
 * Adds plant-floor noise at `snrDb` relative to the speech level: 70% of the noise power is low-passed
 * broadband noise (motors, airflow), 30% is mains hum with its third harmonic. Deterministic for a seed.
 */
export function addNoise(pcm: Buffer, snrDb: number, seed: number, sampleRate = SAMPLE_RATE): Buffer {
  const samples = pcm.length >> 1;
  const random = prng(seed);
  const broadband = new Float64Array(samples);
  let previous = 0;
  for (let i = 0; i < samples; i++) {
    previous = 0.85 * previous + 0.15 * (random() * 2 - 1);
    broadband[i] = previous;
  }
  const hum = (i: number) => Math.sin((2 * Math.PI * HUM_HZ * i) / sampleRate) + 0.4 * Math.sin((2 * Math.PI * 3 * HUM_HZ * i) / sampleRate);
  const power = (values: (i: number) => number) => {
    let sum = 0;
    for (let i = 0; i < samples; i++) sum += values(i) ** 2;
    return samples ? sum / samples : 0;
  };
  const noisePower = (speechRms(pcm, sampleRate) ** 2) / 10 ** (snrDb / 10);
  const broadbandGain = Math.sqrt((0.7 * noisePower) / (power(i => broadband[i]!) || 1));
  const humGain = Math.sqrt((0.3 * noisePower) / (power(hum) || 1));
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < samples; i++) {
    const value = pcm.readInt16LE(i * 2) + broadbandGain * broadband[i]! + humGain * hum(i);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value))), i * 2);
  }
  return out;
}

export function silence(ms: number, sampleRate = SAMPLE_RATE): Buffer {
  return Buffer.alloc(Math.round((sampleRate * ms) / 1000) * 2);
}

const sha = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");

/** Speaks `text` with `voice` and returns 16 kHz mono PCM16LE (no trailing silence). Requires macOS. */
export async function synthesize(text: string, voice: string): Promise<Buffer> {
  const work = mkdtempSync(join(tmpdir(), "chaukas-vb-"));
  try {
    const aiff = join(work, "speech.aiff");
    const wav = join(work, "speech.wav");
    await run("say", ["-v", voice, "-o", aiff, text]);
    await run("afconvert", ["-f", "WAVE", "-d", `LEI16@${SAMPLE_RATE}`, "-c", "1", aiff, wav]);
    const parsed = parseWav(readFileSync(wav));
    if (parsed.sampleRate !== SAMPLE_RATE || parsed.channels !== 1 || parsed.bitsPerSample !== 16) {
      throw new Error(`afconvert produced ${parsed.sampleRate} Hz/${parsed.channels} ch/${parsed.bitsPerSample} bit`);
    }
    return Buffer.from(parsed.data);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function manifestPath(dir: string): string {
  return join(dir, "manifest.json");
}

export function readManifest(dir: string): Manifest {
  const path = manifestPath(dir);
  if (!existsSync(path)) return { version: MANIFEST_VERSION, sampleRate: SAMPLE_RATE, noisySnrDb: NOISY_SNR_DB, entries: {} };
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  if (manifest.version !== MANIFEST_VERSION) throw new Error(`audio manifest version ${manifest.version} != ${MANIFEST_VERSION}; regenerate`);
  return manifest;
}

export interface FixtureRequest {
  key: string;
  voice: string;
  text: string;
}

export function fixtureRequests(scenarios: readonly Scenario[]): FixtureRequest[] {
  const requests = new Map<string, FixtureRequest>();
  for (const scenario of scenarios) {
    const voice = VOICES[scenario.language];
    for (const turn of scenario.turns) {
      const text = spokenText(turn);
      const key = fixtureKey(voice, text);
      requests.set(key, { key, voice, text });
    }
  }
  return [...requests.values()];
}

/** Generates missing (or all, with `force`) fixtures and rewrites the manifest. Returns how many were made. */
export async function generateFixtures(
  scenarios: readonly Scenario[],
  dir: string,
  options: { force?: boolean; concurrency?: number; log?: (line: string) => void } = {},
): Promise<{ generated: number; cached: number }> {
  mkdirSync(dir, { recursive: true });
  const manifest = readManifest(dir);
  const requests = fixtureRequests(scenarios);
  const pending = requests.filter(request => options.force || !hasFixture(dir, manifest, request.key));
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const request = pending[next++]!;
      const clean = await synthesize(request.text, request.voice);
      const seed = Number.parseInt(request.key.slice(0, 8), 16);
      const noisy = addNoise(clean, NOISY_SNR_DB, seed);
      writeFileSync(fixtureFile(dir, request.key, "clean"), clean);
      writeFileSync(fixtureFile(dir, request.key, "noisy"), noisy);
      manifest.entries[request.key] = {
        voice: request.voice, text: request.text, durationMs: Math.round((clean.length / 2 / SAMPLE_RATE) * 1000),
        sha256: { clean: sha(clean), noisy: sha(noisy) },
      };
      options.log?.(`${request.key} ${request.voice}: ${request.text}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker));
  // Drop entries no scenario uses any more so the manifest describes exactly the current suite.
  const live = new Set(requests.map(request => request.key));
  manifest.entries = Object.fromEntries(Object.entries(manifest.entries).filter(([key]) => live.has(key)).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(manifestPath(dir), `${JSON.stringify(manifest, null, 2)}\n`);
  return { generated: pending.length, cached: requests.length - pending.length };
}

function hasFixture(dir: string, manifest: Manifest, key: string): boolean {
  return Boolean(manifest.entries[key]) && existsSync(fixtureFile(dir, key, "clean")) && existsSync(fixtureFile(dir, key, "noisy"));
}

/** Loads a turn's fixture, verifies it against the manifest, and appends trailing silence. */
export function loadFixture(dir: string, manifest: Manifest, scenario: Scenario, turn: ScenarioTurn, variant: AudioVariant): Buffer {
  const voice = VOICES[scenario.language];
  const key = fixtureKey(voice, spokenText(turn));
  const entry = manifest.entries[key];
  const file = fixtureFile(dir, key, variant);
  if (!entry || !existsSync(file)) throw new Error(`missing audio fixture for ${scenario.id} "${spokenText(turn)}"; run generate-audio`);
  const pcm = readFileSync(file);
  if (sha(pcm) !== entry.sha256[variant]) throw new Error(`audio fixture ${file} does not match the manifest; run generate-audio --force`);
  return Buffer.concat([pcm, silence(TRAILING_SILENCE_MS)]);
}
