/**
 * Investigation report attached to a breakdown request that followed a voice fault discussion.
 *
 * It records what the worker observed, the approved document guidance they were given and the words they used
 * to ask for the request, so the reviewing engineer sees the diagnosis that came before the ticket. Every field is
 * either the worker's own recorded words or an exact quotation from an approved document; nothing is inferred.
 */
import type { Citation } from "./knowledge.js";

export interface InvestigationGuidance {
  title: string;
  revision: string;
  page: number;
  quote: string;
}

export interface InvestigationReport {
  schemaVersion: 1;
  machine: string;
  symptom: string;
  onset?: string;
  pattern?: string;
  /** Exact approved-document quotations read to the worker before the request; empty when none applied. */
  guidance: InvestigationGuidance[];
  /** The worker's words when asking for the request, e.g. that the suggested checks did not help. */
  requestWords?: string;
  observedAt: number;
}

const MAX_TEXT = 600, MAX_QUOTE = 800, MAX_GUIDANCE = 3;
const CONTROL = /[\u0000-\u001f\u007f]/u;

/** Single-line, bounded text; undefined when nothing usable remains. */
function clean(value: unknown, limit = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/gu, " ").trim();
  return text ? text.slice(0, limit) : undefined;
}

/** The first few exact citations a document answer was grounded on. */
export function investigationGuidance(citations: readonly Citation[]): InvestigationGuidance[] {
  const seen = new Set<string>();
  const guidance: InvestigationGuidance[] = [];
  for (const citation of citations) {
    const quote = clean(citation.quote, MAX_QUOTE), title = clean(citation.title);
    if (!quote || !title || seen.has(quote)) continue;
    seen.add(quote);
    guidance.push({ title, revision: clean(citation.revision, 40) ?? "", page: citation.page_start, quote });
    if (guidance.length === MAX_GUIDANCE) break;
  }
  return guidance;
}

export function buildInvestigationReport(input: {
  machine: string; symptom: string; onset?: string; pattern?: string;
  guidance?: readonly InvestigationGuidance[]; requestWords?: string; observedAt?: number;
}): InvestigationReport | null {
  const machine = clean(input.machine, 200), symptom = clean(input.symptom);
  if (!machine || !symptom) return null;
  const report: InvestigationReport = { schemaVersion: 1, machine, symptom,
    guidance: (input.guidance ?? []).slice(0, MAX_GUIDANCE), observedAt: input.observedAt ?? Date.now() / 1000 };
  const onset = clean(input.onset), pattern = clean(input.pattern), requestWords = clean(input.requestWords);
  if (onset) report.onset = onset;
  if (pattern) report.pattern = pattern;
  if (requestWords && requestWords !== symptom) report.requestWords = requestWords;
  return report;
}

/** Strict reader for stored or submitted reports; anything unexpected is rejected rather than shown. */
export function parseInvestigationReport(value: unknown): InvestigationReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const allowed = ["schemaVersion", "machine", "symptom", "onset", "pattern", "guidance", "requestWords", "observedAt"];
  if (Object.keys(v).some(key => !allowed.includes(key)) || v.schemaVersion !== 1) return null;
  const text = (field: unknown, limit: number, optional = false) => field === undefined && optional
    || typeof field === "string" && !!field.trim() && field.length <= limit && !CONTROL.test(field);
  if (!text(v.machine, 200) || !text(v.symptom, MAX_TEXT) || !text(v.onset, MAX_TEXT, true)
    || !text(v.pattern, MAX_TEXT, true) || !text(v.requestWords, MAX_TEXT, true)
    || typeof v.observedAt !== "number" || !Number.isFinite(v.observedAt) || v.observedAt < 0
    || !Array.isArray(v.guidance) || v.guidance.length > MAX_GUIDANCE) return null;
  for (const item of v.guidance as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const g = item as Record<string, unknown>;
    if (Object.keys(g).some(key => !["title", "revision", "page", "quote"].includes(key))
      || !text(g.title, MAX_TEXT) || typeof g.revision !== "string" || g.revision.length > 40 || CONTROL.test(g.revision)
      || !Number.isSafeInteger(g.page) || (g.page as number) < 0 || !text(g.quote, MAX_QUOTE)) return null;
  }
  return v as unknown as InvestigationReport;
}
