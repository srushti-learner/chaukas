/**
 * Benchmark the LOCAL stages of the Chaukas pipeline (no network, no Gemini).
 *
 * This measures only our own code: matching, risk, read-back build, audit write, idempotent execute.
 * Model time (Live end-of-speech wait, Live generation, second listen, read-back audio) is NOT included:
 * measure that on Day 1 with the real services (see docs/LATENCY.md).
 *
 * Run: npm run bench [-- 400]
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../src/config.js";
import { connect } from "../src/db.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { AliasIndex } from "../src/resolve.js";
import { MockSecondListener } from "../src/secondListen.js";
import { seed } from "../src/seed.js";
import { LatencyStats, type StageReport, now, percentile } from "../src/timing.js";

const MACHINES = ["press 14", "press 4", "lathe 3", "cnc 7", "grinder 5", "compressor 2", "conveyor a", "boiler 1",
  "drill 9", "lathe 13", "cnc 17", "grinder 15", "press chauda", "compressor barah", "conveyor b"];
const PARTS = ["bearing 6205", "bearing 6305", "seal 50", "belt a40", "hydraulic oil", "grease", "fuse 16", "bolt m12",
  "chhe do shunya paanch bearing", "oring 14", "filter", "gear oil", "nut m10", "contactor 18", "belt a44"];

function summary(v: number[]): StageReport {
  const s = [...v].sort((a, b) => a - b);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, p50: r3(percentile(s, 0.5)), p95: r3(percentile(s, 0.95)), p99: r3(percentile(s, 0.99)), max: r3(s[s.length - 1]) };
}

function shuffled<T>(a: T[], seedValue = 7): T[] {
  let x = seedValue;
  const rnd = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const out = [...a];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function print(rep: Record<string, StageReport>, keys: string[]) {
  console.log(`${"stage".padEnd(22)}${"n".padStart(6)}${"p50 ms".padStart(10)}${"p95 ms".padStart(10)}${"p99 ms".padStart(10)}${"max ms".padStart(10)}`);
  for (const k of keys) {
    const r = rep[k];
    if (r) console.log(`${k.padEnd(22)}${String(r.n).padStart(6)}${String(r.p50).padStart(10)}${String(r.p95).padStart(10)}${String(r.p99).padStart(10)}${String(r.max).padStart(10)}`);
  }
}

async function run(n: number, dbPath: string) {
  const conn = connect(dbPath);
  seed(conn);
  const idx = AliasIndex.fromDb(conn);
  const stats = new LatencyStats(n + 10);
  const c = new Chaukas(defaultConfig(), conn, idx, new MockSecondListener(), stats);
  const combos = shuffled(MACHINES.flatMap((m) => PARTS.map((p) => [m, p] as const)));
  const propose: number[] = [];
  const reply: number[] = [];
  let executed = 0;
  const statuses: Record<string, number> = {};
  for (const [m, p] of combos.slice(0, n)) { // at most MACHINES x PARTS unique pairs
    const s = new Session();
    s.utterance = { pcm: Buffer.alloc(3200), task: null };
    let t = now();
    const out = await c.propose(s, "report_breakdown", { machine: m, issue: "hydraulic leak", parts: [{ part: p, quantity: 2 }] });
    propose.push(now() - t);
    statuses[out.status] = (statuses[out.status] ?? 0) + 1;
    if (out.status !== "readback") continue;
    c.onPlaybackDone(s);
    t = now();
    const r = await c.handleReply(s, "haan");
    reply.push(now() - t);
    if (r.status === "executed") executed += 1;
  }
  const rep: Record<string, StageReport> = { ...stats.report(), propose_total: summary(propose), confirm_to_executed: summary(reply) };
  // resolve microbenchmark
  const N = 5000;
  const t = now();
  for (let i = 0; i < N; i++) {
    idx.resolve("machine", MACHINES[i % MACHINES.length]);
    idx.resolve("part", PARTS[i % PARTS.length]);
  }
  const per = (now() - t) / (2 * N);
  conn.close();
  return { rep, executed, per, statuses };
}

const n = Number(process.argv[2] ?? 400);
console.log(`node ${process.versions.node} on ${os.arch()}, ${os.platform()}, ${os.cpus().length} CPUs`);
const file = path.join(mkdtempSync(path.join(os.tmpdir(), "chaukas-bench-")), "bench.db");
for (const [label, p] of [["in-memory SQLite", ":memory:"], ["file SQLite (WAL)", file]] as const) {
  const { rep, executed, per, statuses } = await run(n, p);
  const total = Object.values(statuses).reduce((a, b) => a + b, 0);
  console.log(`\n== ${label}: ${total} write requests, ${executed} executed; outcomes ${JSON.stringify(statuses)} ==`);
  print(rep, ["resolve", "second_listen_wait", "readback_build", "audit", "propose_total", "confirm_to_executed"]);
  console.log(`resolve() alone, average over ${2 * 5000} calls: ${per.toFixed(3)} ms`);
}
