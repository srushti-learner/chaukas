import { Compute } from "google-auth-library";
import { randomUUID } from "node:crypto";
import type { Statement, Storage } from "./storage.js";

const PROJECT = "project-9b338242-e38a-43db-820";
const PROJECT_NUMBER = "453264103690";
const REGION = "us-central1";
const SERVICE = "chaukas-pilot";
const JOB = "chaukas-pilot-admission";
const ACCESSOR = "roles/iap.httpsResourceAccessor";
const METADATA_TOKEN = "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token";

export interface AdmissionOptions {
  projectId: string;
  projectNumber: string;
  region: string;
  service: string;
  jobName?: string;
  signal?: AbortSignal;
  /** Limits may be lowered, never raised beyond the job's fixed bounds. */
  limit?: number;
  deadlineMs?: number;
}
export type AdmissionErrorCode = "admission_configuration" | "invalid_email" | "admission_cancelled"
  | "admission_deadline" | "credentials_unavailable" | "iam_forbidden" | "iam_conflict"
  | "iam_unavailable" | "iam_mutation_unknown" | "invalid_iam_policy" | "job_unavailable" | "storage_unavailable";
export class AdmissionError extends Error {
  constructor(readonly code: AdmissionErrorCode) { super(code); this.name = "AdmissionError"; }
}
export interface AdmissionHttpRequest {
  url: string;
  method: "POST";
  data: unknown;
  signal: AbortSignal;
  timeout: 5000;
  retry: false;
  maxRedirects: 0;
}
export interface AdmissionHttpResponse { status: number; data: unknown }
export type AdmissionHttp = (request: AdmissionHttpRequest) => Promise<AdmissionHttpResponse>;
export interface AdmissionCounts { selected: number; granted: number; removed: number; stale: number; errors: number }

export function validatedEmail(input: unknown): string {
  if (typeof input !== "string" || input.length > 254 || /[^\x21-\x7e]/.test(input)) throw new AdmissionError("invalid_email");
  const email = input.toLowerCase(), [local, domain, extra] = email.split("@");
  if (extra !== undefined || !local || local.length > 64 || !domain || domain.length > 253
    || !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")
    || !domain.includes(".") || !domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new AdmissionError("invalid_email");
  }
  return email;
}

export function admissionOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): AdmissionOptions {
  const options = { projectId: env.GOOGLE_CLOUD_PROJECT ?? "", projectNumber: env.GOOGLE_CLOUD_PROJECT_NUMBER ?? "",
    region: env.IAP_REGION ?? "", service: env.IAP_SERVICE ?? "", jobName: JOB };
  validateOptions(options);
  return options;
}
function validateOptions(options: AdmissionOptions): void {
  if (options.projectId !== PROJECT || options.projectNumber !== PROJECT_NUMBER || options.region !== REGION
    || options.service !== SERVICE || (options.jobName !== undefined && options.jobName !== JOB)
    || (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 200))
    || (options.deadlineMs !== undefined && (!Number.isInteger(options.deadlineMs) || options.deadlineMs < 1 || options.deadlineMs > 120000))) {
    throw new AdmissionError("admission_configuration");
  }
}
function boundedSignal(options: AdmissionOptions, ceiling = 120000): AbortSignal {
  const deadline = AbortSignal.timeout(Math.min(options.deadlineMs ?? ceiling, ceiling));
  return options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
}
function checkSignal(signal: AbortSignal, external?: AbortSignal): void {
  if (signal.aborted) throw new AdmissionError(external?.aborted ? "admission_cancelled" : "admission_deadline");
}
async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new AdmissionError("admission_deadline");
  let listener!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    listener = () => reject(new AdmissionError("admission_deadline"));
    signal.addEventListener("abort", listener, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener("abort", listener); }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AdmissionError("invalid_iam_policy");
  return value as Record<string, unknown>;
}

/** Compute's default metadata refresh has its own retries; bound that leg too.
 * The fixed link-local default identity endpoint ignores all credential/host overrides. */
class BoundedCompute extends Compute {
  constructor(private signal: AbortSignal) {
    super({ scopes: ["https://www.googleapis.com/auth/cloud-platform"], forceRefreshOnFailure: false,
      transporterOptions: { timeout: 5000, retry: false, maxRedirects: 0, signal } });
    this.transporter.interceptors.request.add({ resolved: async request => {
      request.timeout = 5000;
      request.retry = false;
      request.maxRedirects = 0;
      request.signal = AbortSignal.any([signal, AbortSignal.timeout(5000), ...(request.signal ? [request.signal] : [])]);
      return request;
    } });
  }
  protected override async refreshTokenNoCache() {
    try {
      const response = await fetch(METADATA_TOKEN, { headers: { "Metadata-Flavor": "Google" }, redirect: "error",
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(5000)]) });
      if (!response.ok || response.headers.get("metadata-flavor") !== "Google") throw new Error();
      const data = object(await response.json());
      if (typeof data.access_token !== "string" || !data.access_token || data.access_token.length > 16000
        || !Number.isInteger(data.expires_in) || Number(data.expires_in) < 1 || Number(data.expires_in) > 86400
        || data.token_type !== "Bearer") throw new Error();
      return { tokens: { access_token: data.access_token, token_type: "Bearer",
        expiry_date: Date.now() + Number(data.expires_in) * 1000 }, res: null };
    } catch { throw new AdmissionError("credentials_unavailable"); }
  }
}
/** Shared with the job's IAM Cloud SQL connector; no ADC files, impersonation or key inputs. */
export function createAdmissionRuntimeAuth(signal: AbortSignal): Compute {
  return new BoundedCompute(signal);
}
function runtimeHttp(signal: AbortSignal): AdmissionHttp {
  const auth = createAdmissionRuntimeAuth(signal);
  return async request => {
    const response = await auth.request({ ...request, responseType: "json", maxContentLength: 1024 * 1024,
      validateStatus: () => true });
    return { status: response.status, data: response.data };
  };
}
async function post(http: AdmissionHttp, url: string, data: unknown, signal: AbortSignal,
  failure: "iam_unavailable" | "job_unavailable" = "iam_unavailable"): Promise<AdmissionHttpResponse> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  try {
    return await bounded(http({ url, method: "POST", data, signal: requestSignal,
      timeout: 5000, retry: false, maxRedirects: 0 }), requestSignal);
  } catch (error) { throw new AdmissionError(sanitized(error, failure)); }
}
function sanitized(error: unknown, fallback: AdmissionErrorCode): AdmissionErrorCode {
  return error instanceof AdmissionError ? error.code : fallback;
}

export type AdmissionJobResult = { ok: true } | { ok: false; code: AdmissionErrorCode };
/** Launch only the fixed job; no execution overrides or client-supplied resource names. */
export async function triggerAdmissionJob(options: AdmissionOptions, injectableHttp?: AdmissionHttp): Promise<AdmissionJobResult> {
  validateOptions(options);
  const signal = boundedSignal(options, 10000);
  try {
    checkSignal(signal, options.signal);
    const result = await post(injectableHttp ?? runtimeHttp(signal),
      `https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/${JOB}:run`, {}, signal, "job_unavailable");
    if (result.status < 200 || result.status >= 300) return { ok: false, code: "job_unavailable" };
    return { ok: true };
  } catch (error) {
    return { ok: false, code: signal.aborted ? (options.signal?.aborted ? "admission_cancelled" : "admission_deadline")
      : sanitized(error, "job_unavailable") };
  }
}

interface AdmissionRow {
  email: string; desired_version: number; applied_version: number; managed: number; state: string;
  mutation_token: string | null;
}
interface Binding extends Record<string, unknown> { role: string; members?: string[] }
interface Policy extends Record<string, unknown> { etag: string; bindings?: Binding[] }
function parsePolicy(value: unknown): Policy {
  const policy = object(value);
  if (typeof policy.etag !== "string" || !policy.etag || policy.etag.length > 4096
    || (policy.version !== undefined && (typeof policy.version !== "number" || ![0, 1, 3].includes(policy.version)))
    || (policy.bindings !== undefined && !Array.isArray(policy.bindings))) throw new AdmissionError("invalid_iam_policy");
  for (const raw of (policy.bindings ?? []) as unknown[]) {
    const binding = object(raw);
    if (typeof binding.role !== "string" || (binding.members !== undefined
      && (!Array.isArray(binding.members) || !binding.members.every(member => typeof member === "string")))) {
      throw new AdmissionError("invalid_iam_policy");
    }
  }
  return policy as Policy;
}
const sql = (sqlite: string, postgres: string): Statement => ({ sqlite, postgres });

type Outcome = "granted" | "removed" | "stale";
interface Mutation {
  row: AdmissionRow; policy: Policy; desired: boolean; managed: number; token: string;
}
const endpoint = `https://iap.googleapis.com/v1/projects/${PROJECT_NUMBER}/iap_web/cloud_run-${REGION}/services/${SERVICE}`;
function directBindings(policy: Policy): Binding[] {
  return (policy.bindings ?? []).filter(binding => binding.role === ACCESSOR && binding.condition === undefined);
}
function hasDirectGrant(policy: Policy, email: string): boolean {
  return directBindings(policy).some(binding => binding.members?.includes(`user:${email}`));
}
async function applyAdmission(db: Storage, row: AdmissionRow, desired: boolean, managed: number,
  token: string | null, signal: AbortSignal): Promise<Outcome> {
  checkSignal(signal);
  const state = desired ? "granted" : "removed";
  const updated = await bounded(db.run(sql(
    "UPDATE plant_admissions SET applied_version=?,state=?,error=NULL,managed=?,mutation_token=NULL,updated_at=? WHERE email=? AND desired_version=? AND mutation_token IS ?",
    "UPDATE plant_admissions SET applied_version=$1,state=$2,error=NULL,managed=$3,mutation_token=NULL,updated_at=$4 WHERE email=$5 AND desired_version=$6 AND mutation_token IS NOT DISTINCT FROM $7"),
  [row.desired_version, state, managed, Date.now() / 1000, row.email, row.desired_version, token]), signal);
  return updated.changes ? state : "stale";
}
async function prepareMutation(db: Storage, email: string, http: AdmissionHttp, signal: AbortSignal,
  expected: (version: number) => void): Promise<Mutation | Outcome> {
  return bounded(db.transaction(async tx => {
    checkSignal(signal);
    const row = await bounded(tx.get<AdmissionRow>(sql(
      "SELECT email,desired_version,applied_version,managed,state,mutation_token FROM plant_admissions WHERE email=?",
      "SELECT email,desired_version,applied_version,managed,state,mutation_token FROM plant_admissions WHERE email=$1 FOR UPDATE"), [email]), signal);
    if (!row) return "stale";
    expected(row.desired_version);
    // A previous process may have changed IAM even when it never received a response.
    // No read of the current policy can prove who owns that direct grant.
    if (row.mutation_token !== null) throw new AdmissionError("iam_mutation_unknown");
    if (row.desired_version === row.applied_version && row.state !== "error") return "stale";
    if (validatedEmail(row.email) !== row.email || !Number.isSafeInteger(row.desired_version)
      || row.desired_version < 1 || ![0, 1].includes(row.managed)) throw new AdmissionError("invalid_email");
    const desired = !!await bounded(tx.get(sql(
      "SELECT 1 AS active FROM plant_members WHERE email=? AND enabled=1 LIMIT 1",
      "SELECT 1 AS active FROM plant_members WHERE email=$1 AND enabled=1 LIMIT 1"), [email]), signal);
    const read = await post(http, `${endpoint}:getIamPolicy`, { options: { requestedPolicyVersion: 3 } }, signal);
    if (read.status !== 200) throw new AdmissionError(read.status === 403 ? "iam_forbidden" : "iam_unavailable");
    const policy = structuredClone(parsePolicy(read.data)), bindings = policy.bindings ?? [], direct = directBindings(policy);
    const present = hasDirectGrant(policy, email), member = `user:${email}`;
    const add = desired && !present, remove = !desired && row.managed === 1 && present;
    if (!add && !remove) return applyAdmission(tx, row, desired, desired ? row.managed : 0, null, signal);
    // Unknown fields, conditions, unrelated roles/members and etag/version stay intact.
    if (add) {
      const binding = direct[0];
      if (binding) binding.members = [...(binding.members ?? []), member];
      else bindings.push({ role: ACCESSOR, members: [member] });
      policy.bindings = bindings;
    } else {
      const emptied = new Set<Binding>();
      for (const binding of direct) {
        if (!binding.members?.includes(member)) continue;
        binding.members = binding.members.filter(entry => entry !== member);
        if (!binding.members.length) emptied.add(binding);
      }
      policy.bindings = bindings.filter(binding => !emptied.has(binding));
    }
    const token = randomUUID();
    const claimed = await bounded(tx.run(sql(
      "UPDATE plant_admissions SET mutation_token=?,state='error',error='iam_mutation_unknown',updated_at=? WHERE email=? AND desired_version=? AND mutation_token IS NULL",
      "UPDATE plant_admissions SET mutation_token=$1,state='error',error='iam_mutation_unknown',updated_at=$2 WHERE email=$3 AND desired_version=$4 AND mutation_token IS NULL"),
    [token, Date.now() / 1000, email, row.desired_version]), signal);
    if (!claimed.changes) return "stale";
    return { row, policy, desired, managed: add ? 1 : 0, token };
  }), signal);
}
async function clearDefinitiveRejection(db: Storage, mutation: Mutation, code: "iam_conflict" | "iam_forbidden",
  signal: AbortSignal): Promise<void> {
  const cleared = await bounded(db.run(sql(
    "UPDATE plant_admissions SET mutation_token=NULL,error=?,updated_at=? WHERE email=? AND mutation_token=?",
    "UPDATE plant_admissions SET mutation_token=NULL,error=$1,updated_at=$2 WHERE email=$3 AND mutation_token=$4"),
  [code, Date.now() / 1000, mutation.row.email, mutation.token]), signal);
  if (!cleared.changes) throw new AdmissionError("iam_mutation_unknown");
}
async function reconcileEmail(db: Storage, email: string, http: AdmissionHttp, signal: AbortSignal,
  expected: (version: number) => void): Promise<Outcome> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const mutation = await prepareMutation(db, email, http, signal, expected);
    if (typeof mutation === "string") return mutation;
    // prepareMutation has COMMITTED the token before any SET can leave this process.
    checkSignal(signal);
    const write = await post(http, `${endpoint}:setIamPolicy`, { policy: mutation.policy }, signal);
    if (write.status === 409 || write.status === 412) {
      await clearDefinitiveRejection(db, mutation, "iam_conflict", signal);
      if (attempt === 2) throw new AdmissionError("iam_conflict");
      continue;
    }
    if (write.status === 403) {
      await clearDefinitiveRejection(db, mutation, "iam_forbidden", signal);
      throw new AdmissionError("iam_forbidden");
    }
    if (write.status !== 200) throw new AdmissionError("iam_mutation_unknown");
    const returned = parsePolicy(write.data);
    if (returned.etag === mutation.policy.etag || hasDirectGrant(returned, email) !== mutation.desired) {
      throw new AdmissionError("iam_mutation_unknown");
    }
    return applyAdmission(db, mutation.row, mutation.desired, mutation.managed, mutation.token, signal);
  }
  throw new AdmissionError("iam_conflict");
}

/** Reconcile persisted admin intent, never a request-supplied user/resource/role.
 * A committed pre-dispatch token prevents retries from adopting ambiguous IAM
 * writes as pre-existing grants; only a verified response can apply authority. */
export async function reconcilePlantAdmissions(db: Storage, options: AdmissionOptions,
  injectableHttp?: AdmissionHttp): Promise<AdmissionCounts> {
  validateOptions(options);
  const signal = boundedSignal(options), http = injectableHttp ?? runtimeHttp(signal);
  const counts: AdmissionCounts = { selected: 0, granted: 0, removed: 0, stale: 0, errors: 0 };
  checkSignal(signal, options.signal);
  let rows: AdmissionRow[];
  try {
    rows = await bounded(db.all<AdmissionRow>(sql(
      "SELECT email,desired_version,applied_version,managed,state,mutation_token FROM plant_admissions WHERE desired_version<>applied_version OR state='error' OR mutation_token IS NOT NULL ORDER BY updated_at,email LIMIT ?",
      "SELECT email,desired_version,applied_version,managed,state,mutation_token FROM plant_admissions WHERE desired_version<>applied_version OR state='error' OR mutation_token IS NOT NULL ORDER BY updated_at,email LIMIT $1"),
    [options.limit ?? 200]), signal);
  } catch (error) { throw new AdmissionError(sanitized(error, "storage_unavailable")); }
  counts.selected = rows.length;
  for (const candidate of rows) {
    checkSignal(signal, options.signal);
    let expected = candidate.desired_version;
    try {
      const outcome = await reconcileEmail(db, candidate.email, http, signal, version => { expected = version; });
      counts[outcome]++;
    } catch (error) {
      checkSignal(signal, options.signal);
      const code = sanitized(error, "storage_unavailable");
      try {
        await bounded(db.run(sql(
          "UPDATE plant_admissions SET state='error',error=CASE WHEN mutation_token IS NOT NULL THEN 'iam_mutation_unknown' ELSE ? END,updated_at=? WHERE email=? AND desired_version=?",
          "UPDATE plant_admissions SET state='error',error=CASE WHEN mutation_token IS NOT NULL THEN 'iam_mutation_unknown' ELSE $1 END,updated_at=$2 WHERE email=$3 AND desired_version=$4"),
        [code, Date.now() / 1000, candidate.email, expected]), signal);
      } catch (storageError) { throw new AdmissionError(sanitized(storageError, "storage_unavailable")); }
      counts.errors++;
    }
  }
  return counts;
}
