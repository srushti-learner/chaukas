/**
 * Per-turn stage timing. Every pipeline stage is timed from day one, so latency is visible, not guessed.
 *
 * Uses performance.now() (monotonic). A TurnTrace holds named stage durations (ms) and named marks.
 * LatencyStats keeps a rolling window per stage and reports p50 / p95 / p99.
 */
import { performance } from "node:perf_hooks";

export const now = (): number => performance.now();
const r2 = (x: number) => Math.round(x * 100) / 100;

export interface TraceSummary {
  turn_id: string;
  action: string;
  stages_ms: Record<string, number>;
  total_ms: number;
  notes: Record<string, unknown>;
}

export class TurnTrace {
  readonly t0 = now();
  stages: Record<string, number> = {};
  marks: Record<string, number> = {};
  notes: Record<string, unknown> = {};

  constructor(public turnId: string, public action = "") {}
  onStage?: (name: string) => void;

  mark(name: string): number {
    const t = now();
    this.marks[name] = t;
    return t;
  }

  sinceStartMs(name: string): number | null {
    const t = this.marks[name];
    return t === undefined ? null : t - this.t0;
  }

  /** Time a synchronous stage. */
  stage<T>(name: string, fn: () => T): T {
    this.onStage?.(name);
    const s = now();
    try {
      return fn();
    } finally {
      this.add(name, now() - s);
    }
  }

  /** Time an asynchronous stage. */
  async stageAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
    this.onStage?.(name);
    const s = now();
    try {
      return await fn();
    } finally {
      this.add(name, now() - s);
    }
  }

  add(name: string, ms: number): void {
    this.stages[name] = (this.stages[name] ?? 0) + ms;
  }

  totalMs(): number {
    return now() - this.t0;
  }

  summary(): TraceSummary {
    const stages: Record<string, number> = {};
    for (const [k, v] of Object.entries(this.stages)) stages[k] = r2(v);
    return { turn_id: this.turnId, action: this.action, stages_ms: stages, total_ms: r2(this.totalMs()), notes: this.notes };
  }
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const k = (sorted.length - 1) * p;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

export interface StageReport {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export class LatencyStats {
  private data = new Map<string, number[]>();

  constructor(public window = 500) {}

  record(name: string, ms: number): void {
    let arr = this.data.get(name);
    if (!arr) this.data.set(name, (arr = []));
    arr.push(ms);
    if (arr.length > this.window) arr.shift();
  }

  recordTrace(trace: TurnTrace): void {
    for (const [k, v] of Object.entries(trace.stages)) this.record(k, v);
    this.record("local_total", trace.totalMs());
  }

  report(): Record<string, StageReport> {
    const out: Record<string, StageReport> = {};
    for (const [k, arr] of this.data) {
      const v = [...arr].sort((a, b) => a - b);
      out[k] = {
        n: v.length,
        p50: r2(percentile(v, 0.5)),
        p95: r2(percentile(v, 0.95)),
        p99: r2(percentile(v, 0.99)),
        max: r2(v[v.length - 1]),
      };
    }
    return out;
  }
}
