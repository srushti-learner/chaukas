import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { modelFiles, modelFingerprint, modelPath, verifyModelArtifact } from "../src/localEmbedding.js";

test("deployment artifact pin, tokenizer hashes and fixed ONNX digest are all enforced without inference or downloads", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "chaukas-model-contract-"));
  try {
    const root = modelPath("bge-m3", directory);
    await mkdir(path.join(root, "onnx"), { recursive: true });
    const files: Record<string, string> = {};
    for (const file of modelFiles) {
      const bytes = Buffer.from(`synthetic-not-a-model:${file}`);
      await writeFile(path.join(root, file), bytes);
      files[file] = createHash("sha256").update(bytes).digest("hex");
    }
    const bytes = Buffer.from(JSON.stringify({ fingerprint: modelFingerprint("bge-m3"), files }));
    await writeFile(path.join(root, "download.json"), bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await expect(verifyModelArtifact("bge-m3", directory, "0".repeat(64))).rejects.toThrow("approved deployment digest");
    await expect(verifyModelArtifact("bge-m3", directory, digest)).rejects.toThrow("onnx/model_quantized.onnx");
    await writeFile(path.join(root, "tokenizer.json"), "changed");
    await expect(verifyModelArtifact("bge-m3", directory, digest)).rejects.toThrow("tokenizer.json");
  } finally { await rm(directory, { recursive: true }); }
});
