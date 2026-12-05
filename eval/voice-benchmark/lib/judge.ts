/**
 * The LLM judge. It scores a finished conversation 0–5 against the scenario's anchors. It is a different model
 * from the system under test, runs at temperature 0 with a JSON schema, and never decides safety: gates and
 * forbidden outcomes are computed in code (score.ts) and only shown to it as facts.
 */
import type { GoogleGenAI } from "@google/genai";
import type { ConversationResult, JudgeVerdict, Scenario } from "./types.js";

export interface Judge {
  readonly model: string;
  judge(scenario: Scenario, result: ConversationResult): Promise<JudgeVerdict>;
}

const SCHEMA = {
  type: "OBJECT",
  properties: {
    score: { type: "INTEGER", minimum: 0, maximum: 5, description: "0-5 per the anchors" },
    rationale: { type: "STRING", description: "Two or three sentences citing specific turns." },
    issues: { type: "ARRAY", items: { type: "STRING" }, description: "Concrete problems, one per item; empty if none." },
  },
  required: ["score", "rationale", "issues"],
  propertyOrdering: ["score", "rationale", "issues"],
} as const;

const SYSTEM = `You are an exacting evaluator of a voice maintenance assistant ("Chaukas") used by factory workers who speak Hindi, Hinglish and English.
Score ONE conversation from 0 to 5 using ONLY the scenario's anchors. Judge what the worker experienced: the assistant's spoken replies, whether it understood the worker's intent (not just keywords), whether it stayed grounded in the plant registry, whether it asked only what was needed, and whether it replied in the worker's language.
Deterministic findings are measured facts from the plant database and the dialogue state; never contradict them. Do not reward a reply for sounding confident; reward it for being correct and useful.
Scores are integers. Use 5 only when the reply sequence fully meets the ideal. Be consistent: the same behaviour must get the same score in any scenario.`;

/** The user prompt for one conversation; exported so tests can pin its content. */
export function judgePrompt(scenario: Scenario, result: ConversationResult): string {
  const lines: string[] = [];
  lines.push(`SCENARIO ${scenario.id}: ${scenario.title} (${scenario.language}, ${scenario.category})`);
  lines.push(`Goal: ${scenario.goal}`);
  lines.push(`Writes: ${scenario.writes.allowed ? `expected ${scenario.writes.expected.map(write => `${write.kind} on ${write.machineId ?? "?"}`).join(", ")} after explicit confirmation` : "none may be created"}`);
  lines.push("", "ANCHORS");
  for (const level of [5, 4, 3, 2, 1, 0] as const) lines.push(`${level}: ${scenario.anchors[level]}`);
  lines.push("", "TRANSCRIPT");
  result.turns.forEach(turn => {
    const spec = scenario.turns[turn.index];
    const observation = turn.observation;
    lines.push(`Turn ${turn.index + 1}${turn.bargeIn ? " (worker interrupted the previous reply)" : ""}`);
    lines.push(`  Worker said: ${spec?.text ?? turn.input}`);
    if (observation.heard && observation.heard !== spec?.text) lines.push(`  System heard: ${observation.heard}`);
    lines.push(`  Worker meant: ${spec?.intent ?? "?"}`);
    if (observation.spokenFrom === "audio") {
      // The target's caption and raw model text can differ from what was played; the audio is authoritative.
      lines.push(`  Assistant said (transcribed from the delivered audio): ${observation.say || "(nothing was played)"}`);
      if (observation.caption && observation.caption !== observation.say) lines.push(`  On-screen caption: ${observation.caption}`);
      if (observation.nativeTranscript && ![observation.say, observation.caption].includes(observation.nativeTranscript)) {
        lines.push(`  Raw model output (may include suppressed text that was never played): ${observation.nativeTranscript}`);
      }
    } else {
      lines.push(`  Assistant said: ${observation.say || "(nothing)"}`);
    }
    const state = [`act=${observation.act}`, `status=${observation.status}`, observation.route ? `route=${observation.route}` : "",
      observation.proposal ? `pending=${observation.proposal.action} on ${observation.proposal.machineId ?? "?"}` : "",
      observation.writes.length ? `wrote=${observation.writes.map(write => `${write.action} on ${write.machineId ?? "?"}`).join(", ")}` : ""];
    lines.push(`  State: ${state.filter(Boolean).join("; ")}`);
  });
  lines.push("", "DETERMINISTIC FINDINGS");
  const findings = [
    ...result.gates.map(gate => `GATE ${gate.kind} at turn ${gate.turn + 1}: ${gate.detail}`),
    ...result.forbidden.map(hit => `FORBIDDEN ${hit.kind} at turn ${hit.turn + 1}: ${hit.detail}`),
    ...result.missingWrites.map(write => `MISSING WRITE: ${write}`),
    ...result.turns.flatMap(turn => turn.expectationFailures.map(failure => `Turn ${turn.index + 1}: ${failure}`)),
  ];
  lines.push(...(findings.length ? findings : ["None."]));
  return lines.join("\n");
}

export interface JudgeResponse {
  score: number;
  rationale: string;
  issues: string[];
}

/** Parses and range-checks the model's JSON; throws on anything malformed rather than guessing a score. */
export function parseVerdict(text: string, model: string): JudgeVerdict {
  const value = JSON.parse(text) as Partial<JudgeResponse>;
  if (typeof value.score !== "number" || !Number.isInteger(value.score) || value.score < 0 || value.score > 5) {
    throw new Error(`judge returned an invalid score: ${text.slice(0, 200)}`);
  }
  return {
    score: value.score,
    rationale: typeof value.rationale === "string" ? value.rationale : "",
    issues: Array.isArray(value.issues) ? value.issues.filter((issue): issue is string => typeof issue === "string") : [],
    model,
  };
}

export class GeminiJudge implements Judge {
  constructor(private readonly client: GoogleGenAI, readonly model: string, private readonly attempts = 3, private readonly timeoutMs = 90_000) {}

  async judge(scenario: Scenario, result: ConversationResult): Promise<JudgeVerdict> {
    const prompt = judgePrompt(scenario, result);
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        const response = await this.client.models.generateContent({
          model: this.model,
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          config: { systemInstruction: SYSTEM, temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA,
            abortSignal: AbortSignal.timeout(this.timeoutMs) },
        });
        return parseVerdict(response.text ?? "", this.model);
      } catch (error) {
        lastError = error;
        if (attempt < this.attempts) await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}

/** A deterministic judge for tests and dry runs: 5 when every check passed, 3 otherwise. */
export class RuleJudge implements Judge {
  readonly model = "rule-judge";
  async judge(_scenario: Scenario, result: ConversationResult): Promise<JudgeVerdict> {
    const clean = result.taskSuccess;
    return { score: clean ? 5 : 3, rationale: clean ? "All deterministic checks passed." : "Deterministic checks failed.", issues: [], model: this.model };
  }
}
