import type { GoogleGenAI, GenerateContentParameters, GenerateContentResponseUsageMetadata, UsageMetadata } from "@google/genai";
import { AsyncLocalStorage } from "node:async_hooks";

type Tokens = GenerateContentResponseUsageMetadata | UsageMetadata;
interface UsageRoute { vertex: boolean; location?: string }
const PRICING_SOURCE = "https://cloud.google.com/model-garden/pricing";
const PRICING_AS_OF = "2026-11-29";
const token = (value: number | undefined) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
export function listPriceObservation(model: string, route: UsageRoute | undefined, usage: Tokens | undefined) {
  const unpriced = (reason: string) => ({ usd: null, reason });
  if (!route?.vertex || !route.location || !usage) return unpriced("Verified Vertex route or usage missing.");
  const prompt = token(usage.promptTokenCount), total = token(usage.totalTokenCount);
  const response = token("responseTokenCount" in usage ? usage.responseTokenCount
    : "candidatesTokenCount" in usage ? usage.candidatesTokenCount : undefined);
  const thoughts = usage.thoughtsTokenCount === undefined ? 0 : token(usage.thoughtsTokenCount);
  const tool = usage.toolUsePromptTokenCount === undefined ? 0 : token(usage.toolUsePromptTokenCount);
  if (prompt === null || response === null || thoughts === null || tool === null
    || total !== prompt + response + thoughts + tool) return unpriced("Missing or unreconciled token totals.");
  const output = "responseTokensDetails" in usage ? usage.responseTokensDetails
    : "candidatesTokensDetails" in usage ? usage.candidatesTokensDetails : undefined;
  if (model === "gemini-3.5-flash") {
    const cached = token(usage.cachedContentTokenCount);
    if (cached === null || cached > prompt) return unpriced("Cache count not reported or invalid.");
    if (output?.some(item => item.modality !== "TEXT")) return unpriced("Unpriced output modality.");
    const factor = route.location === "global" ? 1 : 1.1;
    return { usd: ((prompt + tool - cached) * 1.5 + cached * .15 + (response + thoughts) * 9) * factor / 1e6,
      reason: "Source-dated model-token list estimate; not an invoice." };
  }
  if (model !== "gemini-3.8-live" || route.location === "global") return unpriced("Model/region rates not verified.");
  if (usage.cachedContentTokenCount) return unpriced("Live cache rates unavailable.");
  const price = (details: Tokens["promptTokensDetails"], expected: number, rates: Record<string, number>) => {
    if (!details) return null;
    let count = 0, amount = 0;
    for (const item of details) {
      const n = token(item.tokenCount), rate = item.modality ? rates[item.modality] : undefined;
      if (n === null || typeof rate !== "number") return null;
      count += n; amount += n * rate;
    }
    return count === expected ? amount : null;
  };
  const input = price(usage.promptTokensDetails, prompt, { TEXT: .75, AUDIO: 3, IMAGE: 1, VIDEO: 1 });
  const toolInput = tool === 0 ? 0 : price(usage.toolUsePromptTokensDetails, tool, { TEXT: .75, AUDIO: 3, IMAGE: 1, VIDEO: 1 });
  const generated = price(output, response, { TEXT: 4.5, AUDIO: 12, VIDEO: 1 });
  if (input === null || toolInput === null || generated === null) return unpriced("Missing, unsupported or unreconciled modality counts.");
  return { usd: (input + toolInput + generated + thoughts * 4.5) / 1e6,
    reason: "Individual reported-event list estimate; event delta/cumulative semantics and billing remain unreconciled." };
}
interface UsageContext { session_id: string; tool_call_id?: string; turn_id?: string; request_id?: string }
interface Failure { name: string; http_status: number | null; code: string | number | null; cause?: Failure }
export function modelFailure(error: unknown): Failure {
  const failure = failureFields(error);
  const cause = error && typeof error === "object" && "cause" in error ? error.cause : undefined;
  if (cause && cause !== error) {
    const fields = failureFields(cause);
    if (typeof fields.code === "string" && !/^(?:E[A-Z_]{1,30}|UND_ERR_[A-Z_]{1,50})$/.test(fields.code)) fields.code = null;
    failure.cause = fields;
  }
  return failure;
}
function failureFields(error: unknown): Failure {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const http = [status, code].find(value => typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599);
  return {
    name: error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(error.name) ? error.name : "UnknownError",
    http_status: typeof http === "number" ? http : null,
    code: typeof code === "number" && Number.isSafeInteger(code) ? code
      : typeof code === "string" && /^[A-Z0-9_-]{1,80}$/.test(code) ? code : null,
  };
}
const context = new AsyncLocalStorage<UsageContext>();
export const withModelUsageContext = <T>(value: UsageContext, run: () => T): T => context.run(value, run);
export function bindModelRequest(turnId: string, requestId?: string): void {
  const current = context.getStore();
  if (current) { current.turn_id = turnId; current.request_id = requestId; }
}
interface UsageEntry {
  id: number; purpose: string; model: string; status: "active" | "completed" | "failed";
  started: number; elapsed_ms: number; usage_events: number;
  prompt_tokens: number | null; output_tokens: number | null; cached_tokens: number | null; thought_tokens: number | null;
  context?: UsageContext;
  route?: UsageRoute;
  failure?: ReturnType<typeof modelFailure>;
  observations: { usage: Tokens; list_estimate: ReturnType<typeof listPriceObservation> }[];
}
export class ModelUsage {
  private sequence = 0;
  private entries: UsageEntry[] = [];
  private counts: Record<string, number> = {};
  begin(purpose: string, model: string, route?: UsageRoute): UsageEntry {
    this.counts[purpose] = (this.counts[purpose] ?? 0) + 1;
    const entry: UsageEntry = { id: ++this.sequence, purpose, model, status: "active", started: Date.now(),
      elapsed_ms: 0, usage_events: 0, prompt_tokens: null, output_tokens: null, cached_tokens: null, thought_tokens: null,
      observations: [], route };
    if (context.getStore()) entry.context = { ...context.getStore()! };
    this.entries.push(entry);
    if (this.entries.length > 128) this.entries.shift();
    return entry;
  }
  observe(entry: UsageEntry, usage: Tokens | undefined): void {
    if (!usage) return;
    const sum = (current: number | null, value: number | undefined) => {
      const n = token(value);
      return n === null || (entry.usage_events > 0 && current === null) ? null : (current ?? 0) + n;
    };
    entry.prompt_tokens = sum(entry.prompt_tokens, usage.promptTokenCount);
    entry.output_tokens = sum(entry.output_tokens, "responseTokenCount" in usage ? usage.responseTokenCount
      : "candidatesTokenCount" in usage ? usage.candidatesTokenCount : undefined);
    entry.cached_tokens = sum(entry.cached_tokens, usage.cachedContentTokenCount);
    entry.thought_tokens = sum(entry.thought_tokens, usage.thoughtsTokenCount);
    entry.usage_events++;
    entry.observations.push({ usage, list_estimate: listPriceObservation(entry.model, entry.route, usage) });
    if (entry.observations.length > 16) entry.observations.shift();
  }
  end(entry: UsageEntry, failed = false, failure?: ReturnType<typeof modelFailure>): void {
    if (entry.status !== "active") return;
    entry.status = failed ? "failed" : "completed";
    if (failure) entry.failure = failure;
    entry.elapsed_ms = Date.now() - entry.started;
  }
  report() {
    return { call_counts: { ...this.counts }, recent_calls: this.entries.map(entry => ({ ...entry,
      elapsed_ms: entry.status === "active" ? Date.now() - entry.started : entry.elapsed_ms,
      token_status: entry.usage_events ? "reported_events" : "unavailable" })),
      retention: "Last 128 call records and last 16 metadata observations per call; call counts are process-lifetime totals.",
      cost_usd: null, cost_status: "unpriced",
      pricing_source: PRICING_SOURCE, pricing_as_of: PRICING_AS_OF,
      limitation: "Individual route/metadata-qualified list-price observations are not reconciled billing or a full cost total. Missing usage/modalities/cache counts remain unpriced. Live event sums are not assumed delta or cumulative. Context and progress warmups are included; discounts/taxes/tools/vendor/app infrastructure and cancelled-call billing are excluded." };
  }
}
export const modelUsage = new ModelUsage();

export async function generateContent(client: GoogleGenAI, parameters: GenerateContentParameters, purpose: string, location?: string) {
  const entry = modelUsage.begin(purpose, parameters.model, { vertex: client.vertexai, location });
  try {
    const result = await client.models.generateContent(parameters);
    modelUsage.observe(entry, result.usageMetadata);
    modelUsage.end(entry);
    return result;
  } catch (error) { modelUsage.end(entry, true, modelFailure(error)); throw error; }
}

export async function connectLive(client: GoogleGenAI, parameters: Parameters<GoogleGenAI["live"]["connect"]>[0], purpose: string, signal?: AbortSignal, location?: string) {
  const entry = modelUsage.begin(purpose, parameters.model, { vertex: client.vertexai, location }), callbacks = parameters.callbacks;
  const onAbort = () => modelUsage.end(entry, true);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    const session = await client.live.connect({ ...parameters, callbacks: {
      ...callbacks,
      onmessage: message => { modelUsage.observe(entry, message.usageMetadata); callbacks.onmessage(message); },
      onerror: error => { signal?.removeEventListener("abort", onAbort); modelUsage.end(entry, true); callbacks.onerror?.(error); },
      onclose: event => { signal?.removeEventListener("abort", onAbort); modelUsage.end(entry); callbacks.onclose?.(event); },
    } });
    const close = session.close.bind(session);
    session.close = () => { signal?.removeEventListener("abort", onAbort); modelUsage.end(entry); close(); };
    return session;
  } catch (error) { signal?.removeEventListener("abort", onAbort); modelUsage.end(entry, true); throw error; }
}
