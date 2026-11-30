import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { configFromEnv } from "../src/config.js";
import { MaintainXClient } from "../src/maintainx.js";
import { pcmFromWav } from "../src/acoustic.js";
import { normalize, numbers } from "../src/normalize.js";

process.loadEnvFile("secrets.env");
process.loadEnvFile(".env");
const cfg = configFromEnv();
const readOnly = process.argv.includes("--read-only");
if (cfg.cmmsProvider !== "maintainx" || (!readOnly && (!process.argv.includes("--allow-demo-write") || !cfg.maintainxWritesEnabled))) {
  throw new Error("This smoke test creates a real demo work order. Explicit --allow-demo-write and configured MaintainX writes are required.");
}
const request = pcmFromWav(readFileSync(process.argv[2]));
const confirmation = readOnly ? undefined : pcmFromWav(readFileSync(process.argv[3]));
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
let frames: Buffer[] = [], frameOffset = 0, streaming: ReturnType<typeof setInterval> | undefined;
ws.on("message", (data, binary) => {
  if (binary) { audioBytes += Buffer.byteLength(data as Buffer); return; }
  const event = JSON.parse(String(data)) as Record<string, unknown>;
  events.push(event);
  if (event.type === "error") failure = new Error(String(event.message));
  if (["trace", "cmms_read", "user_text", "assistant_text", "localized_reply", "turn_complete", "ready", "voice_capability", "answer_source"].includes(String(event.type))) {
    console.log(JSON.stringify({ observedAt: new Date().toISOString(), ...event }));
  }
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
function queue(data: Buffer): void {
  if (frameOffset < frames.length) throw new Error("The previous utterance is still streaming.");
  const padded = Buffer.concat([Buffer.alloc(32000), data, Buffer.alloc(32000)]);
  frames = [];
  for (let offset = 0; offset < padded.length; offset += 1280) frames.push(padded.subarray(offset, offset + 1280));
  frameOffset = 0;
}
try {
  await waitFor((event) => event.type === "ready");
  const first = events.length;
  streaming = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(frames[frameOffset++] ?? Buffer.alloc(1280));
  }, 40);
  queue(request);
  const proposal = await waitFor((event) => event.type === "trace", first);
  if (readOnly) {
    const expected = process.argv.find(arg => arg.startsWith("--expected-call="))?.split("=")[1] ?? "check_stock";
    const expectedPart = process.argv.find(arg => arg.startsWith("--expected-part="))?.split("=")[1];
    const expectedOrder = process.argv.find(arg => arg.startsWith("--expected-order="))?.split("=")[1];
    if (proposal.call !== expected || proposal.status !== "answer") throw new Error("Expected a grounded read answer.");
    if (expectedPart && (proposal.result as { partId?: string } | undefined)?.partId !== expectedPart) {
      throw new Error("Read resolved a different part.");
    }
    if (expectedOrder) {
      const result = proposal.result as { orders?: { id: number; status: string }[] } | undefined;
      if (result?.orders?.[0]?.id !== Number(expectedOrder)) throw new Error("The spoken first order is not the requested existing receipt.");
    }
    await waitFor((event) => event.type === "turn_complete", first);
    const spoken = events.slice(first).filter(event => event.type === "assistant_text").map(event => event.text).join("");
    const approved = events.slice(first).find(event => event.type === "localized_reply")?.text ?? proposal.say;
    if (typeof approved !== "string" || normalize(spoken) !== normalize(approved)) {
      throw new Error("The complete generated transcript did not match the approved read speech.");
    }
    const result = proposal.result as { cmmsPartId?: string } | undefined;
    if (result?.cmmsPartId && !numbers(normalize(spoken)).split(",").includes(result.cmmsPartId)) {
      throw new Error("Generated speech transcript did not retain the verified CMMS part ID.");
    }
    const after = Number((db.prepare("SELECT COUNT(*) n FROM cmms_submissions").get() as { n: number }).n);
    if (after !== before || !audioBytes) throw new Error("Expected generated audio and no new submission.");
    console.log(JSON.stringify({ verification: "synthetic audio through running gateway, real Gemini and MaintainX reads",
      result: proposal.result, spoken, generatedAudioBytes: audioBytes, vendorWrites: 0, continuousQuietFrames: true,
      humanMicrophoneAcceptance: false }));
  } else {
  if (proposal.call !== "report_breakdown" || proposal.status !== "readback") throw new Error("No verified breakdown readback. Stopping without confirmation.");
  const trace = proposal.trace as { turn_id: string };
  const audit = db.prepare("SELECT payload FROM audit WHERE turn_id=? AND kind='readback'").get(trace.turn_id);
  const readback = JSON.parse(String(audit?.payload)) as { action: { machine_id: string; issue: string }; second_listen: string; vote: string };
  if (readback.action.machine_id !== machineId || readback.second_listen !== "agrees" || readback.vote !== "agree") {
    throw new Error("Second-listen agreement on Compressor 12 is required; no confirmation sent.");
  }
  if (!/synthetic voice test/i.test(readback.action.issue)) throw new Error("A clearly labelled synthetic voice test issue is required. No confirmation sent.");
  await waitFor((event) => event.type === "turn_complete", first);
  // Simulate a client's fully drained PCM queue; no microphone/speaker is accessed by this driver.
  await sleep(audioBytes / 48 + 300);
  ws.send(JSON.stringify({ type: "playback_done" }));
  const readbackAudioBytes = audioBytes;
  const confirmed = events.length;
  queue(confirmation!);
  const result = await waitFor((event) => event.type === "trace", confirmed);
  if (result.call !== "user_reply" || result.status !== "executed") throw new Error("Voice confirmation did not produce a verified vendor receipt.");
  const after = Number((db.prepare("SELECT COUNT(*) n FROM cmms_submissions").get() as { n: number }).n);
  const receipt = result.result as { externalId: string; id: number };
  const saved = db.prepare("SELECT state,work_order_id FROM cmms_submissions WHERE request_id=?").get(receipt.externalId);
  if (after !== before + 1 || saved?.state !== "created" || saved.work_order_id !== receipt.id) {
    throw new Error("Expected exactly one newly verified submission.");
  }
  const vendorReceipt = await client.workOrder(receipt.externalId);
  if (vendorReceipt?.id !== receipt.id || vendorReceipt.assetId !== Number(machineId.replace("MX-A-", ""))
    || vendorReceipt.organizationId !== cfg.maintainxOrganizationId || vendorReceipt.locationId !== cfg.maintainxLocationId) {
    throw new Error("Independent read-only receipt verification failed. Never resubmit.");
  }
  console.log(JSON.stringify({ mutationConfirmed: true, vendorWrites: 1, receipt: result.result,
    note: "Receipt verified before awaiting speech. A later voice failure must never cause resubmission." }));
  await waitFor(event => event.type === "turn_complete", confirmed);
  console.log(JSON.stringify({ verification: "synthetic audio, real Gemini and MaintainX APIs",
    machineId, secondListen: readback.second_listen, vote: readback.vote, generatedAudioBytes: audioBytes,
    receipt: result.result, receiptAudioBytes: audioBytes - readbackAudioBytes, vendorWrites: 1,
    continuousQuietFrames: true, humanMicrophoneAcceptance: false }));
  }
} finally { if (streaming) clearInterval(streaming); ws.close(); db.close(); }
