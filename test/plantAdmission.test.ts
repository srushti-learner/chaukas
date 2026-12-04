import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { asStorage, type Storage } from "../src/storage.js";
import { admissionOptionsFromEnv, AdmissionError, createAdmissionRuntimeAuth, reconcilePlantAdmissions, triggerAdmissionJob, validatedEmail,
  type AdmissionHttp, type AdmissionHttpRequest, type AdmissionOptions } from "../src/plantAdmission.js";

const options: AdmissionOptions = { projectId: "project-9b338242-e38a-43db-820", projectNumber: "453264103690",
  region: "us-central1", service: "chaukas-pilot" };
const role = "roles/iap.httpsResourceAccessor", email = "operator@example.com", member = `user:${email}`;
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
});
function fixture(enabled = true, managed = 0) {
  const raw = new DatabaseSync(":memory:"); databases.push(raw);
  raw.exec(`CREATE TABLE plant_members (id TEXT PRIMARY KEY,tenant TEXT,site TEXT,email TEXT,enabled INTEGER);
    CREATE TABLE plant_admissions (email TEXT PRIMARY KEY,desired_version INTEGER,applied_version INTEGER,
      state TEXT,error TEXT,managed INTEGER,updated_at DOUBLE PRECISION,mutation_token TEXT);`);
  raw.prepare("INSERT INTO plant_members VALUES('one','tenant','site',?,?)").run(email, Number(enabled));
  raw.prepare("INSERT INTO plant_admissions VALUES(?,1,0,'pending',NULL,?,1,NULL)").run(email, managed);
  return { raw, db: asStorage(raw), state: () => raw.prepare("SELECT * FROM plant_admissions").get() };
}
function transport(policy: Record<string, unknown>, writes: number[] = [200]) {
  const requests: AdmissionHttpRequest[] = [];
  const http: AdmissionHttp = async request => {
    requests.push({ ...request, data: structuredClone(request.data) });
    expect(request.timeout).toBe(5000); expect(request.retry).toBe(false); expect(request.maxRedirects).toBe(0);
    expect(request.method).toBe("POST");
    expect(request.url).toMatch(/^https:\/\/iap.googleapis.com\/v1\/projects\/453264103690\/iap_web\/cloud_run-us-central1\/services\/chaukas-pilot:(get|set)IamPolicy$/);
    if (request.url.endsWith(":getIamPolicy")) {
      expect(request.data).toEqual({ options: { requestedPolicyVersion: 3 } });
      return { status: 200, data: structuredClone(policy) };
    }
    const writtenPolicy = structuredClone((request.data as { policy: Record<string, unknown> }).policy);
    return { status: writes.shift() ?? 200, data: { ...writtenPolicy, etag: `${writtenPolicy.etag}-applied` } };
  };
  return { http, requests };
}
function writes(requests: AdmissionHttpRequest[]) { return requests.filter(request => request.url.endsWith(":setIamPolicy")); }

test("adds only a validated direct user, re-reads etag after conflict, and preserves unrelated policy", async () => {
  const { db, state } = fixture();
  const policy = { version: 3, etag: "first", auditConfigs: [{ service: "allServices" }],
    bindings: [{ role: "roles/viewer", members: ["group:auditors@example.com"] },
      { role, members: ["user:preexisting@example.com"] },
      { role, members: ["user:conditional@example.com"], condition: { title: "existing", expression: "true" } }] };
  const { http, requests } = transport(policy, [409, 200]);
  const conflictHttp: AdmissionHttp = async request => {
    const response = await http(request);
    if (response.status === 409) policy.etag = "second";
    return response;
  };
  expect(await reconcilePlantAdmissions(db, options, conflictHttp)).toEqual({ selected: 1, granted: 1, removed: 0, stale: 0, errors: 0 });
  const updates = writes(requests);
  expect(updates).toHaveLength(2);
  expect(updates[0].data).toEqual({ policy: { ...policy, etag: "first", bindings: [
    policy.bindings[0], { role, members: ["user:preexisting@example.com", member] }, policy.bindings[2],
  ] } });
  expect(updates[1].data).toEqual({ policy: { ...policy, bindings: [
    policy.bindings[0], { role, members: ["user:preexisting@example.com", member] }, policy.bindings[2],
  ] } });
  expect(JSON.stringify(updates)).not.toContain("allUsers");
  expect(JSON.stringify(updates)).not.toContain("allAuthenticatedUsers");
  expect(state()).toMatchObject({ applied_version: 1, state: "granted", managed: 1, error: null });
});

test("preexisting direct grants are not owned and are preserved on suspension", async () => {
  const { db, raw, state } = fixture();
  const { http, requests } = transport({ etag: "existing", bindings: [{ role, members: [member] }] });
  await reconcilePlantAdmissions(db, options, http);
  expect(state()).toMatchObject({ state: "granted", managed: 0 });
  raw.exec("UPDATE plant_members SET enabled=0; UPDATE plant_admissions SET desired_version=2");
  await reconcilePlantAdmissions(db, options, http);
  expect(writes(requests)).toHaveLength(0);
  expect(state()).toMatchObject({ applied_version: 2, state: "removed", managed: 0 });
});

test("revocation removes only managed unconditional membership and preserves conditional and group access", async () => {
  const { db, state } = fixture(false, 1);
  const unrelated = { role, members: [member, "group:plant@example.com"], condition: { expression: "true" } };
  const { http, requests } = transport({ version: 3, etag: "etag", bindings: [
    { role, members: [member, "user:owner@example.com"] }, unrelated,
    { role: "roles/viewer", members: [member] },
  ] });
  await reconcilePlantAdmissions(db, options, http);
  expect(writes(requests)[0].data).toEqual({ policy: { version: 3, etag: "etag", bindings: [
    { role, members: ["user:owner@example.com"] }, unrelated, { role: "roles/viewer", members: [member] },
  ] } });
  expect(state()).toMatchObject({ state: "removed", managed: 0, applied_version: 1 });
});

test("another enabled plant membership retains shared service admission", async () => {
  const { db, raw, state } = fixture(false, 1);
  raw.prepare("INSERT INTO plant_members VALUES('two','tenant','other-site',?,1)").run(email);
  const { http, requests } = transport({ etag: "shared", bindings: [{ role, members: [member] }] });
  await reconcilePlantAdmissions(db, options, http);
  expect(writes(requests)).toHaveLength(0);
  expect(state()).toMatchObject({ state: "granted", managed: 1 });
});

test("bounded conflicts persist sanitized errors without advancing authority and retry can recover", async () => {
  const { db, state } = fixture();
  const { http, requests } = transport({ etag: "conflict", bindings: [] }, [409, 412, 409]);
  expect(await reconcilePlantAdmissions(db, options, http)).toMatchObject({ errors: 1, granted: 0 });
  expect(requests).toHaveLength(6);
  expect(state()).toMatchObject({ applied_version: 0, state: "error", error: "iam_conflict", managed: 0 });
  const retry = transport({ etag: "new", bindings: [] });
  expect(await reconcilePlantAdmissions(db, options, retry.http)).toMatchObject({ errors: 0, granted: 1 });
  expect(state()).toMatchObject({ applied_version: 1, state: "granted", error: null, managed: 1 });
});

test("failed revocation stays unapplied and retains ownership for retry", async () => {
  const { db, state } = fixture(false, 1);
  const { http } = transport({ etag: "revocation", bindings: [{ role, members: [member] }] }, [403]);
  await reconcilePlantAdmissions(db, options, http);
  expect(state()).toMatchObject({ applied_version: 0, state: "error", error: "iam_forbidden", managed: 1 });
});

test("a stale success cannot advance applied_version or replace latest pending state", async () => {
  const { db, raw, state } = fixture();
  const { http } = transport({ etag: "preexisting", bindings: [{ role, members: [member] }] });
  const concurrentHttp: AdmissionHttp = async request => {
    // Simulates a version change despite the real provisioner's per-row lock.
    raw.exec("UPDATE plant_admissions SET desired_version=2");
    return http(request);
  };
  expect(await reconcilePlantAdmissions(db, options, concurrentHttp)).toMatchObject({ stale: 1, granted: 0 });
  expect(state()).toMatchObject({ desired_version: 2, applied_version: 0, state: "pending" });
});

test("a stale failure cannot overwrite the latest intent's state or leak provider detail", async () => {
  const { db, raw, state } = fixture();
  const concurrentDb = Object.create(db) as Storage;
  concurrentDb.transaction = async work => {
    try { return await db.transaction(work); }
    catch (error) {
      // Another transaction advances intent after the failed job releases its lock.
      raw.exec("UPDATE plant_admissions SET desired_version=2");
      throw error;
    }
  };
  const http: AdmissionHttp = async () => { throw new Error("sensitive provider payload and credentials"); };
  await reconcilePlantAdmissions(concurrentDb, options, http);
  expect(state()).toMatchObject({ desired_version: 2, applied_version: 0, state: "pending", error: null });
});

test("missing attached credentials fails closed without consulting credential overrides or IAM", async () => {
  const { db, state } = fixture();
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/not-allowed.json");
  vi.stubEnv("GCE_METADATA_HOST", "untrusted.invalid");
  const fetcher = vi.fn<typeof fetch>(async () => new Response("no attached identity", { status: 404 }));
  vi.stubGlobal("fetch", fetcher);
  expect(await reconcilePlantAdmissions(db, options)).toMatchObject({ errors: 1, granted: 0 });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toBe("http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token");
  expect(state()).toMatchObject({ applied_version: 0, state: "error", error: "credentials_unavailable" });
});

test("trigger uses exact job, empty body, no overrides, bounded one-shot transport", async () => {
  const http = vi.fn<AdmissionHttp>(async request => {
    expect(request.url).toBe("https://run.googleapis.com/v2/projects/project-9b338242-e38a-43db-820/locations/us-central1/jobs/chaukas-pilot-admission:run");
    expect(request.data).toEqual({});
    expect(request).toMatchObject({ method: "POST", timeout: 5000, retry: false, maxRedirects: 0 });
    expect(request.signal).toBeInstanceOf(AbortSignal);
    return { status: 200, data: { name: "ignored" } };
  });
  expect(await triggerAdmissionJob(options, http)).toEqual({ ok: true });
  expect(http).toHaveBeenCalledTimes(1);
  expect(await triggerAdmissionJob(options, async () => { throw new Error("sensitive"); })).toEqual({ ok: false, code: "job_unavailable" });
});

test("configuration and email fail closed before any HTTP call", async () => {
  const http = vi.fn<AdmissionHttp>();
  for (const changes of [{ projectId: "another" }, { projectNumber: "123" }, { region: "us-east1" },
    { service: "https://evil.invalid" }, { jobName: "another-job" }, { limit: 201 }, { deadlineMs: 120001 }]) {
    await expect(triggerAdmissionJob({ ...options, ...changes }, http)).rejects.toMatchObject({ code: "admission_configuration" });
  }
  for (const input of ["allUsers", "allAuthenticatedUsers", "group:admins@example.com", "x@example.com\n",
    "K@example.com", "a..b@example.com", ".x@example.com", "x@-bad.example", "x@localhost"]) {
    expect(() => validatedEmail(input)).toThrow(AdmissionError);
  }
  expect(validatedEmail("Operator+Plant@Example.COM")).toBe("operator+plant@example.com");
  expect(() => admissionOptionsFromEnv({})).toThrow(AdmissionError);
  expect(http).not.toHaveBeenCalled();
});

test("explicit cancellation and hard deadline bound execution even if an injected transport hangs", async () => {
  const controller = new AbortController();
  controller.abort();
  const http = vi.fn<AdmissionHttp>(async () => new Promise(() => {}));
  expect(await triggerAdmissionJob({ ...options, signal: controller.signal }, http)).toEqual({ ok: false, code: "admission_cancelled" });
  expect(http).not.toHaveBeenCalled();
  expect(await triggerAdmissionJob({ ...options, deadlineMs: 5 }, http)).toEqual({ ok: false, code: "admission_deadline" });
});

test("malformed policy fails closed and never sends an IAM update", async () => {
  const { db, state } = fixture();
  const http = vi.fn<AdmissionHttp>(async () => ({ status: 200, data: { bindings: [{ role, members: [] }] } }));
  await reconcilePlantAdmissions(db, options, http);
  expect(http).toHaveBeenCalledTimes(1);
  expect(state()).toMatchObject({ applied_version: 0, state: "error", error: "invalid_iam_policy" });
});

test("batch limit can only be lowered and leaves remaining persisted changes pending", async () => {
  const { db, raw } = fixture();
  raw.exec("INSERT INTO plant_admissions VALUES('other@example.com',1,0,'pending',NULL,0,2,NULL)");
  const { http } = transport({ etag: "empty", bindings: [] });
  expect(await reconcilePlantAdmissions(db, { ...options, limit: 1 }, http)).toMatchObject({ selected: 1, granted: 1 });
  expect(raw.prepare("SELECT applied_version,state FROM plant_admissions WHERE email='other@example.com'").get())
    .toMatchObject({ applied_version: 0, state: "pending" });
});

test("attached token acquisition uses only bounded fixed metadata and ignores local ADC overrides", async () => {
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/not-allowed.json");
  vi.stubEnv("GCE_METADATA_HOST", "untrusted.invalid");
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    expect(new Headers(init?.headers).get("metadata-flavor")).toBe("Google");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return new Response(JSON.stringify({ access_token: "offline-synthetic-token", expires_in: 3600, token_type: "Bearer" }),
      { headers: { "Metadata-Flavor": "Google" } });
  });
  vi.stubGlobal("fetch", fetcher);
  const auth = createAdmissionRuntimeAuth(AbortSignal.timeout(1000));
  expect(await auth.getAccessToken()).toMatchObject({ token: "offline-synthetic-token" });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toBe("http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token");
  expect(auth.serviceAccountEmail).toBe("default");
});

test("IAM grant followed by SQL failure retains a durable unknown marker across retry and suspension", async () => {
  const { db, raw, state } = fixture();
  const failingDb = Object.create(db) as Storage;
  failingDb.run = async (statement, params) => {
    if (statement.sqlite.includes("SET applied_version=")) throw new Error("post-IAM SQL connection lost");
    return db.run(statement, params);
  };
  let cloudPolicy = { etag: "before", bindings: [] as { role: string; members: string[] }[] };
  const http = vi.fn<AdmissionHttp>(async request => {
    if (request.url.endsWith(":getIamPolicy")) return { status: 200, data: structuredClone(cloudPolicy) };
    expect(state()).toMatchObject({ state: "error", error: "iam_mutation_unknown", applied_version: 0 });
    expect(state()?.mutation_token).toEqual(expect.any(String));
    cloudPolicy = { ...structuredClone((request.data as { policy: typeof cloudPolicy }).policy), etag: "after" };
    return { status: 200, data: structuredClone(cloudPolicy) };
  });
  expect(await reconcilePlantAdmissions(failingDb, options, http)).toMatchObject({ errors: 1, granted: 0 });
  expect(cloudPolicy.bindings).toEqual([{ role, members: [member] }]);
  const token = state()?.mutation_token;
  expect(state()).toMatchObject({ managed: 0, applied_version: 0, state: "error", error: "iam_mutation_unknown" });
  expect(token).toEqual(expect.any(String));
  http.mockClear();
  expect(await reconcilePlantAdmissions(db, options, http)).toMatchObject({ errors: 1, granted: 0 });
  expect(http).not.toHaveBeenCalled();
  raw.exec("UPDATE plant_members SET enabled=0; UPDATE plant_admissions SET desired_version=2");
  expect(await reconcilePlantAdmissions(db, options, http)).toMatchObject({ errors: 1, removed: 0 });
  expect(http).not.toHaveBeenCalled();
  expect(state()).toMatchObject({ desired_version: 2, applied_version: 0, managed: 0,
    mutation_token: token, state: "error", error: "iam_mutation_unknown" });
});

test("ambiguous revocation response never reports removed or silently retries after restart", async () => {
  const { db, state } = fixture(false, 1);
  let removed = false;
  const http = vi.fn<AdmissionHttp>(async request => {
    if (request.url.endsWith(":getIamPolicy")) return { status: 200, data: { etag: "before", bindings: [{ role, members: [member] }] } };
    removed = true;
    throw new Error("response lost after Google applied the removal");
  });
  expect(await reconcilePlantAdmissions(db, options, http)).toMatchObject({ errors: 1, removed: 0 });
  expect(removed).toBe(true);
  expect(state()).toMatchObject({ managed: 1, applied_version: 0, state: "error", error: "iam_mutation_unknown" });
  expect(state()?.mutation_token).toEqual(expect.any(String));
  http.mockClear();
  expect(await reconcilePlantAdmissions(db, options, http)).toMatchObject({ errors: 1, removed: 0 });
  expect(http).not.toHaveBeenCalled();
});

test.each([
  { label: "missing policy/etag", response: {} },
  { label: "unchanged etag", response: { etag: "before", bindings: [{ role, members: [member] }] } },
  { label: "missing intended grant", response: { etag: "after", bindings: [] } },
  { label: "conditional rather than unconditional grant",
    response: { etag: "after", bindings: [{ role, members: [member], condition: { expression: "true" } }] } },
])("successful SET with $label remains unknown and unapplied", async ({ response }) => {
  const { db, state } = fixture();
  const http = vi.fn<AdmissionHttp>(async request => request.url.endsWith(":getIamPolicy")
    ? { status: 200, data: { etag: "before", bindings: [] } } : { status: 200, data: response });
  expect(await reconcilePlantAdmissions(db, options, http)).toMatchObject({ errors: 1, granted: 0 });
  expect(http).toHaveBeenCalledTimes(2);
  expect(state()).toMatchObject({ managed: 0, applied_version: 0, state: "error", error: "iam_mutation_unknown" });
  expect(state()?.mutation_token).toEqual(expect.any(String));
  http.mockClear();
  await reconcilePlantAdmissions(db, options, http);
  expect(http).not.toHaveBeenCalled();
});

test("successful SET that still returns the revoked member cannot be called removed", async () => {
  const { db, state } = fixture(false, 1);
  const http: AdmissionHttp = async request => ({ status: 200,
    data: { etag: request.url.endsWith(":getIamPolicy") ? "before" : "after", bindings: [{ role, members: [member] }] } });
  expect(await reconcilePlantAdmissions(db, options, http)).toMatchObject({ errors: 1, removed: 0 });
  expect(state()).toMatchObject({ managed: 1, applied_version: 0, state: "error", error: "iam_mutation_unknown" });
  expect(state()?.mutation_token).toEqual(expect.any(String));
});
