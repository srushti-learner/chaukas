import { createHash } from "node:crypto";
import { createAdmissionRuntimeAuth } from "./plantAdmission.js";
import { KnowledgeError } from "./knowledge.js";

export const REVIEW_ENGINE = "projects/453264103690/locations/global/collections/default_collection/engines/chaukas-maintenance-review_1796225317258";
export const REVIEW_ASSISTANT = `${REVIEW_ENGINE}/assistants/default_assistant`;
const API = "https://discoveryengine.googleapis.com/v1/";
export const reviewHash = (text: string): string => createHash("sha256").update(text).digest("hex");
const failure = (code = "enterprise_invalid_response", status = 503) =>
  new KnowledgeError(code, "Gemini Enterprise review is unavailable. No draft or maintenance action was published.", status);
export function reviewObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure();
  return value as Record<string, unknown>;
}
function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) throw failure();
}
function emptyMap(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === 0;
}
function contextOnlyFrame(value: Record<string, unknown>): void {
  for (const field of ["connectorAuthErrors", "invocationTools", "invokedSkills"]) {
    const activity = value[field];
    if (!emptyMap(activity) && !(Array.isArray(activity) && activity.length === 0)) throw failure("enterprise_unexpected_tool_activity");
  }
}
function text(value: unknown, limit = 2000): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw failure();
  return value;
}
function texts(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 20) throw failure();
  return value.map(item => text(item));
}
export interface ReviewEvidence {
  id: string;
  kind: "approved_document";
  documentId: string;
  revision: string;
  sha256: string;
  chunkId: string;
  page: number;
  model: string;
  quote: string;
}
export interface ReviewContext {
  schemaVersion: 1;
  language: "en";
  question: string;
  plant: string;
  equipment: { id: string; model: string };
  request: { id: number; kind: string; reportedIssue: string; parts: [string, number][] };
  evidence: ReviewEvidence[];
}
export interface ReviewDraft {
  status: "grounded" | "no_evidence" | "conflict";
  summary: string;
  reportedFacts: string[];
  supportedFacts: { text: string; evidenceIds: string[] }[];
  missingEvidence: string[];
  conflicts: string[];
  cautions: string[];
}
export interface ReviewQualification {
  version: 1 | 2;
  syntheticOnly: boolean;
  assistant?: string;
  transferApproved?: true;
  tenant: string;
  site: string;
  rootPolicySha256: string;
  plantVersion: number;
  runtimeServiceAccount: string;
  instructionSha256: string;
  requests: { id: number; payloadSha256: string }[];
  documents: { id: string; documentId: string; revision: string; sha256: string }[];
}
export function parseReviewQualification(raw: string): ReviewQualification {
  try {
    if (Buffer.byteLength(raw) > 16000) throw failure();
    const value = reviewObject(JSON.parse(raw));
    exact(value, ["version", "syntheticOnly", "tenant", "site", "rootPolicySha256", "plantVersion",
      "runtimeServiceAccount", "instructionSha256", "requests", "documents",
      ...(value.version === 2 ? ["assistant", "transferApproved"] : [])]);
    const digest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
    if (!(value.version === 1 && value.syntheticOnly === true || value.version === 2 && value.syntheticOnly === false
      && value.transferApproved === true && typeof value.assistant === "string"
      && /^projects\/[a-z0-9-]+\/locations\/global\/collections\/default_collection\/engines\/[a-zA-Z0-9_-]+\/assistants\/default_assistant$/.test(value.assistant))
      || !digest(value.rootPolicySha256) || !digest(value.instructionSha256)
      || !Number.isSafeInteger(value.plantVersion) || Number(value.plantVersion) < 1
      || !Array.isArray(value.requests) || !value.requests.length || value.requests.length > 20
      || !Array.isArray(value.documents) || !value.documents.length || value.documents.length > 3
      || (value.version === 1
        ? value.runtimeServiceAccount !== "chaukas-pilot-runtime@project-9b338242-e38a-43db-820.iam.gserviceaccount.com"
        : typeof value.runtimeServiceAccount !== "string"
          || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(value.runtimeServiceAccount))) throw failure();
    text(value.tenant, 100); text(value.site, 100);
    const requests = value.requests.map(request => {
      const pin = reviewObject(request); exact(pin, ["id", "payloadSha256"]);
      if (!Number.isSafeInteger(pin.id) || Number(pin.id) < 1 || !digest(pin.payloadSha256)) throw failure();
      return { id: Number(pin.id), payloadSha256: text(pin.payloadSha256, 64) };
    });
    const documents = value.documents.map(document => {
      const pin = reviewObject(document); exact(pin, ["id", "documentId", "revision", "sha256"]);
      if (!digest(pin.sha256)) throw failure();
      return { id: text(pin.id, 100), documentId: text(pin.documentId, 500), revision: text(pin.revision, 500), sha256: text(pin.sha256, 64) };
    });
    if (new Set(requests.map(pin => pin.id)).size !== requests.length || new Set(documents.map(pin => pin.id)).size !== documents.length) throw failure();
    return { version: value.version as 1 | 2, syntheticOnly: value.syntheticOnly as boolean,
      ...(value.version === 2 ? { assistant: text(value.assistant, 500), transferApproved: true as const } : {}),
      tenant: text(value.tenant, 100), site: text(value.site, 100),
      rootPolicySha256: text(value.rootPolicySha256, 64), instructionSha256: text(value.instructionSha256, 64),
      plantVersion: Number(value.plantVersion), runtimeServiceAccount: text(value.runtimeServiceAccount, 254), requests, documents };
  } catch {
    throw new KnowledgeError("enterprise_configuration", "Supply server-owned transfer pins: version 1 synthetic-only, or version 2 with explicit transfer approval and assistant.", 503);
  }
}
type ReviewRejectionReason = "frames" | "frame_structure" | "activity" | "after_terminal" | "answer_structure"
  | "answer_state" | "replies" | "reply_structure" | "grounded_content" | "content_structure" | "thought_flag"
  | "text_fragment" | "output_limit" | "terminal_required" | "json_parse" | "draft_structure" | "draft_fields"
  | "draft_status" | "supported_facts" | "supported_fact_fields" | "citation" | "supported_fact_text"
  | "missing_evidence" | "conflicts" | "draft_consistency" | "summary" | "reported_facts" | "cautions";
export function parseReviewFrames(value: unknown, evidenceIds: Set<string>): ReviewDraft {
  let reason: ReviewRejectionReason = "frames";
  let format: "empty" | "json_like" | "markdown_fenced" | "other" | undefined;
  try {
    if (!Array.isArray(value) || !value.length || value.length > 256) throw failure();
    let output = "", finished = false;
    for (const frame of value) {
      reason = "frame_structure";
      const envelope = reviewObject(frame);
      reason = "activity";
      contextOnlyFrame(envelope);
      reason = "after_terminal";
      if (finished) throw failure("enterprise_terminal_failure");
      if (!Object.hasOwn(envelope, "answer")) continue;
      reason = "answer_structure";
      const answer = reviewObject(envelope.answer);
      reason = "activity";
      contextOnlyFrame(answer);
      reason = "answer_state";
      if (!["IN_PROGRESS", "SUCCEEDED"].includes(String(answer.state))) throw failure("enterprise_terminal_failure");
      finished = answer.state === "SUCCEEDED";
      if (answer.replies === undefined) continue;
      reason = "replies";
      if (!Array.isArray(answer.replies) || answer.replies.length > 20) throw failure();
      for (const reply of answer.replies) {
        reason = "reply_structure";
        const current = reviewObject(reply);
        reason = "activity";
        contextOnlyFrame(current);
        const grounded = current.groundedContent;
        if (grounded === undefined) continue;
        reason = "grounded_content";
        const content = reviewObject(grounded).content;
        if (content === undefined) continue;
        reason = "content_structure";
        const part = reviewObject(content);
        if (part.thought === true) continue;
        reason = "thought_flag";
        if (part.thought !== undefined && part.thought !== false) throw failure();
        reason = "text_fragment";
        if (part.text !== undefined) {
          if (typeof part.text !== "string" || part.text.length > 64000) throw failure();
          output += part.text;
        }
        reason = "output_limit";
        if (output.length > 64000) throw failure();
      }
    }
    reason = "terminal_required";
    if (!finished) throw failure("enterprise_incomplete");
    let parsed: unknown;
    reason = "json_parse";
    try { parsed = JSON.parse(output); } catch {
      const trimmed = output.trim();
      format = !trimmed ? "empty" : trimmed.startsWith("```") ? "markdown_fenced"
        : trimmed.startsWith("{") || trimmed.startsWith("[") ? "json_like" : "other";
      throw failure();
    }
    reason = "draft_structure";
    const draft = reviewObject(parsed);
    reason = "draft_fields";
    exact(draft, ["status", "summary", "reportedFacts", "supportedFacts", "missingEvidence", "conflicts", "cautions"]);
    reason = "draft_status";
    if (!["grounded", "no_evidence", "conflict"].includes(String(draft.status))) throw failure();
    reason = "supported_facts";
    if (!Array.isArray(draft.supportedFacts) || draft.supportedFacts.length > 20) throw failure();
    const supportedFacts = draft.supportedFacts.map(value => {
      reason = "supported_fact_fields";
      const fact = reviewObject(value);
      exact(fact, ["text", "evidenceIds"]);
      reason = "citation";
      const ids = texts(fact.evidenceIds);
      if (!ids.length || ids.some(id => !evidenceIds.has(id)) || new Set(ids).size !== ids.length) throw failure("enterprise_invalid_citation");
      reason = "supported_fact_text";
      return { text: text(fact.text), evidenceIds: ids };
    });
    reason = "missing_evidence";
    const missingEvidence = texts(draft.missingEvidence);
    reason = "conflicts";
    const conflicts = texts(draft.conflicts);
    reason = "draft_consistency";
    if (draft.status === "grounded" && (!supportedFacts.length || conflicts.length)
      || draft.status === "no_evidence" && !missingEvidence.length
      || draft.status === "conflict" && !conflicts.length) throw failure();
    reason = "summary";
    const summary = text(draft.summary, 4000);
    reason = "reported_facts";
    const reportedFacts = texts(draft.reportedFacts);
    reason = "cautions";
    const cautions = texts(draft.cautions);
    return { status: draft.status as ReviewDraft["status"], summary, reportedFacts, supportedFacts, missingEvidence, conflicts, cautions };
  } catch (error) {
    if (error instanceof KnowledgeError) console.error("[chaukas] enterprise response rejected:",
      { stage: "response_frames", code: error.code, reason, ...(format === undefined ? {} : { format }) });
    throw error;
  }
}
export interface ReviewHttpRequest { url: string; method: "GET" | "POST"; data?: unknown; signal: AbortSignal }
export interface ReviewHttpResponse { status: number; data: unknown }
export type ReviewHttp = (request: ReviewHttpRequest) => Promise<ReviewHttpResponse>;
export interface EnterpriseReviewer {
  review(context: ReviewContext, signal: AbortSignal, beforeSubmit: () => Promise<void>): Promise<ReviewDraft>;
}
async function responseJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw failure();
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) throw failure("enterprise_response_too_large");
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally { await reader.cancel(); reader.releaseLock(); }
}
function runtimeHttp(qualification: ReviewQualification): ReviewHttp {
  return async request => {
    // Reuse the fixed, bounded attached-identity ADC token leg; never load local ADC/key files.
    const auth = createAdmissionRuntimeAuth(request.signal);
    const identity = await fetch("http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/email",
      { headers: { "Metadata-Flavor": "Google" }, redirect: "error", signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]) });
    if (!identity.ok || identity.headers.get("metadata-flavor") !== "Google"
      || await identity.text() !== qualification.runtimeServiceAccount) throw failure("enterprise_runtime_identity");
    const token = await auth.getAccessToken();
    request.signal.throwIfAborted();
    if (!token.token) throw failure("enterprise_credentials");
    const response = await fetch(request.url, { method: request.method, redirect: "error", signal: request.signal,
      headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
      ...(request.data === undefined ? {} : { body: JSON.stringify(request.data) }) });
    if (!response.ok) { await response.body?.cancel(); return { status: response.status, data: null }; }
    return { status: response.status, data: await responseJson(response, 1024 * 1024) };
  };
}
export async function withReviewDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(failure("enterprise_timeout"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([work, stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}
export class GoogleEnterpriseReviewer implements EnterpriseReviewer {
  private http: ReviewHttp;
  private assistant: string;
  private engine: string;
  constructor(private qualification: ReviewQualification, http?: ReviewHttp) {
    this.http = http ?? runtimeHttp(qualification);
    this.assistant = qualification.assistant ?? REVIEW_ASSISTANT;
    this.engine = this.assistant.slice(0, this.assistant.lastIndexOf("/assistants/"));
  }
  async review(context: ReviewContext, signal: AbortSignal, beforeSubmit: () => Promise<void>): Promise<ReviewDraft> {
    const call = async (resource: string, method: "GET" | "POST", data?: unknown) => {
      signal.throwIfAborted();
      const response = await withReviewDeadline(this.http({ url: `${API}${resource}`, method, data, signal }), signal);
      if (response.status !== 200) throw failure(response.status === 403 ? "enterprise_permission_denied" : "enterprise_provider_failed");
      return response.data;
    };
    try {
      const engine = reviewObject(await call(this.engine, "GET"));
      if (engine.name !== this.engine || engine.appType !== "APP_TYPE_INTRANET"
        || engine.dataStoreIds !== undefined && (!Array.isArray(engine.dataStoreIds) || engine.dataStoreIds.length)) throw failure("enterprise_policy_changed");
      const assistant = reviewObject(await call(this.assistant, "GET"));
      const instruction = reviewObject(reviewObject(assistant.generationConfig).systemInstruction).additionalSystemInstruction;
      if (assistant.name !== this.assistant || assistant.webGroundingType !== "WEB_GROUNDING_TYPE_DISABLED"
        || typeof instruction !== "string" || reviewHash(instruction) !== this.qualification.instructionSha256
        || !emptyMap(assistant.enabledActions) || !emptyMap(assistant.enabledTools)) {
        throw failure("enterprise_policy_changed");
      }
      await withReviewDeadline(beforeSubmit(), signal);
      const response = await call(`${this.assistant}:streamAssist`, "POST", {
        query: { text: JSON.stringify(context) }, userMetadata: { timeZone: "Asia/Kolkata", preferredLanguageCode: "en" },
      });
      return parseReviewFrames(response, new Set(context.evidence.map(item => item.id)));
    } catch (error) {
      if (signal.aborted) throw failure("enterprise_timeout");
      if (error instanceof KnowledgeError) throw error;
      throw failure("enterprise_provider_failed");
    }
  }
}
