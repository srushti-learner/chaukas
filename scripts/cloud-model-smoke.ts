import { performance } from "node:perf_hooks";
import { LocalEmbedder, cosine, embeddingModels, verifyModelArtifact } from "../src/localEmbedding.js";

const directory = process.env.RAG_LOCAL_MODEL_DIR;
const digest = process.env.RAG_ARTIFACT_MANIFEST_SHA256;
if (process.platform !== "linux" || !directory?.startsWith("/") || !digest) {
  throw new Error("Qualify the approved artifact in Linux with an explicit model directory and manifest digest.");
}
await verifyModelArtifact("bge-m3", directory, digest);
const started = performance.now();
const model = await LocalEmbedder.load("bge-m3", directory);
const loaded = performance.now();
const queries = [
  ["en", "What color is the label on the motor?"],
  ["hi", "मोटर पर लगे लेबल का रंग क्या है?"],
  ["mr", "मोटरवरील लेबलचा रंग कोणता आहे?"],
  ["bn", "মোটরের লেবেলের রং কী?"],
  ["ta", "மோட்டாரில் உள்ள லேபிளின் நிறம் என்ன?"],
  ["te", "మోటారుపై ఉన్న లేబుల్ రంగు ఏమిటి?"],
];
try {
  const signal = AbortSignal.timeout(180000);
  const passages = await model.embed([
    "The label on the synthetic motor is blue.",
    "The synthetic lunch menu is rice and vegetables.",
    "The synthetic office calendar lists a holiday in June.",
  ], "passage", signal);
  const vectors = await model.embed(queries.map(([, query]) => query), "query", signal);
  const results = queries.map(([language], index) => {
    const scores = passages.map(passage => cosine(vectors[index], passage));
    const rank = scores.indexOf(Math.max(...scores));
    return { language, rank, score: scores[0], passes: rank === 0 && scores[0] >= embeddingModels["bge-m3"].minimumScore };
  });
  console.log(JSON.stringify({
    fingerprint: model.fingerprint, dimensions: model.dimensions, platform: process.platform, arch: process.arch,
    loadMs: loaded - started, inferenceMs: performance.now() - loaded,
    maxRssKiB: process.resourceUsage().maxRSS, minimumScore: embeddingModels["bge-m3"].minimumScore, results,
  }, null, 2));
  if (results.some(result => !result.passes)) throw new Error("Real multilingual embedding qualification failed; do not lower the threshold or substitute a model to bypass it.");
} finally { await model.close(); }
