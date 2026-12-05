import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { env } from "@huggingface/transformers";
import { defaultConfig } from "../src/config.ts";
import { createApp } from "../src/server.ts";

// Importing Transformers loads the platform's native ONNX binding; no weights are fetched.
env.allowRemoteModels = false;
if (process.platform === "linux") assert.notEqual(process.getuid(), 0, "Container must run as nonroot.");
const db = new DatabaseSync(":memory:");
try {
  assert.equal(db.prepare("SELECT 1 AS value").get().value, 1);
} finally {
  db.close();
}

const app = createApp({
  cfg: defaultConfig({ dbPath: ":memory:", ragEnabled: false, secondListenEnabled: false,
    denoisingCandidateEnabled: true, automaticProgressInterruptionEnabled: true }),
  secondListener: null,
});
try {
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const page = await fetch(base, { signal: AbortSignal.timeout(5000) });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Chaukas/i);
  const response = await fetch(base + "/config", { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const config = await response.json();
  assert.equal(config.mode, "local");
  assert.equal(config.voiceEnabled, false);
  assert.equal(config.documentsEnabled, false);
  assert.equal(config.documentVoiceSharingApproved, false);
  assert.equal(config.denoisingCandidateEnabled, true);
  assert.equal(config.automaticProgressInterruption, true);
  for (const [asset, content] of [
    ["progress-speech.js", /ProgressSpeechDetector/],
    ["playback-queue.js", /PlaybackQueue/],
    ["voice-start-buffer.js", /VoiceStartBuffer/],
    ["rnnoise-worklet.js", /rnnoise-capture/],
    ["rnnoise-sync.js", /WebAssembly/],
    ["rnnoise-license", /copyright/i],
  ]) {
    const response = await fetch(`${base}/audio/${asset}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, `Packaged audio asset missing: ${asset}`);
    assert.match(await response.text(), content);
  }
  console.log("Offline runtime smoke passed: SQLite, ONNX binding, client, audio assets and loopback HTTP.");
} finally {
  await app.close();
}
