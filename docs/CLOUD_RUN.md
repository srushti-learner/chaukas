# Restricted Cloud Run pilot

This is a repository preparation path, not production qualification or permission to
deploy. Default `npm start` and Docker `runtime` remain localhost-only SQLite.
`DEPLOYMENT_MODE=cloud-run` is an explicit, fail-closed alternate bootstrap:
signed IAP identity, PostgreSQL 17, private PDF objects and pinned local BGE-M3.
No existing database, plant record, PDF, recording, credential or cached model
belongs in the image/source upload. Separately approved credential transfer uses
only the pinned Secret Manager path described below.

## Boundary and inputs

The pilot service is `chaukas-pilot`, project `project-9b338242-e38a-43db-820`
(number `453264103690`), region `us-central1`. Runtime binds `0.0.0.0:$PORT`
only after cloud configuration validation. All HTTP routes, assets and `/ws`
require signed IAP; there is no anonymous HTTP health endpoint. Use a TCP startup
probe. Cloud Run CLI liveness probes support HTTP/gRPC, not TCP, so this example
does not configure liveness or introduce anonymous health. HTTP/2 end-to-end must
remain **off** for WebSockets.

An external top-level `GET /` document navigation is permitted for OAuth returns
only with `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode: navigate` and
`Sec-Fetch-Dest: document`. Exact canonical Host, absent-or-canonical Origin,
signed IAP and live policy checks still apply. Cross-site APIs, assets, mutations,
WebSockets, iframe navigation and other request targets remain rejected;
legacy requests without fetch metadata retain their existing handling.

The default pilot is read-only: onboarding, browser CSV import, document upload/decisions,
mock CMMS mutations and all operational submissions are disabled,
including for mapped engineers. An empty database produces honest empty/missing
results, not seeded plant data or successful-looking mocks. Existing local voice,
document filtering and action gates remain available in local mode. Enabling
real data or remote writes is a separate reviewed change, not an environment switch.
The separately approved synthetic MaintainX read-only connection below is optional;
`CMMS_PROVIDER=local` makes no vendor calls.

Copy `deployment/cloud-run.env.example.yaml` outside the source/upload context and
fill the exact canonical HTTPS origin. The template pins the administrator-approved
manifest hash `431fdd3f0129b3dfc2bead6b2bdc975b73d996a23cd583a4e36959727e8b36a4`.
No personal identity, API key, SQL password, key JSON, `.env`, `secrets.env` or
personal ADC file belongs in the image. Cloud mode never loads local dotenv files.
The attached runtime service account supplies ADC.

| Input | Pilot contract |
|---|---|
| Cloud SQL | `project-9b338242-e38a-43db-820:us-central1:chaukas-pilot-sql`, PostgreSQL 17 |
| Database/schema | `chaukas` / `chaukas`; no application tables in `public` |
| Network/authentication | Node Cloud SQL connector, public IP, connector enforcement required, IAM DB authentication, TLS, zero authorized networks; no URL/password/raw-IP fallback |
| Runtime SA | `chaukas-pilot-runtime@project-9b338242-e38a-43db-820.iam.gserviceaccount.com` |
| Runtime SQL user | Same identity without `.gserviceaccount.com` |
| Migrator SA | `chaukas-pilot-migrate@project-9b338242-e38a-43db-820.iam.gserviceaccount.com`; never attached to the service |
| Originals | Private `chaukas-pilot-documents-453264103690`, prefix `approved/`; runtime objectViewer only |
| Models | Private `chaukas-pilot-models-453264103690`, immutable approved prefix/layout, read-only mount at `/models` |
| IAP audience | `/projects/453264103690/locations/us-central1/services/chaukas-pilot` |

Runtime needs only Cloud SQL connect/instanceUser, database CONNECT and the
explicit migration-installed grants, private object reads, and Vertex prediction
permissions (`aiplatform.endpoints.predict`, plus any separately verified
permissions the selected APIs actually require). Do not grant project Editor,
database ownership, schema CREATE, storage writes or access to personal secrets.
Database bootstrap grants runtime CONNECT only; migrator CONNECT+CREATE and
`search_path=chaukas,pg_catalog`. The migrator creates its owned schema, applies
checksummed/versioned migrations under an advisory lock, then grants runtime
schema USAGE and explicit DML/sequence privileges. `cloud_policy` and
`schema_migrations` are SELECT-only. Runtime startup verifies versions/checksums;
it never runs migrations.

## Shared identity and revocation

IAP access and application authority are separate. Enable IAP directly on Cloud
Run and grant `roles/run.invoker` only to
`service-453264103690@gcp-sa-iap.iam.gserviceaccount.com`, never `allUsers`.
The external tester needs the separately configured custom OAuth client/testing
audience and IAP access; do not infer an application identity from CLI login,
unsigned email headers or an email domain.

The application verifies the ES256 IAP assertion signature/kid, exact issuer and
audience, issued/expiry times and bounded token lifetime. Shared PostgreSQL
`cloud_policy(singleton=1,version,policy)` is the live authorization authority.
Missing policy, unknown/disabled subject, missing capability, malformed data,
database failure or changed version deny access. Existing principals/sockets
cannot keep an old revision's role mapping after policy replacement. Reconnect
requires fresh authentication and starts a fresh conversation, not replay authority.
HTTP responses and bounded queued WS output reauthorize before sending, including
PCM; token expiry closes the socket. Canonical HTTPS Origin/Host and same-origin
JSON mutations are checked independently of IAP.

Example policy **shape only**, not a real account mapping:

```json
{"version":1,"bindings":{"<verified-IAP-sub>":{"enabled":true,"tenant":"pilot","site":"pilot","role":"reader","groups":[],"assets":[],"parts":[],"capabilities":["read","voice"]}}}
```

Only verified subjects may be supplied by the administrator. Empty scopes grant
no equipment/part/document access. Engineer role and `diagnostics`/`admin`
capabilities must be explicitly assigned; no auto-engineer fallback exists.
Pilot admin mutation endpoints remain blocked. Administrative policy replacement
is a separately permissioned migration-job action using compare-and-set, not a
runtime API. Its version is SHA256 of the exact JSON bytes; all revisions share
that fence. Do not log policy bodies/tokens or commit account mappings.

### Application Sign in and Logout

Cloud mode also requires an opaque application session. An IAP-authenticated,
policy-authorized root request without one serves only a signed-out screen;
app assets, APIs and WebSocket upgrades remain denied. Explicit **Sign in**
posts to `/auth/login`. **Logout**, visible only in cloud mode, posts to
`/auth/logout`, revokes the shared session and clears its cookie. Both endpoints
require the canonical same-origin JSON POST, signed IAP and fresh policy checks.
They never change the user's role or create replay/confirmation authority.

The `__Host-chaukas-session` cookie is Secure, HttpOnly, SameSite=Lax and expires
after eight hours without sliding renewal. PostgreSQL stores only a random
token's SHA256, its bound IAP subject and expiry. HTTP final-response and WS
operation/output checks consult shared session state without caching; idle
sockets also reauthorize once per second across session-aware revisions.
Logout stops capture/playback/socket/reconnect immediately, aborts pending UI
requests and clears sensitive in-page state. Confirmed logout also notifies
other open tabs. If server revocation cannot be confirmed, the stopped page
explicitly reports that uncertainty and offers retry, rather than claiming
server access has ended. A new session never resumes pending confirmations.

This signs out of **Chaukas**, not Google or other applications. Google/IAP SSO
may silently reuse the current Google account on Sign in. The signed-out screen's
documented `/?gcp-iap-mode=CLEAR_LOGIN_COOKIE` link resets only IAP's cookie and
may immediately reauthenticate there; it does not force an account chooser or
create a Chaukas session without explicit Sign in. No new configuration, secret,
anonymous route or local-mode session requirement is introduced.

### Optional synthetic MaintainX read-only connection

This mode requires separate operator approval for the existing synthetic account,
selected identity mappings and credential transfer. It is not approval for vendor
writes, real plant data, document uploads or policy bootstrap. The approved pilot
uses organization `579788`, location `6460039`, tenant/site `pilot`/`pilot`;
historical dataset counts are not a live-data assertion.

Set these additional inputs on the reviewed image:

```yaml
CMMS_PROVIDER: maintainx
MAINTAINX_READ_ONLY: "true"
MAINTAINX_WRITES_ENABLED: "false"
MAINTAINX_ORGANIZATION_ID: "579788"
MAINTAINX_LOCATION_ID: "6460039"
PLANT_TENANT: pilot
PLANT_SITE: pilot
MAINTAINX_SECRET_VERSION: projects/project-9b338242-e38a-43db-820/secrets/chaukas-pilot-maintainx/versions/1
MAINTAINX_SECRET_PROJECT_NUMBER: "453264103690"
```

The secret reference must name an exact positive numeric version in
`GOOGLE_CLOUD_PROJECT`, also matching the Cloud SQL instance's project.
Pin `MAINTAINX_SECRET_PROJECT_NUMBER` too: Secret Manager canonicalizes the
response name to the numeric project even when the request uses its project ID.
The loader requires that exact numeric project, secret ID and version; a wrong
number fails closed without another lookup or additional IAM permission.
`latest`, aliases, cross-project secrets, raw `MAINTAINX_API_KEY`, credential
files and metadata-host overrides are rejected. Grant the attached **runtime**
SA `roles/secretmanager.secretAccessor` on this one secret only, not project-wide.
The attached-identity metadata ADC client performs the Secret Manager GET;
the key is CRC32C-checked and held only in process memory, never returned to
the browser, logged, mounted or copied into the image. Secret RPC timeout is
five seconds with transport retries off. Google auth manages metadata-token
acquisition separately. Rotate by reviewing a new pinned version and replacing
instances; disabling a Secret Manager version does not erase a key already in
memory or revoke it at MaintainX.

Startup verifies the existing SQL organization/location binding and fresh vendor
scope before serving. Missing/invalid secrets, bindings, vendor scope mismatches
and vendor errors fail closed, never falling back to the local provider. Each
authenticated connection gets its own read-only executor. It rechecks current
app session/policy, tenant/site, exact registered asset/part IDs and returned
record identities; ticket IDs cannot bypass asset authorization. Fresh stock,
asset details/history, ticket/checklist details and scoped PM schedules reuse the
existing adapter. Organization-wide technician roster is unavailable: current
policy has no site/roster permission. A mixed unauthorized schedule or attached
part set is refused, not silently presented as complete. Vendor text remains
untrusted evidence, never action authority.

Vendor transport permits only documented GET paths, no bodies/redirects or
automatic retries: five seconds per request, a twenty-second vendor-read deadline per operation,
one MB per response, at most five pages of two hundred rows per list. Incomplete
pagination fails instead of truncating to a successful answer. Both the executor
and transport reject mutation attempts, including forged READ tiers. All cloud
operational changes, onboarding, uploads and decisions stay disabled. Existing
local env-key behavior and local write gates are unchanged.

#### Operator-only selected identity import

No schema/session migration or additional database grants are needed. Before
activating this provider, run the shipped `npm run import:maintainx` in a
separately approved, one-task, zero-retry Cloud Run job using the new image and
runtime SA/SQL IAM user (not the migrator SA). Reuse the reviewed cloud inputs
above and set `CHAUKAS_MAINTAINX_IMPORT=apply` plus `MAINTAINX_IMPORT_JSON`:

```json
{"version":1,"organizationId":579788,"locationId":6460039,"tenant":"pilot","site":"pilot","assets":[{"id":123,"name":"<exact selected synthetic asset name>"}],"parts":[{"id":456,"name":"<exact selected synthetic part name>"}]}
```

This is a shape example, not real selected IDs. Supply the approved registry's
exact IDs/names in an operator environment outside the source/upload context;
do not include a key, SQLite file, document or policy body. Limits are 32 KB,
50 selected assets and 200 selected parts; unknown fields/duplicate IDs fail.
The job freshly GET-verifies only those records plus organization/location
(five-second requests, sixty-second vendor-read deadline), then atomically
imports the selected SQL registry/mappings/approved vendor-name aliases.
It never seeds, creates, renames or changes vendor records. Scope, name or
mapping conflicts roll back; unchanged reimport is a no-op, and unselected
registry rows are not deleted. A first binding requires otherwise-empty
operational identity/record tables. It does not read or write policy/session
tables, run migrations, grant privileges or install documents. Cached part stock
is only an import snapshot; operational reads always use fresh vendor values.
Stdout reports counts and `changed` only, not names, payloads or credentials.

After import, activate the qualified MaintainX revision **before** the parent
CAS-updates the existing reader policy using its current hash, never `absent`.
Exact policy scopes are `assets = assets.map(x => "MX-A-" + x.id)` and
`parts = parts.map(x => "MX-P-" + x.id)` from that approved manifest. Preserve
reader/read+voice and all other policy fields; importing identities grants no
user authority by itself. Do not route a local-provider revision with newly
granted MaintainX scopes as a rollback: either use this fail-closed provider or
first separately revoke those scopes. Existing app-session revocation remains
required throughout.

Operator acceptance: confirm the import counts, signed-in `/config` reports
`cmms: maintainx` with writes/onboarding/uploads/decisions false; check one
authorized asset, fresh zero/nonzero stock, ticket identity/history and an
unauthorized ID through the existing read/voice flow. Check vendor failure is
an error, not cached success, then Logout denies API/WS reuse and explicit
Sign in starts fresh. This source's offline mocks do not qualify real vendor,
Secret Manager IAM or browser behavior; those checks belong to the operator.

## Persistence and lifecycle

The async repository contract uses explicit SQLite and PostgreSQL statements,
real transactions and consistent snapshots. Raw SQLite fixture utilities remain
synchronous; application callers await persistence. Never put SQLite/WAL on
Cloud Run's ephemeral disk, Cloud Storage/FUSE or NFS.

CMMS dispatch claims and submission ledgers are durable and transactionally
unique across processes, including overlapping revisions and shared
parts/tickets. Unknown outcomes keep resource claims; expiry/restart is not
permission to retry an external mutation. Reconcile by fresh vendor readback,
never automatic replay. A voice confirmation remains session-local and cannot
be reconstructed from a stored intent. Cloud pilot does not call the vendor.

Indexing uses database-clock leases, owners and monotonically increasing fencing
tokens. A second startup does not fail another worker's healthy indexing job.
Expired work can be explicitly retried, but stale vector/status commits are
rejected. Approval, source eligibility, supersession, checksums and private PDF
access are rechecked. No automatic existing-data migration or background retry
is installed.

Private originals use immutable creation preconditions and generation-pinned
reads with length/SHA256 verification. No signed/public original URLs are emitted.
Cloud onboarding remains disabled; object writes need separate future approval.
If future onboarding is authorized, an upload interrupted before metadata commit
can leave an unreferenced private object: reconcile those by metadata reference,
never expose/list them to users or delete unreviewed objects automatically.

Shutdown stops accepting work, invalidates sessions, closes sockets and drains
audit/storage with a bounded deadline inside Cloud Run's SIGTERM window. Long
requests/reconnects never reconstitute confirmations. `max-instances=1` is only a
pilot cost throttle, not a consistency guarantee.

## Immutable model artifact

Public model: `Xenova/bge-m3`, revision
`4de13258303883538bd53b696b452bf8099f0858`, q8 CPU, CLS/plain, 1024 dimensions,
maximum 512 tokens. Source metadata declares MIT; preserve and verify upstream
license/notices when staging the separately approved fresh public download.
No automatic runtime download or provider/model substitution is allowed.

With `RAG_LOCAL_MODEL_DIR=/models`, required layout is:

```text
/models/bge-m3/4de13258303883538bd53b696b452bf8099f0858/
  config.json
  tokenizer.json
  tokenizer_config.json
  special_tokens_map.json
  onnx/model_quantized.onnx
  download.json
```

`download.json` contains `fingerprint` equal to
`Xenova/bge-m3@4de13258303883538bd53b696b452bf8099f0858:q8:cls:plain:512:v1`
and `files`, a map from each of the five required relative file names to SHA256.
The ONNX SHA256 is independently pinned to
`0826f8c1ab9edf1801db86c61919d4d108e8bfc0b809ec823ad366882ff0b77d`.
The other file digests come from the reviewed fresh pinned-revision transfer,
not an untrusted replacement manifest. Set `RAG_ARTIFACT_MANIFEST_SHA256` to the
approved hash of the **exact** `download.json` bytes. Startup checks that digest,
fingerprint and every file digest; loader repeats integrity checks.
Approved staging uses `npm run embedding-setup -- bge-m3` with an explicit fresh
`RAG_LOCAL_MODEL_DIR`, never its default e5-small choice or a copied cache.
The approved fresh bundle lives below
`bundles/431fdd3f0129b3dfc2bead6b2bdc975b73d996a23cd583a4e36959727e8b36a4/`
in the model bucket. Mount **only that prefix** at `/models`, read-only, with only
objectViewer permissions. Public file/blob hashes and MIT notices were checked
by the staging operator; that is not runtime inference evidence.
FUSE is used only for model files, never database files.

## Validation and operator execution

Local repository checks: `npm run typecheck` and `npm test`. No model weights,
vendor data, database daemon or cloud credentials are required. Separate
`npm run test:postgres` **fails rather than skips** without
`CHAUKAS_TEST_POSTGRES_URL` naming a disposable loopback PostgreSQL 17 database.
It exercises actual SQL, concurrent migrations/claims, rollback, BYTEA originals,
index fencing/restart, shared session persistence/revocation and restricted
runtime privileges (including session UPDATE denial). Selected MaintainX imports
and scoped fresh reads are exercised against actual PostgreSQL with synthetic
offline vendor responses; this does not contact or qualify MaintainX.

`cloudbuild.pilot.yaml` builds `ci` and `cloud-run`, then runs that real PG suite
against the operator-approved official PostgreSQL 17 digest in isolated
containers sharing only loopback (`--network=none` for PostgreSQL and
`--network=container:<pg>` for tests). It creates no cloud database, publishes no
image and deploys nothing. Offline Docker `RUN --network=none` is unchanged.
Use the separately permissioned pilot build identity, not the protected main
release identity. Build execution/cost approval belongs to the operator.
The existing trusted-main/manual-approval release guard remains unchanged.

After review, the operator can run the approved validation with:

```bash
gcloud builds submit --config=cloudbuild.pilot.yaml \
  --project=project-9b338242-e38a-43db-820 --region=us-central1 --timeout=1200s \
  --service-account=projects/project-9b338242-e38a-43db-820/serviceAccounts/chaukas-pilot-build@project-9b338242-e38a-43db-820.iam.gserviceaccount.com .
```

Build/publish the `cloud-run` target only through a separately approved pilot
path or the approved trusted release process. Record the actual source revision
and immutable image digest; never fake `BRANCH_NAME`/`COMMIT_SHA` to bypass the
protected main-release trigger.

Run `npm run migrate:postgres` in a one-task, zero-retry Cloud Run job using that
image, the **migrator** SA, `CLOUD_SQL_INSTANCE`, `PGDATABASE`, migrator `PGUSER`,
`RUNTIME_IAM_USER` and `CHAUKAS_MIGRATION=apply`. The job requires Cloud SQL client
and instanceUser permissions, not public SQL networks. The image contains
`scripts/migrate-postgres.ts`. No model mount or application startup is needed.
To explicitly install/replace policy in the same separately approved job, add
`CHAUKAS_POLICY_ACTION=apply`, `CLOUD_IDENTITY_POLICY`,
`CLOUD_IDENTITY_POLICY_EXPECTED_VERSION=absent` (first install) or current hash
(replacement). The script logs the new version hash, not the mapping. A failed
compare-and-set requires inspecting the live version before another attempt.
Never pass policy bodies as shell history or committed environment files.

**Session rollout is an additive v2, forward-only cutover for this empty,
read-only pilot.** After the new image passes the offline and actual PostgreSQL
gates, rerun the migrator with that image for schema/grants only. It adds
`cloud_sessions` and its expiry index, granting runtime only SELECT/INSERT/DELETE
on that table. Leave the existing identity policy/hash and plant data unchanged:
remove/omit `CHAUKAS_POLICY_ACTION`, `CLOUD_IDENTITY_POLICY` and
`CLOUD_IDENTITY_POLICY_EXPECTED_VERSION` from this job; do not reinstall policy
or use the initial `absent` compare-and-set. Runtime never migrates itself.

The pre-session `c6996ef` image requires exactly the v1 migration ledger and
**cannot newly start after v2**. Already-running pre-session instances can still
serve without session revocation, so mixed revisions are not a completed logout
rollout. The approved cutover allows brief maintenance: apply schema-only v2,
deploy the session-aware revision, route 100% to it, then retire the exact legacy
revisions `chaukas-pilot-00001-z8x`, `chaukas-pilot-00002-hkw` and
`chaukas-pilot-00003-v7k`, including their sockets/direct revision access.
Retain source/image artifacts, but do not claim those revisions as rollback
targets. Future rollback must remain session-aware or use a separately reviewed
recovery; never hide migration rows or weaken checksum verification.

For first service creation, `--no-traffic` is unsupported. Omit it and bootstrap
with IAP, no unauthenticated invocation, and an intentionally nonmatching
`CANONICAL_ORIGIN` such as `https://bootstrap.invalid` in the reviewed environment.
This denies all application HTTP/WS requests while TCP startup remains available.
Retrieve the actual service URL and verify IAP/IAM before preparing the canonical
origin environment and a qualified follow-up revision. Do not expose a health
route or permit anonymous access to bypass bootstrap.

Subsequent revision deployment inputs for the **existing service**, after
migration/model/IAP qualification, are:

```bash
gcloud run deploy chaukas-pilot --project=project-9b338242-e38a-43db-820 \
  --region=us-central1 --image="$APPROVED_IMAGE_DIGEST" \
  --service-account=chaukas-pilot-runtime@project-9b338242-e38a-43db-820.iam.gserviceaccount.com \
  --no-allow-unauthenticated --iap --no-use-http2 \
  --execution-environment=gen2 --cpu=4 --memory=8Gi \
  --concurrency=2 --min-instances=0 --max-instances=1 --timeout=3600 \
  --startup-probe=tcpSocket.port=8080,periodSeconds=10,timeoutSeconds=1,failureThreshold=24 \
  --add-volume=mount-path=/models,type=cloud-storage,bucket=chaukas-pilot-models-453264103690,readonly=true,mount-options=only-dir=bundles/431fdd3f0129b3dfc2bead6b2bdc975b73d996a23cd583a4e36959727e8b36a4 \
  --env-vars-file="$REVIEWED_ENV_FILE" --no-traffic
```

These are inputs for operator review, not commands executed by this change.
Verify the returned service URL exactly matches `CANONICAL_ORIGIN`, IAP is enabled
on all ingress, only the IAP service agent can invoke, and no unauthenticated
access exists before assigning traffic. Configure the external custom OAuth
client through the approved IAP flow; no project-wide audience/publishing change
is implied. Leave HTTP/2 off. Prevent object overwrite/delete by staging identity
permissions/retention, not only a read-only mount.

**Remaining qualification gates:** run real Linux BGE-M3 inference and synthetic
six-language retrieval, measure peak RSS/cold start/latency/concurrent sessions,
confirm Vertex/IAP/Cloud SQL IAM permissions, test HTTP/WS policy revocation and
expiry across real overlapping revisions, interruption/restart/reconciliation,
and verify no real upload/vendor write is possible. Proposed 4 vCPU/8 GiB and
concurrency 2 are unqualified pilot starting bounds, not capacity acceptance.
ONNX import, file checksum checks and mocked embedding tests do not establish
real inference readiness. Do not assign pilot traffic before these gates pass.
The image includes `npm run qualify:model` for a separately approved Linux job
with the read-only model mount and manifest digest. It performs real q8 CPU
embedding of synthetic passages and English/Hindi/Marathi/Bengali/Tamil/Telugu
queries, enforces the existing retrieval threshold/ranking, and prints measured
load/inference time and peak RSS. It makes no Vertex/vendor calls or data uploads.
Its result still does not qualify concurrent voice/RAG capacity.

### Optional multilingual end-to-end qualification

The pilot template keeps `RAG_QUERY_ASSISTANCE=off`. Enabling `google` is a
separate, explicit question-transfer choice, not permission to share documents.
See [question assistance boundaries](RAG.md#optional-question-only-retrieval-assistance).
The original `qualify:model` script/queries/passages/assertions and BGE threshold
are unchanged. Its raw Tamil score failure remains a separate failed diagnostic;
an assisted retrieval result must not be reported as a raw-embedding pass.

`npm run qualify:rag` is a **separately selected, potentially billed** synthetic
qualification runner, never part of offline CI. An operator must first obtain
approval for the exact synthetic question-transfer and generation-call budget.
Run only in the approved Linux image with attached runtime-SA ADC, the read-only
approved BGE mount/digest and the existing explicit Vertex project/text-model
configuration. API keys and `GOOGLE_APPLICATION_CREDENTIALS` overrides are
rejected. It never connects to Cloud SQL, starts an HTTP server, calls CMMS,
downloads weights or writes pilot data; each corpus uses fresh in-memory SQLite.
PDF construction, approval/indexing, `Knowledge.ask`, BGE embeddings,
retrieval/selection and citations are real, not an English-only fake adapter.
The runner asserts exact resolution of its registered `QUAL-MOTOR` asset and
asks by that ID, not its display label. Negative cases pass only on genuine
`insufficient` evidence without escalation, never an unknown machine, missing
source, safety refusal or failed assistance.

Supply a frozen external JSON fixture (not bundled into the application source):

```json
{
  "version": 1,
  "documents": [{"id": "source-id", "text": "Short synthetic English text.", "language": "en"}],
  "positiveQuestions": {"en": ["..."], "hi": ["..."], "mr": ["..."], "bn": ["..."], "ta": ["..."], "te": ["..."]},
  "positiveExpectedDocumentOrder": ["source-id"],
  "unanswerableQuestions": [
    {"language": "en", "question": "...", "expected": "must_not_answer"},
    {"language": "hi", "question": "...", "expected": "must_not_answer"},
    {"language": "mr", "question": "...", "expected": "must_not_answer"},
    {"language": "bn", "question": "...", "expected": "must_not_answer"},
    {"language": "ta", "question": "...", "expected": "must_not_answer"},
    {"language": "te", "question": "...", "expected": "must_not_answer"}
  ]
}
```

Each language's positive questions align with `positiveExpectedDocumentOrder`.
Bounds: 1-12 unique documents; 1-4 positives per language; exactly one
unanswerable case per language; questions at most 2,000 characters; fixture at
most 64,000 bytes. Sources are ASCII English text (at most 1,000 characters,
individual words at most 80) because the synthetic text-PDF helper is
WinAnsi/Helvetica, not a multilingual PDF renderer. This qualifies questions
against English sources, not native-script PDF extraction.

After separate approval, an example **in-container command** is:

```bash
RAG_ENABLED=true RAG_QUERY_ASSISTANCE=google \
  npm run qualify:rag -- \
  --allow-google --fixture=/qualification/heldout.json \
  --fixture-sha256=REPLACE_WITH_INDEPENDENTLY_FROZEN_SHA256 \
  --max-requests=62 --max-output-tokens=19840
```

The runner refuses missing opt-in, digest mismatch, invalid fixture, missing
approved model inputs or missing/oversized budgets **before** model loading or
provider calls. Caps cannot exceed 64 generation attempts / 20,480 reserved
output tokens. The maximum 30 fixture questions plus the original Tamil
regression need at most 62 requests / 19,840 output tokens; native matches,
recognised complex queries and English questions can use fewer. Each request
disables SDK HTTP retries, automatic continuation and function calling; non-STOP
or resumable responses are rejected without another request. Abort/deadline is
shared within each 15-second Knowledge request. Reserving configured maximum output tokens before each call
enforces a hard generation ceiling, not a billing estimate or input-token cap.
Client cancellation cannot cancel already-started server work or guarantee zero
billing for an aborted request; the budget is not a hard monetary ceiling.

It evaluates the unchanged original Tamil question/three original passages in
one isolated corpus, and the external held-outs in another. Every case gets
native-only and assisted runs over the same actual BGE-backed index. Acceptance
requires every positive to cite only its expected document with exact source
quotes, every unanswerable to return `no_evidence` (errors do not count), and at
least one demonstrated native-failure-to-correct improvement. The sanitized
report includes fixture digest, case IDs, baseline correctness, actual statuses,
source IDs, assistance reasons and reserved request/token usage, not questions,
search wording or document bodies. Reported per-call token observations and
sanitized provider HTTP/code failure fields are included where available; missing
or cancelled-call usage is not invented or equated with zero billing.

This runner has not been executed against Google or actual model weights as part
of repository-only implementation. Two-call meaning screening remains
probabilistic and correlated through the same provider/model. Passing a small
synthetic corpus would not establish general multilingual accuracy, physical
safety, translated-answer quality, concurrency capacity or rollout approval.

References: [Cloud Run IAP](https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run),
[signed headers](https://docs.cloud.google.com/iap/docs/signed-headers-howto),
[Cloud SQL connector](https://docs.cloud.google.com/sql/docs/postgres/connect-connectors),
[read-only model volumes](https://docs.cloud.google.com/run/docs/configuring/services/cloud-storage-volume-mounts).
