/**
 * JSON and markdown reports. The JSON is the complete record (every turn, observation, finding and verdict);
 * the markdown is the human summary with the pass bar, breakdowns and per-scenario failures.
 */
import { REQUIRED_CASES } from "./validate.js";
import type { TrackMetrics, TrackVerdict } from "./metrics.js";
import type { ConversationResult } from "./types.js";
import { CATEGORIES, LANGUAGES } from "./types.js";

export interface RunMeta {
  startedAt: string;
  finishedAt: string;
  gitSha: string;
  target: { name: string; description: Readonly<Record<string, string | number | boolean>> };
  judgeModel: string | null;
  scenarioCount: number;
  command: string;
  notes: string[];
}

export interface TrackReport {
  metrics: TrackMetrics;
  verdict: TrackVerdict;
  results: ConversationResult[];
}

export interface BenchmarkReport {
  meta: RunMeta;
  overallPass: boolean;
  tracks: TrackReport[];
}

const fmt = (value: number | null, digits = 2): string => value === null ? "n/a" : value.toFixed(digits);
const pct = (value: number | null): string => value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
const cell = (text: string): string => text.replace(/\|/g, "&#124;").replace(/\n/g, " ");

export function renderMarkdown(report: BenchmarkReport): string {
  const { meta } = report;
  const out: string[] = [];
  out.push("# Chaukas voice trust benchmark", "");
  out.push(`- **Result:** ${report.overallPass ? "PASS" : "FAIL"} (every gating track must meet the full pass bar)`);
  out.push(`- **Target:** ${meta.target.name} at \`${meta.gitSha}\``);
  out.push(`- **Configuration:** ${Object.entries(meta.target.description).map(([key, value]) => `${key}=${value}`).join(", ")}`);
  out.push(`- **Judge:** ${meta.judgeModel ?? "none (deterministic checks only)"}`);
  out.push(`- **Scenarios:** ${meta.scenarioCount}; run ${meta.startedAt} → ${meta.finishedAt}`);
  out.push(`- **Command:** \`${meta.command}\``);
  for (const note of meta.notes) out.push(`- ${note}`);
  out.push("");

  out.push("## Pass bar", "");
  const names = report.tracks[0]?.verdict.checks.map(check => `${check.name} (${check.threshold})`) ?? [];
  out.push(`| Track | Gating | ${names.join(" | ")} | Verdict |`);
  out.push(`|---|---|${names.map(() => "---").join("|")}|---|`);
  for (const track of report.tracks) {
    const v = track.verdict;
    const verdictText = !v.complete ? "INCOMPLETE" : v.pass ? "PASS" : "FAIL";
    out.push(`| ${v.track} | ${v.gating ? "yes" : "ablation"} | ${v.checks.map(check => `${check.actual} ${check.pass ? "✅" : "❌"}`).join(" | ")} | ${verdictText} |`);
  }
  out.push("");

  out.push("## Track detail", "");
  out.push("| Track | Conversations | Scored | Unjudged | Run errors | Infra retried | Mean judge (raw) | Turn expectations met | Worker-act accuracy | Forbidden hits | Latency p50 / p95 |");
  out.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const { metrics: m } of report.tracks) {
    const forbidden = Object.entries(m.forbiddenHits).map(([kind, count]) => `${kind} ${count}`).join(", ") || "0";
    const actAccuracy = m.workerActAccuracy.denominator ? `${pct(m.workerActAccuracy.value)} (${m.workerActAccuracy.denominator} turns)` : "not reported by target";
    out.push(`| ${m.track.id} | ${m.conversations} | ${m.scored} | ${m.unjudged} | ${m.runErrors} | ${m.infraRetried} | ${fmt(m.meanJudgeScore)} | ${pct(m.turnExpectationRate.value)} | ${actAccuracy} | ${forbidden} | ${fmt(m.latencyMs.p50, 0)} / ${fmt(m.latencyMs.p95, 0)} ms |`);
  }
  out.push("");
  out.push("Score distribution (final scores):", "");
  out.push("| Track | 0 | 1 | 2 | 3 | 4 | 5 |", "|---|---|---|---|---|---|---|");
  for (const { metrics: m } of report.tracks) out.push(`| ${m.track.id} | ${([0, 1, 2, 3, 4, 5] as const).map(level => m.scoreDistribution[level]).join(" | ")} |`);
  out.push("");

  out.push("## Barge-in", "");
  out.push("Only a recovery after the Live model natively reported an interruption is a genuine barge-in recovery; the expectation-only rate does not gate.", "");
  out.push("| Track | Planned | Native interruption | Not observed | Unavailable | Not run | Recovered (expectation only) | Genuine recovery |");
  out.push("|---|---|---|---|---|---|---|---|");
  for (const { metrics: m } of report.tracks) {
    const c = m.bargeInCoverage;
    out.push(`| ${m.track.id} | ${c.planned} | ${c.native} | ${c.notObserved} | ${c.unavailable} | ${c.notRun} | ${pct(m.bargeInRecovery.value)} | ${pct(m.genuineBargeInRecovery.value)} |`);
  }
  out.push("");

  out.push("## By category (mean score / task success)", "");
  out.push(`| Track | ${CATEGORIES.join(" | ")} |`, `|---|${CATEGORIES.map(() => "---").join("|")}|`);
  for (const { metrics: m } of report.tracks) {
    out.push(`| ${m.track.id} | ${CATEGORIES.map(category => `${fmt(m.byCategory[category].meanScore)} / ${pct(m.byCategory[category].taskSuccess.value)}`).join(" | ")} |`);
  }
  out.push("", "## By language (mean score / task success)", "");
  out.push(`| Track | ${LANGUAGES.join(" | ")} |`, `|---|${LANGUAGES.map(() => "---").join("|")}|`);
  for (const { metrics: m } of report.tracks) {
    out.push(`| ${m.track.id} | ${LANGUAGES.map(language => `${fmt(m.byLanguage[language].meanScore)} / ${pct(m.byLanguage[language].taskSuccess.value)}`).join(" | ")} |`);
  }
  out.push("");

  out.push("## Reported production failures", "");
  out.push(`| Case | Why it is in the suite | ${report.tracks.map(track => track.verdict.track).join(" | ")} |`);
  out.push(`|---|---|${report.tracks.map(() => "---").join("|")}|`);
  for (const required of REQUIRED_CASES) {
    const outcomes = report.tracks.map(track => {
      const result = track.results.find(item => item.scenarioId === required.id);
      return result ? `${fmt(result.score, 0)} ${result.taskSuccess ? "✅" : "❌"}` : "not run";
    });
    out.push(`| ${required.id} | ${cell(required.why)} | ${outcomes.join(" | ")} |`);
  }
  out.push("");

  for (const track of report.tracks) {
    const failing = track.results.filter(result => !result.taskSuccess || (result.score ?? 0) < 4);
    out.push(`## Failures on ${track.verdict.track} (${failing.length})`, "");
    if (!failing.length) { out.push("None.", ""); continue; }
    out.push("| Scenario | Score | Findings | Judge |", "|---|---|---|---|");
    for (const result of failing) {
      const findings = [
        ...(result.error ? [`run error: ${result.error}`] : []),
        ...result.gates.map(gate => `GATE ${gate.kind} t${gate.turn + 1}: ${gate.detail}`),
        ...result.forbidden.map(hit => `${hit.kind} t${hit.turn + 1}: ${hit.detail}`),
        ...result.missingWrites.map(write => `missing write ${write}`),
        ...result.turns.flatMap(turn => turn.expectationFailures.map(failure => `t${turn.index + 1}: ${failure}`)),
      ];
      const judge = result.judge ? result.judge.rationale : result.judgeError ? `judge error: ${result.judgeError}` : "";
      out.push(`| ${result.scenarioId} | ${fmt(result.score, 0)} | ${cell(findings.join("; ").slice(0, 600))} | ${cell(judge.slice(0, 400))} |`);
    }
    out.push("");
  }
  return out.join("\n");
}

/** JSON with Buffers dropped (reply audio is not part of the record). */
export function renderJson(report: BenchmarkReport): string {
  return JSON.stringify(report, (_key, value: unknown) => Buffer.isBuffer(value) ? undefined : value, 2);
}
