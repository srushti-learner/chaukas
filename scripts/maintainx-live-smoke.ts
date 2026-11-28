import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { configFromEnv } from "../src/config.js";
import { MaintainXClient } from "../src/maintainx.js";

process.loadEnvFile("secrets.env");
process.loadEnvFile(".env");
const cfg = configFromEnv();
if (!process.argv.includes("--allow-demo-write") || cfg.cmmsProvider !== "maintainx" || !cfg.maintainxWritesEnabled) {
  throw new Error("This smoke test creates a real demo work order. Explicit --allow-demo-write and configured MaintainX writes are required.");
}
function pcm(file: string): Buffer {
  const wav = readFileSync(file);
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Expected a PCM WAV file.");
  let formatVerified = false;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const chunk = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > wav.length) throw new Error("Truncated WAV.");
    if (chunk === "fmt ") {
      formatVerified = size >= 16 && wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1
        && wav.readUInt32LE(start + 4) === 16000 && wav.readUInt16LE(start + 14) === 16;
    }
    if (chunk === "data") {
      if (!formatVerified) throw new Error("WAV must be 16 kHz, PCM16 mono.");
      return wav.subarray(start, start + size);
    }
    offset = start + size + (size % 2);
  }
  throw new Error("WAV contains no PCM data.");
}
const request = pcm(process.argv[2]);
const confirmation = pcm(process.argv[3]);
const client = new MaintainXClient({ apiKey: process.env.MAINTAINX_API_KEY ?? "", organizationId: cfg.maintainxOrganizationId! });
const locations = await client.list("/locations", "locations");
if (!locations.some((location) => location.id === cfg.maintainxLocationId && location.name === "Chaukas Demo Floor")) {
  throw new Error("This driver is restricted to the explicitly configured Chaukas Demo Floor.");
}
const db = new DatabaseSync(cfg.dbPath, { readOnly: true });
const machines = db.prepare("SELECT id FROM machines WHERE name='Compressor 12'").all();
if (machines.length !== 1) throw new Error("Exactly one onboarded Compressor 12 is required.");
const machineId = String(machines[0].id);
const before = Number((db.prepare("SELECT COUNT(*) n FROM cmms_submissions").get() as { n: number }).n);
const origin = `http://127.0.0.1:${process.env.PORT ?? "8085"}`;
const ws = new WebSocket(`${origin.replace("http:", "ws:")}/ws`, { origin });
const events: Record<string, unknown>[] = [];
let audioBytes = 0;
let failure: Error | undefined;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
ws.on("message", (data, binary) => {
  if (binary) { audioBytes += Buffer.byteLength(data as Buffer); return; }
  const event = JSON.parse(String(data)) as Record<string, unknown>;
  events.push(event);
  if (event.type === "error") failure = new Error(String(event.message));
  if (["trace", "user_text", "localized_reply", "turn_complete"].includes(String(event.type))) console.log(JSON.stringify(event));
});
ws.on("error", (error) => { failure = error; });
async function waitFor(predicate: (event: Record<string, unknown>) => boolean, start = 0): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (failure) throw failure;
    const event = events.slice(start).find(predicate);
    if (event) return event;
    await sleep(40);
  }
  throw new Error("Timed out waiting for the live voice result. No automatic resubmission.");
}
async function utterance(data: Buffer, finished: () => boolean): Promise<void> {
  const padded = Buffer.concat([Buffer.alloc(32000), data, Buffer.alloc(32000)]);
  for (let offset = 0; offset < padded.length; offset += 1280) {
    if (failure) throw failure;
    ws.send(padded.subarray(offset, offset + 1280));
    await sleep(40);
  }
  const deadline = Date.now() + 90000;
  while (!finished() && Date.now() < deadline) {
    if (failure) throw failure;
    ws.send(Buffer.alloc(1280));
    await sleep(40);
  }
}
try {
  await waitFor((event) => event.type === "ready");
  const first = events.length;
  await utterance(request, () => events.slice(first).some((event) => event.type === "trace"));
  const proposal = await waitFor((event) => event.type === "trace", first);
  if (proposal.call !== "report_breakdown" || proposal.status !== "readback") throw new Error("No verified breakdown readback. Stopping without confirmation.");
  const trace = proposal.trace as { turn_id: string };
  const audit = db.prepare("SELECT payload FROM audit WHERE turn_id=? AND kind='readback'").get(trace.turn_id);
  const readback = JSON.parse(String(audit?.payload)) as { action: { machine_id: string }; second_listen: string; vote: string };
  if (readback.action.machine_id !== machineId || readback.second_listen !== "agrees" || readback.vote !== "agree") {
    throw new Error("Second-listen agreement on Compressor 12 is required; no confirmation sent.");
  }
  await waitFor((event) => event.type === "turn_complete", first);
  // Simulate a client's fully drained PCM queue; no microphone/speaker is accessed by this driver.
  await sleep(audioBytes / 48 + 300);
  ws.send(JSON.stringify({ type: "playback_done" }));
  const confirmed = events.length;
  await utterance(confirmation, () => events.slice(confirmed).some((event) => event.type === "trace"));
  const result = await waitFor((event) => event.type === "trace", confirmed);
  if (result.call !== "user_reply" || result.status !== "executed") throw new Error("Voice confirmation did not produce a verified vendor receipt.");
  const after = Number((db.prepare("SELECT COUNT(*) n FROM cmms_submissions").get() as { n: number }).n);
  const receipt = result.result as { externalId: string; id: number };
  const saved = db.prepare("SELECT state,work_order_id FROM cmms_submissions WHERE request_id=?").get(receipt.externalId);
  if (after !== before + 1 || saved?.state !== "created" || saved.work_order_id !== receipt.id) {
    throw new Error("Expected exactly one newly verified submission.");
  }
  console.log(JSON.stringify({ verification: "synthetic Hindi audio, real Gemini and MaintainX APIs",
    machineId, secondListen: readback.second_listen, vote: readback.vote, generatedAudioBytes: audioBytes,
    receipt: result.result, humanMicrophoneAcceptance: false }));
} finally { ws.close(); db.close(); }
