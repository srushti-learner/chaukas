import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { LocalEmbedder, cosine, embeddingModel, embeddingModels, modelFiles, modelPath, defaultModelDirectory, type EmbeddingModel } from "../src/localEmbedding.js";
import { passages, queries, missingQueries } from "./embeddingCases.js";

export interface ModelMeasurement {
  model: EmbeddingModel;
  fingerprint: string;
  dimensions: number;
  modelMiB: number;
  loadMs: number;
  indexMs: number;
  queryP50Ms: number;
  queryP95Ms: number;
  peakRssMiB: number;
  recallAt1: number;
  recallAt3: number;
  mrr: number;
  byLanguage: Record<string, number>;
  minimumScore: number;
  calibrationAccuracy: number;
  acceptedCorrect: number;
  missingRejected: number;
  cases: { query: string; target: number | null; split: string; top: number; score: number; gap: number; rank: number | null }[];
}
const round = (n: number) => Math.round(n * 1000) / 1000;
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const directory = process.env.RAG_LOCAL_MODEL_DIR ?? defaultModelDirectory;
async function installedVersion(name: string): Promise<string> {
  const metadata: unknown = JSON.parse(await readFile(new URL(`../node_modules/${name}/package.json`, import.meta.url), "utf8"));
  if (!metadata || typeof metadata !== "object" || !("version" in metadata) || typeof metadata.version !== "string") {
    throw new Error(`Could not identify the installed ${name} version.`);
  }
  return metadata.version;
}

async function measure(key: EmbeddingModel): Promise<ModelMeasurement> {
  globalThis.fetch = async () => { throw new Error("Benchmark forbids network access; download models separately."); };
  const started = performance.now();
  const embedder = await LocalEmbedder.load(key, directory);
  const loadMs = performance.now() - started;
  try {
    const startIndex = performance.now();
    const vectors = await embedder.embed(passages, "passage", AbortSignal.timeout(300_000));
    const indexMs = performance.now() - startIndex;
    const all = [
      ...queries.map((q) => ({ ...q, target: q.target as number | null })),
      ...missingQueries.map((q) => ({ ...q, target: null, language: "missing" })),
    ];
    const timings: number[] = [];
    const cases: ModelMeasurement["cases"] = [];
    await embedder.embed(["Warm-up document lookup."], "query", AbortSignal.timeout(300_000));
    for (let repeat = 0; repeat < 3; repeat++) {
      for (const q of all) {
        const start = performance.now();
        const [vector] = await embedder.embed([q.query], "query", AbortSignal.timeout(300_000));
        const ranked = vectors.map((v, target) => ({ target, score: cosine(vector, v) })).sort((a, b) => b.score - a.score);
        timings.push(performance.now() - start);
        if (repeat === 0) cases.push({ query: q.query, target: q.target, split: q.split, top: ranked[0].target,
          score: round(ranked[0].score), gap: round(ranked[0].score - ranked[1].score),
          rank: q.target === null ? null : ranked.findIndex((r) => r.target === q.target) + 1 });
      }
    }
    const calibration = cases.filter((q) => q.split === "calibration");
    // Calibrate only on the calibration split, with a higher penalty for accepting absent evidence.
    const thresholds = Array.from({ length: 101 }, (_, i) => i / 100);
    const cost = (threshold: number) => calibration.reduce((sum, q) =>
      sum + (q.target === null ? (q.score >= threshold ? 3 : 0) : (q.rank === 1 && q.score >= threshold ? 0 : 1)), 0);
    const minimumScore = thresholds.sort((a, b) => cost(a) - cost(b) || b - a)[0];
    const evaluation = cases.filter((q) => q.split === "evaluation" && q.target !== null);
    const absent = cases.filter((q) => q.split === "evaluation" && q.target === null);
    const byLanguage = Object.fromEntries(["en", "hi", "romanised-hi"].map((language) => {
      const names = new Set(queries.filter((q) => q.split === "evaluation" && q.language === language).map((q) => q.query));
      const group = evaluation.filter((q) => names.has(q.query));
      return [language, round(group.filter((q) => q.rank === 1).length / group.length)];
    }));
    let bytes = 0;
    for (const name of modelFiles) bytes += (await stat(path.join(modelPath(key, directory), name))).size;
    return {
      model: key, fingerprint: embedder.fingerprint, dimensions: embedder.dimensions, modelMiB: round(bytes / 2 ** 20),
      loadMs: round(loadMs), indexMs: round(indexMs), queryP50Ms: round(percentile(timings, .5)), queryP95Ms: round(percentile(timings, .95)),
      peakRssMiB: round(process.resourceUsage().maxRSS / 1024),
      recallAt1: round(evaluation.filter((q) => q.rank === 1).length / evaluation.length),
      recallAt3: round(evaluation.filter((q) => q.rank !== null && q.rank <= 3).length / evaluation.length),
      mrr: round(evaluation.reduce((sum, q) => sum + 1 / q.rank!, 0) / evaluation.length),
      byLanguage, minimumScore,
      calibrationAccuracy: round(calibration.filter((q) => q.target === null ? q.score < minimumScore : q.rank === 1 && q.score >= minimumScore).length / calibration.length),
      acceptedCorrect: round(evaluation.filter((q) => q.rank === 1 && q.score >= minimumScore).length / evaluation.length),
      missingRejected: round(absent.filter((q) => q.score < minimumScore).length / absent.length), cases,
    };
  } finally { await embedder.close(); }
}

if (process.argv[2] === "--worker") {
  console.log(JSON.stringify(await measure(embeddingModel(process.argv[3]))));
} else {
  const measurements: ModelMeasurement[] = [];
  for (const key of Object.keys(embeddingModels).map(embeddingModel)) {
    console.log(`Measuring ${key} in an isolated CPU process...`);
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", import.meta.filename, "--worker", key],
      { timeout: 600_000, maxBuffer: 1024 * 1024 });
    const result = JSON.parse(stdout) as ModelMeasurement;
    measurements.push(result);
    console.log(`${key}: recall@1=${result.recallAt1}, p95=${result.queryP95Ms}ms, model=${result.modelMiB}MiB`);
  }
  // Rank by held-out retrieval quality, then warm CPU latency. This is not a universal model ranking.
  const selected = [...measurements].sort((a, b) => b.recallAt1 - a.recallAt1 || b.mrr - a.mrr || a.queryP95Ms - b.queryP95Ms)[0];
  const report = {
    measuredAt: new Date().toISOString(), platform: `${os.platform()}-${os.arch()}`, cpu: os.cpus()[0].model,
    memoryGiB: os.totalmem() / 2 ** 30, runtime: process.version, threads: 4, dtype: "q8", repeats: 3,
    transformers: await installedVersion("@huggingface/transformers"), onnxRuntime: await installedVersion("onnxruntime-node"),
    datasetSha256: createHash("sha256").update(await readFile(new URL("./embeddingCases.ts", import.meta.url))).digest("hex"),
    passages: passages.length, calibrationQueries: queries.filter((q) => q.split === "calibration").length + missingQueries.filter((q) => q.split === "calibration").length,
    evaluationQueries: queries.filter((q) => q.split === "evaluation").length + missingQueries.filter((q) => q.split === "evaluation").length,
    selectionRule: "Held-out recall@1, then MRR, then p95 latency; synthetic corpus only. Threshold uses calibration split only.",
    selected: selected.model, measurements,
  };
  await writeFile("docs/embedding-benchmark.json", JSON.stringify(report, null, 2) + "\n");
  console.log(`Selected ${selected.model}. Full reproducible results: docs/embedding-benchmark.json`);
}
