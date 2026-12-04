import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FeatureExtractionPipeline } from "@huggingface/transformers";
import { KnowledgeError } from "./knowledge.js";

export const embeddingModels = {
  "e5-small": {
    repository: "Xenova/multilingual-e5-small", revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    weightSha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
    dimensions: 384, pooling: "mean", prefix: true, license: "MIT", minimumScore: 0.82,
  },
  "e5-base": {
    repository: "Xenova/multilingual-e5-base", revision: "1ec9243030a27d1a115d5c340572074c125b58b2",
    weightSha256: "df7a9a29309e3ad491e1783adf8baee710262cc06079c7cbab63c630277fac94",
    dimensions: 768, pooling: "mean", prefix: true, license: "MIT", minimumScore: 0.8,
  },
  "multilingual-minilm": {
    repository: "Xenova/paraphrase-multilingual-MiniLM-L12-v2", revision: "2c4055b12046f11709e9df2c122e59ffbdc2f900",
    weightSha256: "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc",
    dimensions: 384, pooling: "mean", prefix: false, license: "Apache-2.0", minimumScore: 0.43,
  },
  "bge-m3": {
    repository: "Xenova/bge-m3", revision: "4de13258303883538bd53b696b452bf8099f0858",
    weightSha256: "0826f8c1ab9edf1801db86c61919d4d108e8bfc0b809ec823ad366882ff0b77d",
    dimensions: 1024, pooling: "cls", prefix: false, license: "MIT", minimumScore: 0.59,
  },
} as const;
export type EmbeddingModel = keyof typeof embeddingModels;
export const modelFiles = ["config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "onnx/model_quantized.onnx"];
export const defaultModelDirectory = ".cache/embeddings";

export function embeddingModel(value: string): EmbeddingModel {
  if (!Object.hasOwn(embeddingModels, value)) throw new KnowledgeError("setup_required", `Unsupported local embedding model: ${value}.`, 503);
  return value as EmbeddingModel;
}
export function modelPath(key: EmbeddingModel, directory = defaultModelDirectory): string {
  return path.resolve(directory, key, embeddingModels[key].revision);
}
export function modelFingerprint(key: EmbeddingModel): string {
  const m = embeddingModels[key];
  return `${m.repository}@${m.revision}:q8:${m.pooling}:${m.prefix ? "e5-prefix" : "plain"}:512:v1`;
}
export async function verifyModelArtifact(key: EmbeddingModel, directory = defaultModelDirectory, manifestSha256?: string): Promise<void> {
  const root = modelPath(key, directory);
  const bytes = await readFile(path.join(root, "download.json"));
  if (manifestSha256 !== undefined && (!/^[a-f0-9]{64}$/.test(manifestSha256)
    || createHash("sha256").update(bytes).digest("hex") !== manifestSha256)) {
    throw new KnowledgeError("local_model_unavailable", "Model artifact manifest does not match the approved deployment digest.", 503);
  }
  const manifest: unknown = JSON.parse(bytes.toString("utf8"));
  if (!manifest || typeof manifest !== "object" || !("fingerprint" in manifest) || manifest.fingerprint !== modelFingerprint(key)
    || !("files" in manifest) || !manifest.files || typeof manifest.files !== "object") {
    throw new KnowledgeError("local_model_unavailable", "Invalid model artifact manifest.", 503);
  }
  for (const file of modelFiles) {
    const expected = Reflect.get(manifest.files, file);
    const actual = createHash("sha256").update(await readFile(path.join(root, file))).digest("hex");
    if (typeof expected !== "string" || expected !== actual
      || file.endsWith(".onnx") && actual !== embeddingModels[key].weightSha256) {
      throw new KnowledgeError("local_model_unavailable", `Model artifact checksum mismatch: ${file}.`, 503);
    }
  }
}
export interface Embedder {
  readonly fingerprint: string;
  readonly dimensions: number;
  embed(texts: string[], kind: "query" | "passage", signal: AbortSignal): Promise<number[][]>;
}

export class LocalEmbedder implements Embedder {
  readonly fingerprint: string;
  readonly dimensions: number;
  private extractor?: FeatureExtractionPipeline;
  private queue: Promise<void> = Promise.resolve();
  private constructor(readonly key: EmbeddingModel, private directory: string) {
    this.fingerprint = modelFingerprint(key);
    this.dimensions = embeddingModels[key].dimensions;
  }

  static async load(key: EmbeddingModel, directory = defaultModelDirectory): Promise<LocalEmbedder> {
    const instance = new LocalEmbedder(key, directory);
    await instance.load();
    return instance;
  }

  private async load(): Promise<void> {
    const directory = modelPath(this.key, this.directory);
    try {
      await verifyModelArtifact(this.key, this.directory);
      const { env, pipeline } = await import("@huggingface/transformers");
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      this.extractor = await pipeline("feature-extraction", directory, {
        dtype: "q8", device: "cpu", local_files_only: true,
        session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
      });
      this.extractor.tokenizer.model_max_length = 512;
    } catch (e) {
      throw new KnowledgeError("local_model_unavailable", `Local model ${this.key} could not load: ${e instanceof Error ? e.message : String(e)} Run npm run embedding-setup -- ${this.key}.`, 503);
    }
  }

  embed(texts: string[], kind: "query" | "passage", signal: AbortSignal): Promise<number[][]> {
    const work = this.queue.then(async () => {
      signal.throwIfAborted();
      if (!this.extractor) throw new KnowledgeError("local_model_unavailable", "Local embedding model is closed.", 503);
      const m = embeddingModels[this.key];
      const vectors: number[][] = [];
      // Small batches bound memory; inference cannot be interrupted inside an ONNX call.
      for (let i = 0; i < texts.length; i += 4) {
        signal.throwIfAborted();
        const input = texts.slice(i, i + 4).map((text) => m.prefix ? `${kind}: ${text}` : text);
        const tokens = this.extractor.tokenizer(input, { padding: true, truncation: false });
        if (tokens.input_ids.dims[1] > 512) {
          throw new KnowledgeError("embedding_input_too_long", "Local embedding inputs must fit 512 tokens; shorten the question or excerpt.");
        }
        const output = await this.extractor(input, { pooling: m.pooling, normalize: true });
        signal.throwIfAborted();
        for (const vector of output.tolist()) {
          if (!Array.isArray(vector) || vector.length !== this.dimensions || !vector.every((v: unknown) => typeof v === "number" && Number.isFinite(v))) {
            throw new KnowledgeError("invalid_embedding", "Local model returned an invalid vector.", 503);
          }
          vectors.push(vector);
        }
      }
      return vectors;
    });
    this.queue = work.then(() => {}, () => {});
    return work;
  }

  async close(): Promise<void> {
    await this.queue;
    await this.extractor?.dispose();
    this.extractor = undefined;
  }
}

export function cosine(left: number[], right: number[]): number {
  if (!left.length || left.length !== right.length || !left.every(Number.isFinite) || !right.every(Number.isFinite)) {
    throw new KnowledgeError("invalid_embedding", "Embedding dimensions or values do not match.", 503);
  }
  let dot = 0, l = 0, r = 0;
  for (let i = 0; i < left.length; i++) { dot += left[i] * right[i]; l += left[i] ** 2; r += right[i] ** 2; }
  if (!l || !r) throw new KnowledgeError("invalid_embedding", "Embedding has zero magnitude.", 503);
  return dot / Math.sqrt(l * r);
}
