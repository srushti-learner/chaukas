import { createHash } from "node:crypto";
import { mkdir, open, rename, unlink, writeFile, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { embeddingModel, embeddingModels, modelFiles, modelPath, modelFingerprint, defaultModelDirectory } from "../src/localEmbedding.js";

const choice = process.argv[2] ?? "e5-small";
const keys = choice === "all" ? Object.keys(embeddingModels).map(embeddingModel) : [embeddingModel(choice)];
async function downloadWeights(url: string, destination: string): Promise<string> {
  const head = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
  const size = Number(head.headers.get("content-length"));
  if (!head.ok || !Number.isSafeInteger(size) || size <= 0 || head.headers.get("accept-ranges") !== "bytes") {
    throw new Error("Model host did not provide a bounded range-download size.");
  }
  const parts = Array.from({ length: 8 }, (_, i) => {
    const start = Math.floor(size * i / 8), end = Math.floor(size * (i + 1) / 8) - 1;
    return { start, end, file: `${destination}.part-${i}` };
  });
  await Promise.all(parts.map(async (part) => {
    try { if ((await stat(part.file)).size === part.end - part.start + 1) return; }
    catch (e) { if (!(e && typeof e === "object" && "code" in e && e.code === "ENOENT")) throw e; }
    const response = await fetch(url, { headers: { Range: `bytes=${part.start}-${part.end}` }, signal: AbortSignal.timeout(300_000) });
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${part.start}-${part.end}/${size}`) {
      throw new Error(`Model host returned an invalid byte range (${response.status}).`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== part.end - part.start + 1) throw new Error("Incomplete model range.");
    await writeFile(part.file, bytes);
  }));
  const temporary = destination + ".partial";
  const file = await open(temporary, "w");
  const digest = createHash("sha256");
  try {
    for (const part of parts) {
      const bytes = await readFile(part.file);
      digest.update(bytes);
      await file.writeFile(bytes);
    }
  } finally { await file.close(); }
  await rename(temporary, destination);
  for (const part of parts) await unlink(part.file);
  return digest.digest("hex");
}
for (const key of keys) {
  const model = embeddingModels[key];
  const directory = modelPath(key, process.env.RAG_LOCAL_MODEL_DIR ?? defaultModelDirectory);
  await mkdir(path.join(directory, "onnx"), { recursive: true });
  const files: Record<string, string> = {};
  let previous: Record<string, unknown> = {};
  try {
    const saved: unknown = JSON.parse(await readFile(path.join(directory, "download.json"), "utf8"));
    if (saved && typeof saved === "object" && "files" in saved && saved.files && typeof saved.files === "object") {
      previous = saved.files as Record<string, unknown>;
    }
  } catch (e) {
    if (!(e && typeof e === "object" && "code" in e && e.code === "ENOENT")) throw e;
  }
  console.log(`Downloading public ${model.repository}@${model.revision} (${model.license}); no plant data is sent.`);
  for (const name of modelFiles) {
    const destination = path.join(directory, name);
    if (typeof previous[name] === "string") {
      try {
        const digest = createHash("sha256").update(await readFile(destination)).digest("hex");
        if (digest === previous[name] && (!name.endsWith(".onnx") || digest === model.weightSha256)) {
          files[name] = digest; continue;
        }
      } catch (e) {
        if (!(e && typeof e === "object" && "code" in e && e.code === "ENOENT")) throw e;
      }
    }
    const url = `https://huggingface.co/${model.repository}/resolve/${model.revision}/${name}`;
    if (name.endsWith(".onnx")) {
      files[name] = await downloadWeights(url, destination);
      if (files[name] !== model.weightSha256) throw new Error("Downloaded weights do not match the pinned public SHA-256.");
      continue;
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error(`${key}: ${name} download failed (HTTP ${response.status}).`);
    const temporary = destination + ".partial";
    const file = await open(temporary, "w");
    const digest = createHash("sha256");
    try {
      const reader = response.body.getReader();
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        digest.update(next.value);
        await file.writeFile(next.value);
      }
      await file.close();
      await rename(temporary, destination);
      files[name] = digest.digest("hex");
    } catch (e) {
      await file.close();
      await unlink(temporary);
      throw e;
    }
  }
  await writeFile(path.join(directory, "download.json"), JSON.stringify({ fingerprint: modelFingerprint(key), files }, null, 2) + "\n");
  console.log(`Ready: ${directory}`);
}
