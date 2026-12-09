# Cloud Run prototype and restricted hosting

## Current deployment: 9 Dec 2026

The full application is deployed as a **public sample-alias prototype**, not the
original restricted-IAP pilot and not a proven real factory deployment.
Use **[the live application](https://chaukas-pilot-930096865746.us-central1.run.app)**,
choose **Sign in**, then a sample Worker, Engineer or Admin alias.
Anyone can select an enabled alias; role separation is not verified human identity.
Only approved synthetic/demo records and documents belong in this public scope.
The [submission/demo video](https://www.youtube.com/watch?v=LMvCkQ3zsW8) is
navigation for reviewers, not an acoustic qualification result.

Read-only service/SQL metadata rechecked on 9 Dec 2026:

| Item | Current snapshot |
|---|---|
| Project | `neural-guard-516812-h8` (number `930096865746`) |
| Service / region | `chaukas-pilot` / `us-central1` |
| Latest ready revision / traffic | `chaukas-pilot-re15571e-haan` / 100% |
| Application entry URL | `https://chaukas-pilot-930096865746.us-central1.run.app` (cookie-free GET returned HTTP 200) |
| Cloud Run-reported `status.url` | `https://chaukas-pilot-dopm6tc2fa-uc.a.run.app` (GET returned HTTP 403, `Canonical same-origin access required.`) |
| Cloud SQL | `neural-guard-516812-h8:us-central1:chaukas-pilot-sql`, PostgreSQL 17 |
| Source reference | deployed source `e15571e05824395a15429ef0d0a3b6ee16635555`; GitHub `main` rechecked at `ad2638368530a3fd031b7bfe6de0b5280bb04d7e` |

**Use the application entry URL, not `status.url`, for judges and landing links.**
Both identify the service, but its application-level canonical-origin check
currently accepts only the project-number hostname in the checks above. A ready
revision or `roles/run.invoker` public grant does not bypass that check. These
HTTP checks establish entry-page reachability, not microphone/provider/workflow
acceptance. This documentation update changes no service/origin configuration.

The operator's same-day non-secret flag snapshot is:
`DEPLOYMENT_MODE=cloud-run`, `CLOUD_AUTH_MODE=prototype`, `USE_VERTEX=true`,
`GOOGLE_CLOUD_PROJECT=neural-guard-516812-h8`, `GOOGLE_CLOUD_LOCATION=us-central1`,
`RAG_ENABLED=true`, `CMMS_PROVIDER=maintainx`, `MAINTAINX_WRITES_ENABLED=true`,
`ENTERPRISE_REVIEW_ENABLED=true`, `HAAN_CONFIRMS_ALL_WRITES=true`.
Enabled integrations still require their own scope/source/qualification pins,
consent and per-operation authorization; these flags do not prove every workflow
works or authorize a vendor mutation.

**Confirmation tradeoff:** this demo flag removes active machine/record/quantity
challenges, even for external/critical/unverified writes. When the separate
`NATIVE_CONFIRM_ON_SECOND_LISTEN_OUTAGE` setting is enabled (source default `true`),
it also broadens matching-native timeout/error fallback to external/critical/internal
confirmations. Full readback/playback, usable current confirmation audio, current
native source, fingerprints and downstream authorization remain; available hearing
conflicts still block. See [exact semantics and limits](VOICE_INTENT.md#confirmation-policy-and-demo-exception).
This is deliberately weaker confirmation, not production/noisy-floor qualification.

For a fresh **read-only** routing/SQL snapshot (no environments or secrets):

```bash
gcloud run services describe chaukas-pilot \
  --project=neural-guard-516812-h8 --region=us-central1 \
  --format='yaml(status.url,status.latestReadyRevisionName,status.traffic)'
gcloud sql instances describe chaukas-pilot-sql \
  --project=neural-guard-516812-h8 \
  --format='yaml(name,connectionName,databaseVersion,region)'
```

Default `npm start` and Docker `runtime` still use localhost-only SQLite.
Cloud Run is a separate bootstrap with PostgreSQL, private originals and pinned
local BGE-M3; authentication can be prototype aliases, Google web sign-in or IAP.
See [full-platform aliases](#full-platform-prototype-with-public-aliases),
[Google web sign-in](#same-url-public-entry) and
[restricted IAP](#protected-workspace) for the distinct contracts.

**Operator boundary:** this document is not permission to build, deploy, migrate,
change access or start paid probes. The original project
`project-9b338242-e38a-43db-820` / `453264103690` appears below only as explicitly
historical restricted-IAP configuration/evidence, never as the live project.
Old service accounts, buckets, secrets, assistant IDs and migration/revision
pins must not be renamed by substituting the new project ID. Obtain separately
reviewed actual resources and settings before any operational change.
No existing database, plant record, PDF, recording, credential or cached model
belongs in the image/source upload. Separately approved credential transfer uses
only the pinned Secret Manager path described below.

## Boundary and inputs

### Public starting page

**Alternative static entry point, not the current full-platform deployment.**
To show the home page before Google sign-in while retaining the existing
IAP-protected real workspace, use a **separate public entry point**,
not an IAP exemption on that workspace. `npm run start:landing` and the
Docker `public-landing` target serve the shared "Your plant, connected by voice"
home design without importing the application, loading dotenv, connecting to
PostgreSQL, fetching credentials or calling providers. Set
`LANDING_WORKSPACE_ORIGIN` to the exact protected workspace HTTPS origin.
All three entry actions are ordinary links to that origin. The public server
has no authentication, configuration, API, WebSocket, proxy or sample-preview
routes; its browser policy also disables scripts and microphone access.

For an explicitly approved **sample-only judge demo**, set
`LANDING_DEMO_ENABLED=true` on that separate public service. Its intro offers
Worker, Engineer and Admin sample aliases, using the same browser fixtures as
localhost. These are not shared Google/app accounts. Role changes, sample
decisions and uploads remain in that visitor's page memory, reset on reload and
never reach the plant or any provider. "Play conversation" runs scripted
text/animation without audio capture or generation. No real documents should
be supplied to the demo.

This mode serves only the intro, sample workspace and exact self-hosted
scripts/fonts. `/config`, `/auth/*`, `/api/*`, `/ws` and developer-console access
remain unavailable over HTTP. The preview supplies its configuration and sample
API responses in memory; unexpected fetches fail explicitly. CSP permits only
self-hosted scripts and exact hashes for authored inline code, with
`connect-src 'none'` and microphone/camera/geolocation disabled. Do not copy the
pilot's runtime identity, secrets, database/model mounts, admission or policies
into the demo. Default static landing mode is unchanged when the flag is off.

### Same-URL sample-only prototype

**Alternative sample-only mode, not the current live backend.**
An operator can explicitly approve replacing the existing URL's real workspace
with the standalone sample server. This is a different mode from the real
Google sign-in integration below: **real plant access is unavailable at this URL**,
not anonymously enabled. The intro appears before any login; its Sign in button
opens the prepopulated Worker, Engineer and Admin sample aliases immediately.
There is no Google step, shared live account, backend session or live voice.

Use the `public-landing` image target, or reuse a previously qualified image
containing the same files with this explicit entrypoint:

```text
command: node
args: ["--disable-warning=ExperimentalWarning", "src/publicLanding.ts"]
```

Set only `NODE_ENV=production`, `HOST=0.0.0.0`, `LANDING_DEMO_ENABLED=true` and
`LANDING_WORKSPACE_ORIGIN=<exact-canonical-HTTPS-origin>` as the service's explicit
environment. Cloud Run supplies `PORT`. Do not launch `src/main.ts` in this mode.
Use a dedicated runtime identity without plant/provider/project-role grants.
Remove real application environment and secret references, Cloud SQL bindings,
database/model volumes and mounts; do not give the sample runtime the plant
identity's permissions. Existing databases and business records are not deleted.

Before removing the outer access gate, obtain the applicable organization-access
review and explicit approval to change IAP/public invocation. First stage and
activate only the isolated sample runtime behind the existing IAP gate, verify its
actual startup, and check that all traffic targets it with no tagged real-backend
routes. Only then change public access through normal service IAM, subject to
organization policy. Do not disable the invoker IAM check to bypass a denied
public grant. Preserve unrelated service settings and private rollback snapshots.

Verify cookie-free HTTP 200 without redirects or cookies for the intro, all three
role pages, scripts and fonts. Verify `/config`, `/auth/*`, `/api/*`, audio and
WebSocket handshakes remain unavailable, and click each sample role in the browser.
Keep CSP `connect-src 'none'` and microphone/camera/geolocation disabled. A normal
browser check is not an incognito check; record cookie-free HTTP separately.

**Restoring a protected plant backend must fail closed:** remove anonymous invocation and
restore/verify IAP protection first. Only then restore the protected runtime
identity, environment, mounts, application entrypoint and traffic. Never deploy
the protected plant application directly into the now-public sample service.
The separately scoped, explicit prototype-alias application below is a different
deployment mode, not permission to expose the protected plant database.

Reusing a qualified image for this configuration-only switch does not require
another Cloud Build. Build, hosting and retained database/storage usage still
have separate pricing; this mode is not a promise of free hosting. The original
pilot documented a `chaukas-pr-ci` trigger for PRs to main
(`cloudbuild.ci.yaml`, 20-minute timeout). Current trigger configuration is not
reverified here; publishing a PR can itself start billed CI.

### Full-platform prototype with public aliases

Use the existing application bootstrap, **not** `src/publicLanding.ts` or
`src/publicPrototype.ts`, when sample-alias sign-in must open the complete
Chaukas application. The two standalone servers above do not wire shared plant
workflows, document retrieval or vendor integrations into their workspace panels.

Set `DEPLOYMENT_MODE=cloud-run`, `CLOUD_AUTH_MODE=prototype`,
`CHAUKAS_ENV=production` and `PLANT_DEMO_ENABLED=true`. All ordinary full-backend
prerequisites below still apply: Cloud SQL IAM connection, current schema, reviewed
root policy and exact plant scope, selected registry import, immutable BGE-M3
mount, private originals and server-owned provider targets/qualifications.
There are no prototype-only database, plant or originals-prefix naming rules.
Use the configured shared backend and its existing reviewed plant scope; alias
sign-in does not require replacing its data or reapproving it under a new tenant.
The operator must bootstrap that exact plant and its policy first, if it is not
already bootstrapped.
Application startup initializes `worker@plant.example`, `engineer@plant.example`
and `admin@plant.example` within it. Admin initially has engineer dual capability.
Their identities use `urn:chaukas:prototype`, not invented Google subjects or
fabricated granted-admission records. Startup does not reenable suspended aliases
or reset existing roles. Admin can manage additional `@plant.example` aliases,
which can sign in through **Another sample alias**. Anyone can select any enabled
alias; these roles provide workflow separation, **not verified human identity**.
Only records, documents and provider scopes approved for that public access may
be connected.

Cookie-free `GET /` serves the intro. Same-origin JSON `POST /auth/prototype`
accepts only `{ "alias": "engineer@plant.example" }`; the server resolves the
current member, role and scope, and issues a Secure/HttpOnly/SameSite=Lax
`__Host-chaukas-prototype-session`. Authenticated `/` serves the actual application
without `preview.js`, so it does not install mock API or scripted voice handlers.
Current membership/version, scope, root policy, session expiry and logout fences
remain enforced. Google/IAP cookie namespaces cannot be replayed as prototype
sessions. Admission provisioning is not invoked for prototype aliases.

Requests, decisions, conversations and documents use the shared backend.
MaintainX reads/writes and Enterprise review use their existing configured paths,
including operation previews, human confirmation, citations, policy pins and
truthful failure/receipt handling. Approval does not auto-dispatch a vendor write;
AI review stays advisory. Missing credentials, transfer approval or qualifications
remain explicit blockers, not successful mock responses. Merely enabling this
authentication mode does not qualify or enable an unconfigured provider.

Alias sign-in adds no shared AI campaign allowance, three-minute voice cutoff,
typed-question ceiling, two-connection limit or 100-session ceiling.
`PROTOTYPE_VOICE_BUDGET_BUCKET` / `PROTOTYPE_VOICE_CAMPAIGN` are not consulted by
the full application; they belong only to the separate legacy voice-only runtime.
Ordinary transport bounds, session expiry/revocation and provider quotas remain.
Without an additional application usage cap, sustained AI usage can incur costs.

Retain the normal enabled integration configuration: `RAG_ENABLED=true`,
`MAINTAINX_WRITES_ENABLED=true`, `ENTERPRISE_REVIEW_ENABLED=true` and the existing
`PLANT_CMMS_WRITE_POLICY` / `ENTERPRISE_REVIEW_QUALIFICATION` operator pins.
`MAINTAINX_READ_ONLY=true` keeps the default reader GET-only; the separate scoped
writer still supports its approved read/write operations. `RAG_TRANSFER_APPROVED=true`
permits approved excerpts where configured, and `RAG_QUERY_ASSISTANCE=google`
enables optional Google-assisted question/query planning. These are existing
integration settings, not special reduced prototype implementations; changing
authentication alone neither clears them nor invents missing credentials or pins.

Read summaries/results are returned during the live conversation, not withheld
until it ends. Their follow-up/source/record context has no five-minute expiry
while that voice channel remains active. CMMS and private-document follow-ups
still re-read current authorised sources. Explicit End or a closed/idle voice
channel clears connection-local read-navigation context; Pause/drop retains the
saved bounded conversation transcript/draft for Resume within the existing
application-session lifetime. The existing two-minute no-activity pause remains.

Deployment requires an explicit infrastructure/access review: the prediction-only
voice runtime lacks Cloud SQL, model/originals and integration permissions.
Do not silently reattach the protected plant identity, database or credentials.
Qualify the complete prototype runtime before directing public traffic to it.
Build, storage, database and provider usage can be billed; source/PR changes alone
do not deploy it or authorize another paid build.

### Same-URL public entry

**Alternative Google-authenticated mode, not the current public-alias sign-in.**
The application also supports the explicitly opt-in `CLOUD_AUTH_MODE=google`
with `GOOGLE_WEB_CLIENT_ID=<registered-web-client-id>`. This serves the same
public intro and one-click sample aliases at the application's own origin.
These are browser-only sample identities, not plant accounts or real Google
addresses. They cannot authenticate `/config`, plant/knowledge APIs or `/ws`.
Sample conversation playback remains scripted and never opens a microphone.
An authenticated real user can return to the intro with `/?home`.

**Real plant sign-in** opens `/auth/plant` and loads Google Identity Services
only on that page, not for sample visitors. A real user signs in with their own
Google account. The server verifies Google's RS256 signature, exact registered
client audience, verified email, bounded token times and a five-minute
single-use browser challenge. Challenge/session secrets are stored only as
hashes in the existing `cloud_sessions` table; no schema migration is required.
Session expiry cannot exceed the verified Google credential's expiry, and
`/auth/login` cannot extend a Google session without a fresh sign-in.
Google mode uses a separate `__Host-chaukas-web-session` cookie and
domain-separated session hashes: legacy IAP cookies cannot be renamed or
replayed to skip the fresh Google login. Existing IAP session rows are not
deleted or modified by changing authentication modes.

The verified numeric Google subject maps to the existing
`accounts.google.com:<subject>` member namespace used by IAP. Existing
subject/email bindings, current granted admission, membership, root policy,
plant scope and role permissions are still required and rechecked. A chosen
sample role or client-supplied role never supplies server authority. Logout,
membership revocation and expiry invalidate real access. IAP-mode token
verification remains unchanged when `CLOUD_AUTH_MODE` is omitted or `iap`.

**Operator prerequisites before changing production access:**
Register a Google OAuth **Web application** client with the exact canonical
HTTPS origin as an authorized JavaScript origin. Supply only its public client
ID, never a client secret, service-account key or an invented sample value.
An IAP-managed OAuth client must not be assumed usable for this flow.
Google consent-screen/organization restrictions still need operator
qualification for the intended real users. The application's granted-admission
checks do not themselves enforce IAP IAM conditions or Context-Aware Access;
if those are required, do not replace IAP with this mode until equivalent
controls have been designed and qualified.

Keep the current IAP gate in place while qualifying the new image, registered
web client and real sign-in flow. Changing Cloud Run's IAP/invoker boundary
requires a separate bounded deployment approval and a fresh service/IAM
snapshot; do not make an authenticated plant service public merely to show
the landing page. Verify anonymous sample entry **and denial of real APIs and
WebSockets**, authorized real Google login, scoped access and revocation before
declaring the same-URL rollout complete. Preserve runtime identity, secret
bindings, policies, records and business-provider settings. Never use a sample
alias to exercise real vendor writes or document transfer.

Publishing a new public service is a separate approved deployment, not performed
by adding this source. Give that service no application secrets, model mounts or
Cloud SQL bindings, and use an unprivileged identity without the pilot runtime's
permissions. Keep Google/IAP, canonical origin, roles and all data/write controls
on that restricted pilot unchanged. In this alternative design, visitors use the
separate public URL as their entry point and the IAP workspace requires Google
sign-in first. This does not describe the current prototype URL.

### Protected workspace

**Historical restricted-IAP deployment and alternative contract.** The identities
and resource names in this section are the original pilot's, not the current
prototype's. Do not use this resource table or the old environment template as
live-project settings. The current snapshot is [above](#current-deployment-9-dec-2026).

The original pilot service was `chaukas-pilot`, project `project-9b338242-e38a-43db-820`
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

The original restricted pilot defaults are read-only: onboarding, browser CSV import, document upload/decisions,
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

| Input | Historical restricted-pilot contract (not current resources) |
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

**IAP alternative only.** The original project-number identity below is historical;
resolve the actual IAP service agent/audience for a separately approved restricted
deployment. Public prototype aliases do not use IAP admission or verified Google subjects.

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

**Historical read-only configuration example, not the enabled live writer.**
The secret reference/project number and vendor IDs below record the original
pilot. Do not copy them into the current project or infer its secret name/version.
Current writer enablement does not replace reviewed operation/resource pins.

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
and transport reject mutation attempts, including forged READ tiers. This remains
the default read interface even when the separately gated synthetic writer below
is configured. Existing local env-key behavior and local write gates are unchanged.

#### Separately gated CMMS writes

Source support is not live qualification or permission to change vendor records.
Version 1 below retains the synthetic-only behavior. For explicitly scoped normal
records, see [normal-use integration configuration](#normal-use-integration-configuration).
By default `MAINTAINX_WRITES_ENABLED=false`, `PLANT_CMMS_WRITE_POLICY` is empty,
and cloud mutation/voice-execution fences remain closed. Keep
`MAINTAINX_READ_ONLY=true`: this continues to govern the existing read interface.
The separate scoped writer requires BOTH explicit write enablement and the
operator-reviewed manifest below, current admitted engineer membership (including
explicit admin+engineer, never admin alone), unchanged root policy hash and plant
version. The manifest is a **qualification/activation allowlist**, not per-person
equipment administration or an expansion of the plant ceiling.

```json
{"version":1,"syntheticOnly":true,"tenant":"pilot","site":"pilot","rootPolicySha256":"<exact-current-root-SHA256>","plantVersion":1,"organizationId":55,"locationId":77,"operations":["create_work_order","add_ticket_note","set_ticket_status","set_ticket_priority"],"assets":[12],"parts":[],"tickets":[],"schedules":[],"technicians":[],"createdTickets":true}
```

This is a nondeployable shape example, **not approved target IDs or an activation
command**. IDs are positive numeric vendor IDs, not `MX-A-`/`MX-P-` strings.
All shown fields are required; `demoSelfReviewSubject` below is the only optional
field. Unknown fields, duplicates and unbounded lists fail.
Each resource list is capped at 200, operations are an explicit nonempty subset,
and the manifest is capped at 20 KB. Root SHA is the existing immutable
`cloud_policy.version`; plant version comes from authenticated plant context.
Changing either invalidates this writer until the operator separately repins it.
`createdTickets` permits only work orders linked to a verified approved-request
dispatch in this plant, not every record with a Chaukas-looking title. Explicit
ticket IDs must also have a synthetic/demo/fictional/software-only title.
No application user can change these pins, scope, provider URL or credentials.
Cloud writer startup requires the already operator-provisioned `cmms_scope`;
it never performs first-use binding, a `meta` row lock or scope writes.
Missing/mismatched bindings fail closed. Local/demo first-use binding is unchanged.

Two deliberately different human workflows:

- **Internal requests:** normal voice first creates a worker-confirmed internal
  request. A different currently admitted engineer must approve it; approval is
  not vendor submission. An engineer then reads and explicitly confirms the
  server-built work-order preview. Only explicitly synthetic request text is
  eligible initially. The work order records the approved issue/requested parts;
  it does not reserve/issue parts, execute lockout, prove compatibility or grant
  physical clearance. Self-review remains forbidden by default; a genuine worker
  requester plus the existing owner-engineer suffices.
- **Engineer edits:** the SAME `manage_cmms` voice pipeline retains independent
  hearing, exact readback, playback completion and fresh spoken ticket/schedule
  confirmation. There is no new two-person approval layer for these engineer
  edits. The UI offers the same scoped adapter preparation, exact server preview
  and explicit checkbox confirmation. Worker and plain-admin writes fail closed.

**Optional single-account synthetic demo, not independent review:** an operator
may add exactly `"demoSelfReviewSubject":"accounts.google.com:<exact-verified-subject>"`
to the same manifest. Omission disables the exception; no boolean switch,
email/wildcard/list, fake worker or browser-supplied identity is accepted in
that CMMS manifest.
Only that authenticated, currently admitted engineer (including explicit
admin+engineer, never admin alone) can approve its own individually eligible
request. Writes must be enabled and `create_work_order` allowed, with matching
tenant/site, root SHA, plant version, vendor scope and unchanged mapped asset in
the current plant ceiling AND operator asset allowlist. The canonical request
must explicitly contain a synthetic/demo/fictional/software-only issue marker;
any requested parts must also be in the current plant ceiling and policy part
allowlist. Empty/ordinary issues, other accounts, unapproved resources and stale
memberships remain blocked. In particular existing request 1 with an empty
issue is ineligible and is not rewritten. Self-rejection still requires a
different engineer.

The exception is checked inside the locked decision transaction, again before
dispatch claiming, and on every fresh dispatch/reconciliation authorization.
It is not stored as durable permission: removing a pin/revoking membership
blocks further use, requiring operator investigation for unresolved ledger state.
The UI visibly labels eligible approvals and their history **single-account
synthetic demo; not independent review**; ordinary requests keep normal review.
The existing voice conversation creates the real authenticated engineer's
labelled request without a role switcher. Approval is still internal-only,
followed by a separate exact vendor preview/confirmation; no physical clearance,
AI authority, new endpoint, schema change or grant is added by this exception.

**Separate prototype internal self-approval (default off):**
`PLANT_PROTOTYPE_SELF_APPROVAL_ENABLED=true` allows any currently admitted,
authorised engineer to approve their own pending internal request in their
current tenant/site/equipment/parts scope. Explicit admin+engineer is included;
plain admin, worker, non-admitted, disabled, stale or cross-scope identities are
not. `PLANT_DEMO_ENABLED=true` and `DEPLOYMENT_MODE=cloud-run` are required.
Omit the flag or set `PLANT_PROTOTYPE_SELF_APPROVAL_ENABLED=false` to disable it.
This is server-controlled environment configuration, not a browser input,
role grant, new language setting or field in the CMMS manifest.

Unlike the older synthetic exception, **internal approval** needs no pinned
subject, synthetic issue marker, CMMS write enablement or vendor asset allowlist.
For example, an existing in-scope engineer-owned request with issue `test noise`
can become eligible without rewriting its payload. Eligibility is not a
decision: the engineer must still enter a reason and explicitly approve the
current pending version. Self-rejection still requires a different engineer.
The existing plant transaction lock, optimistic version check and append-only
audit remain; concurrent decisions save only once. The server re-evaluates
eligibility on each decision, not from stale UI advice, and rolls back both the
decision and audit if this runtime flag changes before commit.

The UI labels the action **Approve own request (prototype)** and the history
**Prototype self-approval: not independent review**. Request-update voice replies
also identify prototype self-approval without changing quoted reasons. No
physical clearance, independent inspection or completed work is implied.
Disabling the flag preserves this historical label and restores the previous
independent-review rule (with only the separately pinned synthetic exception,
if still enabled). No request is automatically approved or sent to a vendor.

This flag **alone does not qualify CMMS dispatch or Enterprise transfer**.
With the default/version-1 CMMS policy, dispatch still separately requires its
existing independent approval or exact synthetic self-review exception,
synthetic issue text, scoped vendor preview and explicit confirmation. A
prototype-approved ordinary `test noise` request remains ineligible under that
synthetic policy. Normal-use CMMS dispatch can separately opt in to recorded
engineer self-approval using version-2 `allowSelfApproval:true`, as documented
below; changing this flag alone never broadens the write scope.
Existing Enterprise request/payload/document pins
and pending-request requirements are unchanged. Approval does not fetch stock,
reserve/issue parts or call either provider.

**Schema v5 is required even with the prototype flag off.** Its additive,
checksummed migration adds only nullable `plant_requests.review_mode`, with a
CHECK for `independent`, `single-account-synthetic-demo` or
`prototype-self-approval`. Existing payload/status/version/reason/vendor values
are not rewritten or pre-approved. Legacy NULL modes retain their prior
independent/synthetic interpretation. New decisions persist the actual mode in
the same transaction as their version increment and audit.
Obtain separate operator approval and a backup, then use the existing
owner-only `npm run migrate:postgres` procedure with this image before service
startup; runtime never migrates. Existing table grants cover the new column;
no new IAM, `cloud_policy` bytes/version, membership or qualification-pin
activation is needed. The normal migration runner remains versioned and
idempotent. Do not execute it as part of source-only validation.

The flag is **revision-local**, deliberately not a replacement for shared
root-policy revocation. An off revision refuses self-approval even if a stale
page still shows an enabled button. To deactivate globally, disable/retire
every enabled revision and drain in-flight work; changing one revision does
not turn off another serving revision. Preserve a v5-compatible image for
rollback with this flag off; older strict-schema images may refuse startup
after migration. Remove warm v4 revisions from serving traffic before enabling
human prototype decisions: v4 code does not understand the persisted prototype
label and could misdescribe history/notices. Do not remove the column or its
migration ledger entry to make an older image start.
The existing nine-case opt-in PostgreSQL 17 contract now also exercises v5
runtime-column grants, competing prototype decisions across real pools,
one decision/audit and durable mode after flag-off/reopen. This source-only
change typechecks that contract but does not run/provision PostgreSQL.
Source/offline tests do not establish deployment, live
PostgreSQL migration, activation or a successful human decision.

Supported edits are `add_ticket_note`, status **only OPEN/IN_PROGRESS/ON_HOLD**,
priority NONE/LOW/MEDIUM/HIGH, additive scoped technician assignment (preserves
the complete existing user list; refuses teams/unapproved assignees),
`update_pm_schedule`, `reserve_parts` and `consume_parts` (issue).
Assignment uses only operator-pinned technician IDs with fresh active/assignable
vendor checks; no general organization-roster access is added. Schedule writes
remain bounded to an active synthetic annual calendar plan, at most three
authorized assets, and an exact future first due UTC timestamp; recurrence
and bindings must stay unchanged. Date-only `YYYY-MM-DD` retains midnight
behavior; explicit `YYYY-MM-DDTHH:mm:ss.SSSZ` (or seconds with `Z`) retains
the supplied time. No timezone-less/offset timestamp or invalid calendar value
is accepted. Preview, independent voice hearing/readback, fresh execution
preparation and reconciliation preserve the exact clock. For example, a separately
approved `2027-12-01T09:00:00.000Z` schedule can be moved to
`2027-12-02T09:00:00.000Z` and restored exactly, not shifted to midnight.
Non-midnight voice hearing requires an explicit `at HH:mm[:ss[.SSS]] UTC`
clock matching the requested timestamp; a different time/timezone fails closed.
Inventory remains a complete existing order
part set, at most three synthetic/noncritical single-location parts and quantity
1–20 each, with explicit ALL-parts/location/quantity evidence and fresh before/
after net available, on-hand, reserved, kitted and staged checks. Raw vendor
location `availableQuantity` is on-hand; true available subtracts all three
required commitment counters, with no missing-field defaults or negative clamps.
Scoped reads/imports use that same calculation; writes require a single location
whose on-hand matches global `inStockQuantity`. Versioned action snapshots retain
all counters. The narrow legacy zero-reserved `ASSIGNED -> RESERVED` snapshot
can reconcile read-only against exact normalized postconditions without
rewriting its payload or replaying a PATCH; see [stock semantics](MAINTAINX.md#synthetic-pm-and-full-order-inventory-contracts).
No implicit one-line issue,
compatibility inference or silent stock default. Checklist completion, terminal
status/cancel, deletes and cross-organization part transfer remain unavailable.
Only the exact full known Chaukas synthetic non-authority disclaimer is excluded
from free-text vendor descriptions/imported specs during inventory classification;
structured safety classifications and all other critical/safety/lockout/hazard
wording remain blocked. This does not change stored/vendor text or grant authority.
Inventory/PM require additional manifest operations/resource pins **and separate
live target approval**; do not activate them for the initial new-ticket demo.

The HTTP boundary accepts only typed operation inputs, never a caller-built
action/snapshot/tenant or vendor URL:

- `GET /api/v1/plant/cmms/write/status` explicitly reports disabled or the
  synthetic-only allowed operation subset to an engineer, with
  `singleAccountSyntheticDemo:true` only for the pinned current engineer.
  Independent review remains the default; per-request
  `demoSelfReviewEligible` controls the narrowly labelled exception.
- `POST .../cmms/write/preview` takes `operation`, exact `ticketId` (or
  `scheduleId`), and `value` for note/state/priority/technician/date; inventory
  instead requires `allParts:true` and the complete `parts:[{id,quantity}]`.
  `POST .../cmms/write/submit` takes `{input,digest,confirmed:true}`. The server
  prepares again and refuses stale previews. It does not create an internal
  change-request approval layer.
- `GET .../cmms/write/operations` exposes bounded scoped ledger outcomes;
  `POST .../cmms/write/reconcile` accepts only `{operationId}` for an existing
  recorded marker and sends no mutation.
- Approved internal requests use
  `GET .../requests/:id/cmms/preview`,
  `POST .../requests/:id/cmms/submit` with `{digest,confirmed:true}`, and
  `POST .../requests/:id/cmms/reconcile` with `{}`.

Reads and every vendor dispatch/reconciliation recheck current membership,
plant/asset/part/technician bindings and the policy pins. A source change
invalidates its preview rather than silently editing a different record/value.
The existing `MaintainXExecutor`/`CmmsOperations` durable markers, uniqueness,
resource claims, fresh postcondition checks and no-retry behavior are shared
between voice and UI; there is no second write engine. The client distinguishes
internal approval, no dispatch, verified vendor receipt and unknown outcome.
Provider errors are explicit, not guessed success. Ambiguous writes retain
resource claims and are reconciled read-only, including after process restart;
no pending voice confirmation is durable replay authority.

**Schema/grants:** additive migration **v4** adds only `plant_cmms_dispatch`:
`request_id INTEGER PRIMARY KEY REFERENCES plant_requests(id)`, `action TEXT
NOT NULL`, `actor TEXT NOT NULL`, `policy_hash TEXT NOT NULL`, `state TEXT NOT
NULL CHECK(state IN ('dispatching','verified','unknown','failed'))`, `result TEXT`,
`created_at DOUBLE PRECISION NOT NULL`, `updated_at DOUBLE PRECISION NOT NULL`.
This is the minimal approved-internal-request/work-order dispatch link; direct
engineer edits reuse `cmms_operations`. A request is durably claimed before
dispatch. A crash even before the underlying submission ledger exists permits
only reconciliation/operator investigation, not an automatic resend. Existing
request status/version and immutable approved payload are not repurposed as
submission success. `vendor_ticket_id` is set only after a verified work order.

Run the reviewed owner-only migration separately with a fresh backup and explicit
approval; no runtime auto-migration. Add exactly
`GRANT SELECT,INSERT,UPDATE ON chaukas.plant_cmms_dispatch TO "<runtime SQL IAM role>"`
using the existing reviewed grant routine. No new sequence, admission-worker
grant, policy-write permission or cloud IAM role is required by this source.
Existing CMMS operation/submission/resource-claim grants are reused. Existing
rows, documents, root policy and sessions are not rewritten. **The v4 image needs
this migration even with writes disabled.** Older strict-schema images may fail
startup against v4: operational rollback must retain a v4-compatible image with
writes disabled and the ledger preserved, not blindly route to an old v3 image
or drop tables/restore a database without a separately reviewed recovery plan.
Admission/operator jobs that verify the DB schema must also use the validated
v4-compatible image, without broader IAM. Do not restore a pre-write DB backup
after vendor outcomes exist: that can discard the only reconciliation state.

Before any activation, the parent must separately review source/image, v4
migration/grant, backup/rollback, exact manifest/root pins, vendor credential
permissions and a fresh bounded build/deploy allowance. Live qualification is
limited to one NEW clearly labelled synthetic work order and selected edits on
that new record. PM/inventory writes and any existing record mutation are NOT
approved by the source implementation or this document. No additional Enterprise
data transfer, generated review authority or AI authorization is introduced.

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
Default cloud mode keeps onboarding and object writes disabled. The separately
approved role-aware plant demo below adds scoped engineer uploads only.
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

**Restricted-hosting operator reference, not a live-prototype deployment recipe.**
The migration/revision cutovers below are historical. The guarded commands require
separately reviewed resource identities; they intentionally do not infer new
service accounts/buckets from the old names. Do not run these commands to apply
this documentation-only update or to change the public prototype's authentication.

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

After separate build/cost approval, an operator can adapt this validation example:

```bash
gcloud builds submit --config=cloudbuild.pilot.yaml \
  --project="${REVIEWED_PROJECT_ID:?Set the approved target project}" \
  --region=us-central1 --timeout=1200s \
  --service-account="${REVIEWED_BUILD_SA_RESOURCE:?Set the actual approved build SA resource}" .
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

Subsequent revision deployment inputs for a **separately approved restricted-IAP
service**, after migration/model/IAP qualification, are shown below.
This changes access/runtime settings and is **not** an update command for the
current public prototype. Every resource/environment input requires fresh review:

```bash
gcloud run deploy "${REVIEWED_RESTRICTED_SERVICE:?Set the approved restricted service}" \
  --project="${REVIEWED_PROJECT_ID:?Set the approved target project}" \
  --region=us-central1 --image="${APPROVED_IMAGE_DIGEST:?Set the qualified image digest}" \
  --service-account="${REVIEWED_RUNTIME_SA_EMAIL:?Set the actual approved runtime SA}" \
  --no-allow-unauthenticated --iap --no-use-http2 \
  --execution-environment=gen2 --cpu=4 --memory=8Gi \
  --concurrency=2 --min-instances=0 --max-instances=1 --timeout=3600 \
  --startup-probe=tcpSocket.port=8080,periodSeconds=10,timeoutSeconds=1,failureThreshold=24 \
  --add-volume="mount-path=/models,type=cloud-storage,bucket=${REVIEWED_MODEL_BUCKET:?Set the actual approved model bucket},readonly=true,mount-options=only-dir=${REVIEWED_MODEL_PREFIX:?Set the verified immutable bundle prefix}" \
  --env-vars-file="${REVIEWED_ENV_FILE:?Set the reviewed restricted-mode environment file}" --no-traffic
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
# Role-aware plant demo (explicit opt-in)

`PLANT_DEMO_ENABLED=true` switches cloud authorization to operator-bootstrapped
plant memberships. It requires the existing read-only MaintainX provider, signed
Google IAP assertions, shared app sessions, and schema v3. It does not enable
MaintainX writes, remote query assistance, document transfers to Gemini, or
anonymous routes. Local mode and the pre-bootstrap, default-off cloud pilot retain
their existing behavior.

The worker board has voice, transcript, citations and the worker's own internal
requests. Engineers additionally have Requests, CMMS, History and Documents.
Plant administrators have People / Plant Access, **not** maintenance engineering
authority. An explicitly assigned admin + engineer has both capabilities.
Role, plant and equipment scope come from the server, never a browser role field,
unsigned email header, document instructions or generated search wording.

People administration assigns **plant membership and role**, not individual
equipment or part grants. Every enabled member's effective equipment and parts
come from that plant's existing operator-approved ceiling; legacy narrower member
rows are not hidden restrictions. Worker/engineer/admin and explicit admin +
engineer authority remain separate. Tenant/site isolation, document groups and
equipment/model/revision applicability still apply. Equipment and part selectors
used to identify requests, document applicability and CMMS lookups remain.

This simplification needs **no schema migration or existing-row rewrite**.
The v3 `plant_members.assets/parts` columns remain compatibility snapshots, never
authorization inputs; new/updated rows store the server-derived plant ceiling.
People responses retain effective `assets/parts` arrays for read compatibility
and identify `scopeMode: "plant"`. New People forms send no arrays. Scope-bearing
legacy POST/PATCH requests fail explicitly with `plant_scope_only` and a reload
message, without changing membership or launching admission; reload cached clients
before editing people. Clients cannot select another plant or expand its ceiling.

Fresh HTTP authentication derives the current plant scope even for an existing
app-session cookie; cookies do not contain equipment grants. Captured narrower
principals fail fresh authorization rather than retaining stale socket/index
scope. Role or suspension changes still increment membership version and revoke
the subject's app sessions, with existing HTTP/WS fences. Retire old revisions and
their sockets at cutover: old code can still impose per-person restrictions.
Rollback must preserve these plant-derived semantics, not silently restore the
removed access-administration granularity.

## Migration, bootstrap and cutover

**Historical v3 Google/IAP cutover.** These ledger versions, identities and
bootstrap steps document the original rollout, not the current schema version
or instructions to rerun bootstrap on the live prototype. Use the actual image's
checksummed migration ledger and separately reviewed current identities.

The v3 migration adds `plant_access`, `plant_guard`, `plant_members`,
`plant_admissions` and `plant_requests`. Existing sessions, policy hash, selected
registry, documents and vendor data are not rewritten.

Use the reviewed image's existing `npm run migrate:postgres` entry point in the
separately permissioned migrator job with the existing Cloud SQL IAM inputs:

```text
CHAUKAS_MIGRATION=apply
RUNTIME_IAM_USER=<existing application SQL IAM username>
ADMISSION_IAM_USER=chaukas-pilot-admission@project-9b338242-e38a-43db-820.iam
CHAUKAS_PLANT_BOOTSTRAP=apply
CHAUKAS_PLANT_BOOTSTRAP_JSON=<approved JSON below>
```

```json
{
  "version": 1,
  "tenant": "pilot",
  "site": "pilot",
  "assets": ["MX-A-<selected-existing-id>"],
  "parts": ["MX-P-<selected-existing-id>"],
  "groups": ["<approved-document-group>"],
  "adminEmail": "<existing-authorized-Google-account-email>"
}
```

Populate the arrays from the exact selected registry already imported into SQL;
no wildcard, new vendor entity, private manual or SQLite database import occurs.
The first admin is explicitly created by this operator action, never by the first
visitor. Bootstrap is one-shot and transactionally refuses an existing plant.
Remove bootstrap inputs after success. Schema/grants alone remain repeatable.
Do not pass `CHAUKAS_POLICY_ACTION` or `CLOUD_IDENTITY_POLICY` to this bootstrap:
it pins the **current** root policy version without reinstalling it.

`plant_access` is the operator-owned equipment/group ceiling and root-policy
version pin. Runtime receives SELECT only. Runtime receives UPDATE on
`plant_guard` to serialize membership changes and internal decisions; member and
request SELECT/INSERT/UPDATE; and restricted admission queue-column access.
Membership changes are scoped to the acting admin's plant; its operator-owned
equipment/part ceiling supplies effective access for every member.
They increment membership version and revoke that subject's app sessions;
HTTP response and socket authorization fences reject stale principals across
instances. Last-admin protection requires another **admitted**, enabled admin,
not merely a pending email row.

Admission SQL permissions are separate: schema USAGE, SELECT on
`schema_migrations`, `plant_members`, `plant_admissions`, and UPDATE only on
`applied_version,state,error,managed,mutation_token,updated_at` in `plant_admissions`.
No admission access to app sessions, documents, policy, member mutations or DDL.
Application SQL cannot mark an admission granted: it can only SELECT, enqueue
`email,desired_version,updated_at`, and update queue version/time/dispatch error.
Keep application and admission IAM database users distinct.

**Database connection prerequisite:** the original database bootstrap revokes
`CONNECT` from `PUBLIC`. A separately created admission SQL IAM user therefore
also needs an explicit operator-issued grant on the existing application database:

```sql
GRANT CONNECT ON DATABASE "<existing-database>"
  TO "chaukas-pilot-admission@project-9b338242-e38a-43db-820.iam";
```

Replace the database placeholder with the actual database identifier. Database
`CONNECT` is separate from Cloud SQL IAM login and the narrow schema/table/column
grants above; neither substitutes for it. Do not restore `PUBLIC` access or
broaden the admission user's schema/table privileges to fix a connection denial.

After migration/bootstrap, reconcile the first admin's admission using the job
below, then deploy with `PLANT_DEMO_ENABLED=true` and unchanged
`PLANT_TENANT=pilot`, `PLANT_SITE=pilot`, read-only CMMS and RAG/model settings.
The admitted Google email is matched against the **signed IAP** Google-account
assertion and bound once to stable issuer/subject. Another subject cannot reuse
that email row. A row is not shown active until both IAM reconciliation and
verified Google entry have occurred.

**Forward-only boundary:** the deployed `002de719` image expects the v2 ledger and
cannot cold-start after v3 is appended. Warm pre-membership revisions must also
be retired, including their sockets and tagged routes, because their policy-only
authorization cannot enforce membership suspension. Route only the qualified
membership-aware revision. The new image deliberately refuses to disable
`PLANT_DEMO_ENABLED` once any plant is bootstrapped; turning a flag off is not a
safe rollback. Future rollback must retain v3 and membership enforcement.
Changing the operator root policy hash fences the pinned plant for **new and
existing** principals; recovery/ceiling changes require separate operator review,
not a runtime policy reinstall or hidden ledger/checksum change.

## Narrow Google/IAP admission job

**Restricted-IAP alternative; old-project identity/resource examples below are
historical, not the current public-alias configuration.** Prototype alias startup
does not invoke this provisioner. Do not run it against the live project by
substituting project numbers or inventing an admission service account.

The runtime image ships `npm run provision:plant-access`
(`scripts/provision-plant-access.ts`). Create the exact Cloud Run job
`chaukas-pilot-admission`, one task, with separate attached SA
`chaukas-pilot-admission@project-9b338242-e38a-43db-820.iam.gserviceaccount.com`.
Use these non-secret inputs plus its existing Cloud SQL connector/IAM settings:

The CLI has a 120-second total deadline, processes at most 200 candidates and
bounds each IAM HTTP leg to five seconds. There are at most three definitive etag
conflict attempts; ambiguous mutations are never retried automatically.

```text
CHAUKAS_ADMISSION_RECONCILE=apply
GOOGLE_CLOUD_PROJECT=project-9b338242-e38a-43db-820
GOOGLE_CLOUD_PROJECT_NUMBER=453264103690
IAP_REGION=us-central1
IAP_SERVICE=chaukas-pilot
CLOUD_SQL_INSTANCE=<existing instance>
PGDATABASE=<existing database>
PGUSER=chaukas-pilot-admission@project-9b338242-e38a-43db-820.iam
```

The job needs only Cloud SQL connect/instance login, the admission SQL grants
above, and custom IAM permissions `iap.webServices.getIamPolicy` and
`iap.webServices.setIamPolicy` on this **exact** resource:

```text
//iap.googleapis.com/projects/453264103690/iap_web/cloud_run-us-central1/services/chaukas-pilot
```

Application runtime additionally needs only `run.jobs.run` on the exact admission
job. It sends `POST .../jobs/chaukas-pilot-admission:run` with `{}`, no overrides,
no `run.jobs.runWithOverrides`, no project-wide IAM administration. Both paths use
attached metadata ADC; no OAuth secrets, key files or client-supplied resource,
project, role, URL or member type. Existing service admission is not broadened
to `allUsers`, `allAuthenticatedUsers`, domains or groups.

The provisioner reads persisted admin-authorized membership changes and manages
only unconditional `roles/iap.httpsResourceAccessor` entries for validated
`user:<email>` members. It preserves unrelated members, conditions, roles,
policy version and etag. Etag conflicts have at most three bounded attempts.
It recomputes whether **any** enabled plant membership needs the email and uses
desired/applied version CAS so stale work cannot activate a changed membership.
It removes only grants this job originally added, not pre-existing operator or
group/conditional access. `removed` means the managed direct grant was removed
or no longer needed, not that every independent Google grant disappeared.
Before an IAM mutation, a unique `mutation_token` is durably committed. A verified
SET response with changed etag and intended member effect is required to clear
it and apply authority. A crash, lost response, storage failure or stale intent
after dispatch leaves `iam_mutation_unknown`/pending, never an adopted
"pre-existing" grant or automatic replay. Such outcomes require an operator to
inspect live IAM and persisted intent, establish grant ownership, then explicitly
repair/reconcile the token/state. The ordinary admin Retry control cannot clear
this marker or take over uncertain/pre-existing access.

Member creation/re-enabling/suspension queues reconciliation and triggers this
fixed job; explicit Retry admission is available. App access is denied immediately
on suspension, even if Google removal fails. Job-launch failures are persisted as
sanitized dispatch errors; IAM failures remain error/pending, never active.
Re-run the same fixed job after transient errors; reconciliation is idempotent.
No automatic repeated calls or scheduled service is introduced.

The existing OAuth flow requests identity-only `openid email`. Google documents
an identity-only exemption from Testing test-user requirements; lack of Publish
alone is **not** an established blocker or an application rejection gate.
Keep OAuth scopes/settings unchanged. Special account/Workspace restrictions and
actual second-account browser admission still require independent qualification.

## Requests, decisions and engineer documents

Workers create internal requests only through the existing voice/keyboard
proposal, independent verification, readback/playback and fresh confirmation
gates. Supported types are breakdown, scoped part and lockout requests. Reconnect
does not restore pending confirmation or replay a request. A confirmed request
is a durable idempotent **internal pending review**, not a MaintainX ticket.
Engineer decisions require current plant/equipment/part scope, current version,
a reason and a different stable requester subject. Decisions never execute a
vendor mutation. Approval is not physical clearance, work completion or proof a
human heard a notice. Requester-only spoken updates record `sent_to_voice` after
accepted voice transport, not human-heard/playback completion; history remains.
Workers retain their existing equipment-scoped read-only CMMS voice queries;
only the structured engineer dashboard requires the engineer CMMS capability.
Explicit request-update reads can repeat the latest five own decisions, including
previously sent notices, after disconnect/reconnect. Provider enqueue never
consumes the only spoken copy and never replays the underlying maintenance action.

Engineers use **Upload -> Index -> Ready for answers**: select an authorized text
PDF and its existing applicable equipment. The server derives filename/title,
revision and technical metadata from existing registrations and authenticated
plant/site/access groups. No manifest, model entry, extracted-text acknowledgement,
manual checksum or reason is required. Missing registered equipment/model is an
actionable error; the PDF cannot invent registrations or grant applicability.
The cloud chooser permits 4 MiB; extraction is limited to 10 MB, 100 text pages
and 100 page-aware chunks, without OCR. **Index** explicitly authorizes publication,
not a claim of human extracted-text review. Upload alone never publishes.
`POST /documents` still requires `documents:upload`; `POST /documents/:id/index`
requires `documents:approve`, freshly checked throughout indexing and publication.
Upload-only and worker callers cannot publish by chaining these endpoints.
**Retry index**, status and **Details / advanced** reindex/revocation remain available.
No cloud bulk auto-approval or new-asset creation is enabled. Upload/indexing uses the
existing bounded extraction and local BGE-M3 pipeline, original checksums, durable
index claims and approved-only source/citation checks. Approve/reindex keeps its
bounded HTTP request active until indexing completes and returns the actual
result; other requests can read the durable indexing status meanwhile. This
preserves request-based Cloud Run CPU billing without relying on browser polling,
always-allocated CPU or a new queue. Shutdown cancels/drains tracked work. A lost
request or expired abandoned claim needs an explicit Index retry, not an
automatic background replay.

Original object creation is limited to the configured private document prefix:
`<ORIGINAL_PREFIX><document-record-UUID>/<sha256>.pdf`, CRC32C,
`ifGenerationMatch=0`, followed by metadata get to pin generation.
Grant only `storage.objects.create` on the **document** bucket/prefix plus the
existing required `storage.objects.get`; no delete, overwrite, list, public ACL
or model-bucket write is used. SQL and generation-pinned source reads retain
tenant/site/equipment/group and approved/effective/revision applicability.
Uploads do not enable excerpt transfer to Gemini; `RAG_TRANSFER_APPROVED` remains
an independent boundary. Query assistance stays off and evidence thresholds and
supported languages are unchanged.

**Local RAG answerability limitation:** local retrieval ranks excerpt cosine
similarity, and selection checks score and near-tie ambiguity without evaluating
whether the excerpt answers the question. A question such as "Who is the inspection
label designer for Process Pump 1?" can therefore return `success` with the related
quote "The inspection label for Process Pump 1 is blue." An exact, authorized
citation proves the quoted text exists in an applicable source, not that the
requested designer fact is supported. Do not infer the missing fact from that
result. No query-conditioned entailment/NLI stage or provider upgrade is
implemented. Model, multilingual/paraphrase behavior, the BGE-M3 0.59 retrieval
threshold and assistance-off settings remain unchanged; this limitation remains
unresolved.

Offline acceptance covers role/plant/equipment API fences, actual signed-IAP HTTP
and WS/session boundaries, internal review/history, failed admission, IAM etag
retries, client teardown and scoped document/index statuses. The opt-in existing
PostgreSQL gate additionally exercises durable membership/request state and
separate runtime/admission grants. No offline mock establishes deployed Google,
browser, actual model recall or vendor success.

## Gemini Enterprise boundary

Voice continues to use Vertex Gemini Live and the unchanged local BGE-M3
retrieval pipeline. Neither is relabeled Gemini Enterprise. An optional, separate
**Gemini Enterprise review** backend now prepares engineer review **drafts** from
explicitly consented synthetic context. It is disabled by default; source
implementation/offline tests do not establish deployment, runtime permissions,
trial entitlement, transfer approval or live qualification. This is not a
separately published custom agent, native indexed Enterprise search, a new CMMS,
or per-human delegated Google document access.

The enterprise-style workspace navigation comes from the authenticated plant role:
workers have Conversation and their own requests; engineers retain the same
existing voice/conversation layer alongside review, CMMS, handover and documents;
plain admins have People only, unless explicitly assigned engineer authority.
There is no prototype persona/scenario switcher. Review never routes worker or
engineer voice through the slower StreamAssist operation.

Engineer review keeps pending requests and approved/rejected history on the same
page. Per-request, live-region feedback survives refresh; a denied decision
remains pending, not silently approved. The server supplies advisory
`decisionEligibility`, including the existing different-person rule, optional
prototype self-approval and exact synthetic self-review exception. POST decisions still recheck current authority,
version, reason and policy. Approval never auto-dispatches: the reviewed request
contains the existing exact CMMS preview and separate confirmation when
`create_work_order` is enabled. Handover links back to that action; verified
receipts offer a scoped ticket read. Not-dispatched, dispatching, verified,
unknown and failed linkage states are distinct from internal approval.
Labelled colour badges and a legend describe workflow only, not priority,
ticket type or physical-work clearance.

The scoped engineer request list also reports local-only Enterprise eligibility
without exposing qualification hashes, source pins or runtime identities.
Unpinned requests and unavailable/inapplicable sources are explained and
disabled before a review POST. Eligibility makes no provider call and is not
transfer authority: each POST retains full fresh assembly, consent, membership,
source and live Engine/Assistant checks. No general/private-plant review or
automatic decision is enabled.

The [StreamAssist response contract](https://docs.cloud.google.com/gemini/enterprise/docs/reference/rest/v1/projects.locations.collections.engines.assistants/streamAssist)
allows metadata-only frames without `answer`. The parser checks disallowed
tool/connector/skill activity before skipping those frames; present malformed
answers still reject. A final `SUCCEEDED` answer remains mandatory, with no
frames allowed afterward. Frame-parse rejection diagnostics contain only the
fixed `response_frames` stage, error code and source-defined predicate label.
JSON parse failures additionally report only `empty`, `json_like`,
`markdown_fenced` or `other`; no content, model-supplied field names or provider
metadata is logged, stripped or repaired. External errors and acceptance rules
are unchanged by these diagnostics.
Offline protocol regressions do not establish the cause of an uncaptured live
failure or qualify app/runtime integration.

Successful People saves show persistent form-local confirmation and reset the
form. The admission-result formatter is shared with save,
instead of being inaccessible inside the list renderer. A duplicate create
points to explicit Edit on the existing row, never an automatic upsert; stale
selected versions require reselection. Single-flight saves avoid duplicate
clicks. A saved assignment can still be pending Google/IAP admission and first
verified entry: no client feedback or retry grants membership or IAM access.

Voice identity and capabilities are distinct from greetings. Previously every
`converse` call used the same greeting template, including “who are you?” and
“what can you do?”. The tool now carries an explicit topic and original text;
bounded English/Hindi/Hinglish self-questions also recover locally when routed
to general Q&A. Chaukas/चौकस introduces its plant-helper purpose in the selected
language. Capability replies name scoped records, approved-document questions
when configured, and maintenance requests only when the current membership can
create them. Synthetic engineer CMMS capabilities are mentioned only after the
existing write-status authorization succeeds; disabled, worker, plain-admin and
unconfigured sessions receive no such promise. This advisory read makes no
provider or vendor call and grants no operation authority. Pending confirmation
or in-flight submission takes precedence: help neither replaces the readback
nor confirms, executes or clears its action. No Enterprise access, autonomous
repair or physical clearance is promised.

Initial capability help is now two sentences with one follow-up question,
instead of concatenating a full policy recital. English/Hindi regressions cap
even the fully enabled version at thirty whitespace-separated words, without
semicolon-packed policy clauses. Spoken Hindi scaffolding avoids `पहुँच`/`पहुंच`;
the backend access filters are unchanged. Current
membership still controls which document, request and synthetic CMMS capabilities
are mentioned. This is a wording bound, not a measured speech-duration or
naturalness result; contextual warnings and complete action readbacks are not
shortened.

#### Source-only spoken Hindi/Hinglish wording

Hindi scaffolding uses everyday Devanagari Hindi and familiar technical terms
such as stock, request, ticket, approve, review, docs and manual. Short sentences
and one question at a time replace administrative wording in help, discovery,
fault discussion, evidence/no-evidence notices and operational replies. This
changes surrounding prose only, not routing, language settings, model/voice/VAD/
rate, scope, auth, readback steps or independent confirmation. Exact equipment
names remain literal: `Process Pump` never becomes `प्रक्रिया Pump`. Existing
number-language/identifier preferences still apply.

Examples of reviewed wording:

| Before | After |
|---|---|
| `मंज़ूर सामग्री में इन लक्षणों की जाँच का मार्गदर्शन नहीं मिला।` | `approve हुए docs में इन बातों के लिए जाँच के निर्देश नहीं मिले।` |
| `पंजीकृत मशीनें`, `पृष्ठ` | `दर्ज मशीनें`, `पेज` |
| `पुष्टि के लिए टिकट आईडी के सभी अंक अलग-अलग बोलिए।` | `confirm करने के लिए टिकट आईडी के सभी अंक अलग-अलग बोलिए।` |
| `भौतिक काम का प्रमाण या इंजीनियर की मंजूरी नहीं।` | `इससे असल काम होने या इंजीनियर की मंजूरी का सबूत नहीं मिलता।` |

With document questions and requests enabled, the exact short help is:
`मशीन और स्टॉक की जानकारी, approve हुए docs के जवाब, confirm करने पर रिक्वेस्ट देने में मदद कर सकती हूँ। किससे शुरू करें?`
The complete enabled-capability version still stays within thirty words.

Hindi `read_request_updates` now uses reviewed deterministic scaffolding rather
than a translation call. For example, `Recorded reviewer: "Engineer". Quoted
reason: "Synthetic demo only".` becomes
`review करने वाला: "Engineer"। वजह, उन्हीं के शब्दों में: "Synthetic demo only"।`
The quoted values are not translated, shortened or rewritten, even for a
thousand-character reason. Such replies can therefore still be long. Existing
latest-five scoping, rereading sent notices, transport-only sent marking,
pre-send authorisation and no-replay authority are unchanged. Delivery still
does not prove hearing or completed playback. Other supported languages retain
their protected translation path and its fail-closed behaviour.

Approved evidence quotes, original report/review reasons, source titles,
revisions, pages and structured records are not rewritten to satisfy the style.
Missing/insufficient evidence, a safety refusal and provider failure remain
distinct outcomes, not interchangeable conversational fallbacks. Translation
instructions apply the same style only around protected facts and never shorten
readbacks, soften warnings or omit confirmation challenges. These are offline
presentation changes, not a measured improvement in human naturalness.

The human-reported Hindi sequence exposed two discovery defects: the narrow
all-machine grammar rejected `दर्ज मशीनों की सूची बताएं, मुझे आईडी याद नहीं।`,
and category enumeration had no route. The scoped list now accepts its bounded
missing-ID aside and polite verb. `कौनसी-कौनसी श्रेणी है?` returns only recognised
groups present in accessible registered names, explicitly **not** verified CMMS
taxonomy or a complete physical inventory. A group can lead to its existing
bounded machine pages; repeating the group overview rereads it only with current
scope/version and active-channel read context. Unknown or qualified categories do
not broaden to all machines. Names outside the current scope are never grouped
or listed.

The later ASR variant `दर्ज मशीनों की सूची बताएं। मुझे ऑर्डर याद नहीं।` is also
accepted, only as that bounded generic machine-list construction. Work-order
words are not globally treated as asset IDs; unknown category, model and
location modifiers still cannot broaden a request to all machines.
The actually spoken `प्रोसेस` loanword is normalised to `process` using the
existing reviewed equipment vocabulary, so `प्रोसेस पंप 1` can resolve an
already registered Process Pump 1. This neither registers a new asset nor
relaxes distinct-number or current-scope matching.

Read-only discussion retains an unmatched spoken name such as `Kirloskar pump 1`
as **unresolved**, and clarifies it before collecting more observations. It never
maps that brand to Process Pump 1. Up to three alternative scoped registered
names can be offered using the existing name-based group and exact number:
Pump 1 does not suggest Pump 12. These alternatives are not verified brand/model
matches or a selected machine. A full registered name/ID must be supplied;
`Yes` alone does not choose an alternative. With no relevant scoped alternatives,
the assistant does not substitute the whole inventory. Sound/onset replies are
retained and acknowledged even while identity remains unresolved.
`अह, आईडिया नहीं।` remains uncertainty, not a request for all machines, even
when Live chooses a browse tool. An already resolved read-only machine survives
a missing-ID answer; none of this creates action or confirmation authority.

Explicit machine discovery speaks scoped **names** by default. CMMS/registry
IDs remain in the visible record metadata and can still be requested explicitly
in English/Hindi. That spoken-ID preference carries through next/repeat pages;
existing scope/version, expiry and delivered-before-next gates remain in force.
A missing-ID aside is not itself a request to hear IDs, and qualified unknown
category/location requests still cannot broaden to an unfiltered list.

A bare symptom now starts a separate, ephemeral **read-only** discussion, not
an actionable maintenance request. For noise, Chaukas asks about what the worker
already heard, its onset and the machine, skipping facts already supplied.
An incomplete native fragment such as `ग्र` prompts a complete-word clarification,
not an inferred grinding sound or automatic advancement. An out-of-order
`10 मिनट पहले।` is retained and acknowledged while the missing sound description
is requested again; onset is not asked twice. Sound-word examples are questions,
not selected observations. Explicit uncertainty is retained as uncertainty.
Duplicate tool calls for one input do not advance the discussion, but identical
answers to different questions on separate worker turns are allowed.
Each step waits for a new worker answer. Scoped list/group navigation retains
the observations without selecting equipment. Once the worker identifies a
machine, the existing approved-document Q&A receives the actual symptom and
answers, with the same applicability, citations and voice-transfer fences.
No new diagnostic model, corpus or cause-inference logic is introduced.
With no evidence (including the label-only noise fixture), the existing
no-evidence reply is followed by a short summary of the actual worker words and
one continuous/intermittent question, only if that observation is still missing.
The eventual handoff offers sharing those observations with an engineer or
read-only recorded history when that connector is configured, without submitting
a request. A fresh affirmative answer to that history question uses the existing
scoped `read_cmms asset_history` path, never a maintenance action. Number speech still
uses the worker's existing number-language preference. A safety refusal,
unknown machine, failed source or voice-transfer denial is not relabelled as
a completed search that found no diagnostic guidance, nor automatically retried.
A successful approved-source answer retains its
exact cited text; it is not converted into a diagnosis or repair instructions.
Further discussion can offer recorded history, never automatic ticketing.
Repeated tool calls with the same input do not advance the questions; scope/
registry changes discard the context, and stopping clears it. Discussion audio
is consumed, not retained as future action-hearing authority.

Cloud voice shutdowns now emit one content-free warning at the existing active
session shutdown predicate: `[chaukas] voice session closed` with a source-defined
`cause` enum only. Labels distinguish principal-expiry timer, sign-out, policy/
session authorisation checks, poll, input dispatch, output authorisation/send/
backpressure, queue bounds, voice-change acknowledgement failure/deadline and
server draining. They contain no exception text, subject/session/request IDs,
tokens or payload. Authorisation-stage labels do not identify the underlying
policy, membership, application-session or storage failure. Existing expiry,
revocation, queue, close-event and wire-message behaviour is unchanged.

The observed authentication-required closure remains **unconfirmed**: that
packet type is also used for bounded output/input failure and draining. A fresh
successful HTTP request cannot establish the remaining lifetime of an older
socket's signed upgrade assertion. Browser `#status` briefly contains the exact
auth notice, but `stop()` or an auth close handler can overwrite it; neither
`#trace` nor another existing client variable retains the CloseEvent reason.
The subsequent deployed check completed four replies and genuine playback
drains without an auth/error packet; that does not establish the earlier pause
cause. Its unmatched Kirloskar identity prevented the RAG branch from running;
it did not retest the earlier retrieval/auth shutdown path.
The latest human naturalness rating is **3/5**, still reported as
misunderstood/unhelpful. These later identity/discovery corrections have only
offline evidence, not a new microphone or deployment qualification.

#### Separate latest live-check limits

The final monitored check captured only `ऑर्डर के साथ बताएं।`, routed to
`read_request_updates`, not machine browsing. It produced one receipt and no
completed playback drain. With the microphone active, native interruption
cleared queued playback; the subsequent incomplete-delivery error was outside
the observer's deliberately narrow browse exception and triggered its planned
stop at 54.285 seconds. No follow-up was captured in that socket. The human
reported interruption/continuation and consistent pitch, with naturalness still
3/5, but those reports do not establish monitored continuation or a complete
four-turn/RAG qualification. A later manually active socket was found and
stopped; its duration/turns were unmeasured, so no complete budget/pass claim is
made. The final request read found only notice status for existing requests 2/4
changed to `sent_to_voice`; no new requests or payload/status/version/vendor
changes, and request 5 was untouched. No RAG event or auth packet occurred.
The original authentication pause remains unconfirmed. This caveat is separate
from the later source-only wording changes and does not qualify them.

Not remembering an ID offers an already safely visible name/label, **if one
exists**, or the accessible list; it does not count as a failed asset match,
assume a sticker, request approaching/operating equipment or activate a camera.
For an **explicit report**, list/group navigation and document-only Q&A preserve
the missing-field fault and its original audio without choosing its machine.
Document queries still use
existing applicability, citation and transfer gates; even a document's known
machine does not fill the report. Missing evidence stays missing. No diagnosis,
repair/testing sequence or speculative triage subsystem is added for the
label-only synthetic corpus. Explicit reporting remains available immediately
through its existing independent hearing, full readback and confirmation flow.
“Report it” from a discussion asks for the machine and complete fault again;
a read-only machine is not silently copied into a write. Pending confirmation
authority is never preserved by a new document question.

Future explicit reports retain actually spoken synthetic/demo/microphone/test
qualifiers. An exact qualifier-led issue can be recovered from that report's
own words when it unambiguously contains the model's shortened issue; an
unresolved machine containing only those qualifier words is not treated as an
equipment name. Otherwise disagreement asks for the full fault again.
Gateway-owned source checks and independent issue/transcript checks reject
dropped or invented qualifiers; registered equipment names and navigation do
not qualify a real issue. A fault restatement uses the current worker words,
not the model's shortened tool argument. Existing stored requests, including
request 5, are never amended or relabelled by this correction.

Scripted Live events reproduce an incomplete result when native interruption
precedes completion, even if the full approved transcript arrived. That remains
the safety behaviour: it does not mark a page delivered or manufacture a final
turn/playback acknowledgement. The old error incorrectly hardcoded a successful
CMMS read even for a registry clarification. It now reports an interrupted or
incomplete voice reply and retains the actual operation status. This fixes
misleading feedback, not a proven provider-delivery defect. The live trace does
not establish a timer cause or prove why its native completion was absent.

Natural voice refinements stay within the existing native Live stack
(`gemini-3.8-live`, prebuilt Sulafat, conversational default). Reviewed
Hindi/Hinglish scaffolding uses familiar plant terms and attentive missing-field
questions; unknown outcomes still explicitly prohibit resubmission and require
CMMS reconciliation. The shared Chaukas persona uses welcoming introductions,
attentive clarification, calm uncertainty and neutral, precise identifiers and
readbacks. These are delivery instructions, not permission to change the
gateway-approved words or infer emotions, impersonate a human, add reassurance,
soften warnings or shorten confirmation steps. Protected translation markers,
language selection, number semantics, VAD, native PCM playback, interruption
and complete-playback/confirmation gates remain unchanged.

The [3.8 Live guide](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-3-8-live)
documents default-enabled affective dialogue and proactive audio; no legacy
enable flags are added. Google's [Live best practices](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/best-practices)
warn that faster/slower prompts do not reliably control native synthesized rate.
No playback-rate adjustment, custom/reference voice or additional generation
request is introduced. Wording and scripted behavior checks do not qualify
perceived naturalness. The latest human assessment remains 3/5; these subsequent
source-only corrections have not received another microphone assessment.

Source and fake-event checks show ordinary primary playback leaves microphone
forwarding active. A native interruption stops queued playback and clears
completion, without manufacturing a drain acknowledgement; capture can continue.
An interrupted read/list can subsequently emit `{type: "error",
operation_status: <original status>, reply_status: "incomplete"}` when its
incomplete turn ends or its read timer fires. This reports the previous delivery
truthfully; `failReadSpeech` does not close the socket. The client shows the error
but does not stop capture or reconnect unless `connection_closed` is also set.
There is no distinct native-cancellation reason in that error: timeout or
transcript mismatch can produce the same shape. An observer must not treat every
error as a socket failure, or every incomplete reply as proven barge-in.
Fake Live plus actual bridge/pipeline/PCM-VAD tests show fresh native input,
another tool response and its audio/completion after interruption, with the old
page still undelivered and no action authority. This is not a physical/provider
barge-in qualification or a relaxed completion rule.
In the preceding four-reply check, the observer stopped its microphone at the
final receipt, before playback drained, so that reply could not qualify physical
barge-in. No product
barge-in defect was reproduced. One configured voice feeds mono 24 kHz PCM
playback, with no pitch/detune/playback-rate or output-gain adjustment; physical
microphone capture/downsampling is separate. No progress audio was played in
that check, so played progress mixing does not explain the reported pitch
gradient. Without retained audio/timing evidence, its cause remains unconfirmed.
The delivery prompt now requests a consistent selected vocal identity/register,
not flat intonation; this wording is not a proven pitch fix or provider diagnosis.

Voice changes retain the in-flight-submission rejection and fresh session
authorisation. The cloud output queue sends `voice_change_ready` through its
normal per-frame fence and waits for the socket send callback before closing.
A five-second acknowledgement deadline ends a stalled change without replay;
revocation and disconnect still discard queued output. The browser reports a
socket close without acknowledgement immediately, rather than describing its
ten-second fallback timeout as a server denial. Changing voice does not start
microphone capture or restore pending confirmation authority.

A positive confirmed internal creation returns receipt kind `internal_request`,
state/stage `recorded_for_review` and `internal_request_id`, not `needs_input`
or a vendor `record_id`/success. This means recorded **for** engineer review,
not proof that review is still pending: an idempotent existing request may
already have a decision. A missing, failed or malformed approval result cannot
produce this receipt, and an unexpected vendor-shaped internal result cannot
become vendor success. The terminal status survives Stop and remains visible
even if later voice translation is unavailable; neither receipt proves it was
heard. Request-list refresh still supplies current review/dispatch status.
No record replay, dispatch, persisted confirmation authority or schema change
is introduced.

By default the authenticated plant workspace hides Weather location privacy;
the explicit `PLANT_WEATHER_ENABLED` normal-use opt-in below restores its guarded
weather path. Advanced / Developer tools remain hidden in cloud mode, including
during Conversation navigation.
Technical DOM controls remain for existing voice wiring but the developer panel
is hidden in cloud mode; separate local/developer demos retain their controls.
With that opt-in off, plant `/config` disables weather location, the Live declarations omit
`get_weather`, and the gateway blocks legacy weather calls (including named-city
calls) and location WebSocket frames before any weather source or bridge location
handler runs. Browser acquisition/cached-location sends are disabled there, and
late GPS callbacks cannot restore a fix after context change. Weather handling
in separate local demos is unchanged. Normal voice, citations, request gates and
Enterprise review remain separate and available by role.

Handover is a bounded snapshot of the existing authorized internal-request API
(up to 200 loaded records), with pending reports separate from internal decisions.
Its counts are not all-plant metrics, a verified shift report, job completion or
an agent-generated brief. Existing sources/citations and read-only CMMS remain
separate. No synthetic prototype claims, records, sources or brief are served.
No Enterprise handover synthesis or auto-published shift notes are included.

### Context-only synthetic review activation (version 1)

**Historical original-project activation/evidence.** This resource and the
runtime identity in the JSON below are not current-project configuration or a
claim that the live prototype uses this assistant. Obtain its exact reviewed
assistant and runtime pins independently; enabled review alone does not verify them.

The original operator-qualified app was the exact resource below, using
`assistants/default_assistant`:

```text
projects/453264103690/locations/global/collections/default_collection/engines/chaukas-maintenance-review_1796225317258
```

Activation is **separately gated**. Keep `ENTERPRISE_REVIEW_ENABLED=false`
(default) until runtime identity/IAM, product/cost/transfer approval and the
exact synthetic allowlist have been qualified. Set
`ENTERPRISE_REVIEW_ASSISTANT` to the complete exact assistant resource and
`ENTERPRISE_REVIEW_QUALIFICATION` to one operator-owned JSON object:

```json
{
  "version": 1,
  "syntheticOnly": true,
  "tenant": "<designated plant tenant>",
  "site": "<designated plant site>",
  "rootPolicySha256": "<64 lowercase hex characters>",
  "plantVersion": 1,
  "runtimeServiceAccount": "chaukas-pilot-runtime@project-9b338242-e38a-43db-820.iam.gserviceaccount.com",
  "instructionSha256": "<64 lowercase hex characters>",
  "requests": [{"id": 1, "payloadSha256": "<64 lowercase hex characters>"}],
  "documents": [{
    "id": "<knowledge document row UUID, not chunk ID>",
    "documentId": "<immutable manifest documentId>",
    "revision": "<exact synthetic revision>",
    "sha256": "<original PDF SHA256>"
  }]
}
```

Placeholders are not valid activation inputs. Capture actual pins through the
authorized application/operator records; do not broaden SQL grants or create
another database. `GET /api/v1/plant/context` includes the current `plantVersion`.
The root hash is the existing operator-reviewed `cloud_policy.version`;
membership must still match that root ceiling. For request payload `p` returned
by the authorized requests API, hash the exact UTF-8 bytes of:

```js
JSON.stringify({name:p.name,machine_id:p.machine_id,issue:p.issue,parts:p.parts})
```

Use SHA256, lowercase hexadecimal; no pretty-print/newline, string
normalization, field reordering or part-pair reordering. These are the only four
accepted payload fields; existing canonical storage already orders part pairs.
This additional pin is necessary because approved synthetic documents do
**not** authorize transfer of arbitrary private request free text.
`instructionSha256` hashes the exact UTF-8
`generationConfig.systemInstruction.additionalSystemInstruction`, including its
trailing newline, from the operator-reviewed assistant configuration. Do not
silently replace the instruction or pin when Google configuration changes.
The allowlist is limited to 20 request pins and three document pins, not every
approved plant document. No broader/private transfer mode is implemented.

Before **each submission**, GET the pinned Engine and Assistant over the fixed
`https://discoveryengine.googleapis.com/v1/` host. Fail closed unless the Engine
is `APP_TYPE_INTRANET` with no attached `dataStoreIds`, and the Assistant has
`WEB_GROUNDING_TYPE_DISABLED`, omitted or empty-object `enabledActions` and
`enabledTools` maps (arrays/nonobjects/nonempty maps are rejected), and the exact
instruction digest. The attached runtime identity is checked against the pinned
service-account email. Only metadata ADC is used; local keys, token inputs,
impersonation, caller URLs/resources and redirects are not accepted. The minimum
planned grant consists of `discoveryengine.assistants.assist`,
`discoveryengine.assistants.get` and `discoveryengine.engines.get` scoped to
**that Engine**, not project-wide. This document does not grant those rights.
Keep the context-only policy unchanged while qualifying; a GET is not a
transactional lock against later operator configuration changes.

The server assembles one **pending**, current, plant/part-scoped request and the
exact ready, approved, group-authorized, effective, model/equipment-applicable
document revisions. Concurrent governing revisions fail closed. Maximum
transfer: 16 exact chunks, 24000 excerpt characters and 64000 serialized UTF-8
bytes. Over-limit input is rejected rather than silently truncated. Input omits
requester identity, email, decision reasons and all live MaintainX records.
Stock is explicitly **not fetched**; compatibility and physical condition remain
unverified. No prototype stock count or synthetic server-generated fact fills
these gaps. The original source SHA/revision/chunk/page accompanies every
document evidence ID. This is Chaukas source authorization, **not** a claim of
native Google document ACL enforcement.

No schema migration, new SQL privilege, database, queue, schedule, data store,
connector, provider history or write capability is added. There is one bounded
45-second synchronous HTTP operation, kept active for request-based CPU billing.
No session is supplied to StreamAssist: each operation starts fresh and provider
session IDs/tokens are neither returned nor application-managed. The fixed POST
body is `{query:{text:JSON.stringify(scopedContext)},userMetadata:{timeZone:
'Asia/Kolkata',preferredLanguageCode:'en'}}`. HTTP/terminal failures, malformed
or oversized output, timeout/cancellation and unknown evidence IDs are explicit
errors, never local/Vertex fallback success or automatic retry.

The verified REST response is a **JSON array of frames**, not SSE. Only
`groundedContent.content.text` fragments with `thought != true` are concatenated;
final `SUCCEEDED` is required, including its potentially empty final content.
`FAILED`, `SKIPPED`, `CANCELLED`, incomplete streams and extra output schema keys
are rejected. Diagnostics, planner/thought data, assist tokens and provider
session IDs are never exposed. Nonempty `connectorAuthErrors`, `invocationTools`
or `invokedSkills` signals on frames, answers or replies reject the response as
unqualified context-only output, without exposing those diagnostic payloads.
The bounded draft schema is exactly
`status,summary,reportedFacts,supportedFacts,missingEvidence,conflicts,cautions`;
each supported fact must resolve nonempty `evidenceIds` to the authorized input.
`no_evidence` remains a valid conservative draft, not an error to force into
`grounded`. ID/provenance validation is **not semantic entailment validation**.
All model output remains an untrusted AI draft, not new evidence, physical truth,
an independent engineer decision or authorization. The pre-existing local RAG
answerability limitation remains unchanged.

### Review APIs and qualification

Engineer-only `GET /api/v1/plant/enterprise/status` returns explicit
`unconfigured`, `synthetic_qualification`, or `normal_pinned`. Version 1 is
`syntheticOnly:true`; version 2 is `syntheticOnly:false`. All return
`draftOnly:true`, `liveVerified:false`. The latter means configured for guarded
qualification, not a claim that deployment IAM/product access succeeded. It
does not call Google. In version 1, `POST /api/v1/plant/requests/:id/review` accepts `{}`;
the browser cannot supply tenant, evidence, snapshot, question, provider URL or
session. The UI explicitly labels this synthetic-only scope, requires a manual
review action, renders drafts/quotes as text, and keeps decision controls
independent. Workers/plain admins cannot invoke it.

Membership, role, root/plant version, request payload/status/version and source
applicability are checked before assembly, again after remote policy GETs
immediately before submitting context, and after the provider response. Changed
context suppresses publication; HTTP retains the final signed-IAP/session fence.
Logout, disconnect and shutdown abort the review; late browser responses and
cached drafts are cleared on auth loss or request refresh. One active review per
instance is an explicit resource throttle, **not** a global cost quota, durable
lock or exactly-once billing guarantee. After an ambiguous transport failure,
no automatic replay occurs; a user must deliberately request another review.

Offline tests cover the verified fragmented-frame shape, conservative output,
policy drift, provenance/schema rejection, synthetic transfer pins, role/scope
isolation, revocation/source/request changes during awaits, cancellation,
existing HTTP/IAP/CSRF gates and safe UI teardown. Actual attached-identity
Engine/Assistant access, synthetic provider invocation, private-source denial
and browser qualification remain operator rollout gates. No build, deployment,
license purchase or broader data-transfer approval is implied.

### Normal-use integration configuration

This source supports **normal authenticated plant records**, not just labelled
synthetic fixtures; that capability is not a claim of a real factory deployment.
The [current prototype snapshot](#current-deployment-9-dec-2026) has integration
flags enabled for approved demo use. The table below describes activation
contracts, not independently reverified live resource/manifest pins.
Nothing in this documentation change updates the live service, enables a
deployed flag, grants access, installs policy, qualifies a provider, or changes
stored plant/vendor records. All existing off/version-1 defaults remain compatible.
Activation is an operator task after separate rollout/qualification approval.
Do not use the example IDs, invent approved sources or replace missing credentials
or consent with a browser checkbox.

| Capability | Operator input and effective behavior |
|---|---|
| Demo confirmation override | `HAAN_CONFIRMS_ALL_WRITES=true` removes active repeat-back challenges and broadens the separately enabled native-only second-listen timeout/error fallback to strict writes. Defaults to `false` in source, enabled in the current demo. Full playback/current audio/source and downstream gates remain; see [confirmation tradeoffs](VOICE_INTENT.md#confirmation-policy-and-demo-exception). |
| Normal MaintainX writes | Keep `MAINTAINX_READ_ONLY=true` for the default reader; set `MAINTAINX_WRITES_ENABLED=true` **and** supply `PLANT_CMMS_WRITE_POLICY` version 2, `syntheticOnly:false`. All other required fields and bounded exact resource/operation pins are the same as version 1. `demoSelfReviewSubject` is forbidden in version 2. Optional `allowSelfApproval:true` additionally permits explicitly recorded prototype engineer self-approvals only while `PLANT_PROTOTYPE_SELF_APPROVAL_ENABLED=true`; it is unavailable in version 1 and defaults off. |
| Normal Gemini Enterprise evidence transfer | Set `ENTERPRISE_REVIEW_ENABLED=true`, `RAG_TRANSFER_APPROVED=true`, and supply the version-2 transfer manifest described below. `ENTERPRISE_REVIEW_ASSISTANT` must exactly match its `assistant`. The assistant, runtime identity, instruction hash, request payload and immutable approved sources remain operator-pinned. |
| Google-assisted retrieval questions | `RAG_QUERY_ASSISTANCE=google` with `RAG_ENABLED=true` and the existing explicit Google credentials/project/model. This sends the bounded question for retrieval assistance, not document excerpts; see [question-only assistance](RAG.md#optional-question-only-retrieval-assistance). It does not bypass local evidence/citation checks or approve Enterprise transfers. |
| Plant weather/location | `PLANT_WEATHER_ENABLED=true` enables the existing public outdoor-weather tool and browser privacy controls in plant mode. Location is acquired only for a weather question without a city, with browser permission; fixes expire and are cleared on stop/logout. Approximate coordinates go to Chaukas/Open-Meteo, not Gemini or storage. No plant/equipment sensor reading is inferred. Default remains off. |
| Live custom vocabulary | Existing `LIVE_CUSTOM_VOCABULARY=true` sends only bounded approved equipment/part vocabulary through the actual Live setup path. Confirm the selected Live model accepts it; `setupComplete` is not accuracy/noisy-floor qualification. Default remains off. |
| RNNoise | `RNNOISE_CANDIDATE_ENABLED=true` automatically applies noise reduction with voice in authenticated cloud and local mode, using the pinned same-origin worklet/WASM and aligned original/selected transport. No end-user checkbox. Actual 48 kHz AudioWorklet support is required; failures stop explicitly. Physical-device/noisy-floor quality remains unqualified. |
| Progress interruption | `AUTOMATIC_PROGRESS_INTERRUPTION_ENABLED` is now a no-op for speech: the gateway no longer generates spoken progress (that used a separate Live session and changed voice/pitch), so there is nothing to interrupt. Legacy `true`/`false` values remain valid and harmless; `true` still loads the neural-VAD worklet and paired `audio_frame` capture path. Native barge-in of the main reply is always on and flushes all queued client audio. Long waits show visible status only. |
| Onboarding/admission | Current-plant engineer document upload/model registration and admin membership management remain available. `/config.equipmentRegistrationEnabled` describes the former. Cross-tenant self-service onboarding remains off; operator bootstrap, scope ceilings and Google/IAP admission must not be bypassed. |

Version-2 CMMS still supports exactly these eight operations:
`create_work_order`, `add_ticket_note`, `set_ticket_status`,
`set_ticket_priority`, `assign_technician`, `update_pm_schedule`,
`reserve_parts`, `consume_parts`. Synthetic-name checks are removed **only** by
the explicit version-2 manifest, never merely by `MAINTAINX_WRITES_ENABLED`.
Created orders are labelled ordinary maintenance requests, not synthetic demos.
Operation/resource allowlists, tenant/site/asset/part scope, current admitted
engineer authority, exact previews, human confirmation, audit, optimistic
concurrency, durable dispatch receipts and no-replay reconciliation still apply.
Internal requests need a **different current engineer's approval** by default.
An operator can separately enable normal engineer self-approval using both
version-2 `allowSelfApproval:true` and `PLANT_PROTOTYPE_SELF_APPROVAL_ENABLED=true`.
Only decisions explicitly recorded as `prototype-self-approval` qualify; the
approving engineer must still be currently admitted and authorized. This remains
labelled **not independent review**, requires a fresh exact vendor preview and
explicit submission confirmation, and does not change Enterprise permissions.
Removing either opt-in blocks subsequent self-approved submission.
Approval never dispatches automatically. Own-request rejection remains forbidden.
Direct legacy writes remain off in cloud mode: `/config.cmmsWritesEnabled` is
not the guarded path; `/config.plantCmmsWritesEnabled` identifies its configured
engineer availability, while `/api/v1/plant/cmms/write/status` rechecks live policy
and reports `mode`, `syntheticOnly` and permitted operations.

Normal mode does not expand supported effects: no terminal completion/cancellation,
checklist completion, safety clearance, cross-organisation transfer, adding part
lines or arbitrary stock corrections. Schedule changes remain active annual
calendar plans with 1-3 fully scoped assets and an exact future UTC date.
Inventory changes remain the complete attached set of 1-3 non-critical parts,
each quantity at most 20, at one verified location with supported stage transitions
and exact stock readback. Unsupported vendor schemas and safety-critical stock
continue to fail closed. These limits are visible errors, not reported success.

For Enterprise, start from the version-1 JSON shape above and explicitly change:
`version` to `2`, `syntheticOnly` to `false`; add `transferApproved:true` and
`assistant:"projects/<project>/locations/global/collections/default_collection/engines/<engine>/assistants/default_assistant"`.
Pin the actual attached `runtimeServiceAccount` and reviewed context-only
`instructionSha256`, not the historical synthetic runtime/instruction merely
because they appear in this document. Keep exact current root/plant versions,
1-20 request ID/payload SHA256 pairs and 1-3 document row/document ID/revision/PDF
SHA256 pins. These pins are the operator's bounded transfer allowlist, not
automatic consent for every future request, revision or user. A new request,
revised report, document revision or changed plant/root policy requires refreshed
operator approval. No transfer-policy editing endpoint is exposed.

`GET /api/v1/plant/requests/:id/review/preview` performs **local-only** membership,
payload, source approval/group/equipment/model/revision/expiry/conflict checks and
returns the exact context plus a fingerprint. The engineer reads that preview
and explicitly confirms sending it. Version-2 `POST .../:id/review` accepts only
`{"digest":"<preview fingerprint>","confirmed":true}`. Missing/stale confirmation
fails before contacting Google. No client evidence, target URL, identity or
instruction is accepted. The fingerprint binds the actor/membership, request
version/content, root/plant policy, transfer manifest and source context.
The same context is rechecked after provider-policy GETs, immediately before
transfer and after response. Assistant web grounding, datastores, actions and
tools must still be disabled/empty with the exact pinned instruction; the runtime
identity must match. Provider target is fixed by server configuration. Audit
records a transfer attempt before submission and draft receipt only after checked
success; an attempt is not proof of receipt or zero billing on failure.

Output remains a citation-validated **advisory draft**, not evidence, an internal
decision, vendor dispatch or physical truth. `normal_pinned` means configured,
not live-qualified: `liveVerified:false` remains truthful. Stock is not fetched,
and part compatibility is unverified. Missing source/credential/assistant pins,
IAM/product entitlement, operator transfer approval or provider/worklet/model
qualification are explicit remaining prerequisites, not fabricated by this PR.

The UI shows concise headings, text-labelled state badges and one-line internal
decision receipts. Access, admission, colour semantics and prototype policy are
inside closed **Access & workflow details**; each request retains exact payload,
requester/timestamps, notices and full vendor receipt in closed audit details.
Original decision reasons and blocked/unknown/error messages stay visible.
Exact action/transfer previews and confirmation controls are never collapsed
away. Prototype self-approval is labelled **not independent review**.

## Audio capture and progress interruption

These are independent operator-controlled capabilities:

```dotenv
RNNOISE_CANDIDATE_ENABLED=true
AUTOMATIC_PROGRESS_INTERRUPTION_ENABLED=true
```

When a flag is enabled, its processing starts automatically with **Enable voice**,
including in cloud mode. There are no end-user noise-reduction or automatic-interruption
options. Capture still requires the user's voice action and microphone permission;
loading the page does not start microphone capture or a voice socket.
Set either environment flag to `false` to disable its capability; both operator flags
default off. Normal PCM voice remains supported when both flags are off.
Disabling noise reduction at the server does not disable neural speech
detection when automatic interruption is enabled: original audio is then sent
on both selected/raw channels. Neither flag changes the output model, voice,
delivery, pitch, playback rate or authorization. Because the default gateway no
longer speaks progress announcements, the automatic-interruption flag currently
has no audible effect; the description below applies only if a progress speaker is
configured in a future release.

Use a secure-context browser with AudioWorklet/WebAssembly and an actual 48,000 Hz
AudioContext (the request alone is insufficient). Same-origin authenticated
`/audio/rnnoise-worklet.js`, `/audio/rnnoise-sync.js` and `/audio/rnnoise-license`
are served when either flag is on. The pinned 0.2.1 synchronous module embeds its
WASM: no CDN or remote asset download is needed. The worklet must explicitly
report ready; module/rate/allocation/processor errors and startup timeout pause
voice visibly, not silently revert or report successful denoising.

The engine processes 480-sample/10 ms input frames. Its initial overlap-add output
is discarded and subsequent output is paired with the preceding original frame
to account for its 10 ms algorithmic delay. Both channels are resampled together
to mono 16 kHz, buffered into approximately 20 ms frames, and sent through the
existing authenticated/scoped voice socket. The independent hearing/acoustic
veto paths still receive the aligned selected/original evidence. Audio stays
local/in-memory until this already-authorised transport; there is no persistence.
Stop/logout/reconnect/voice replacement frees processor state, microphone tracks,
contexts, event handlers, timers and retained onset audio.

Automatic progress interruption additionally requires the actual microphone
settings to report browser echo cancellation enabled. It uses RNNoise's neural
speech probability, an adaptive noise floor, sustained-speech debounce and a
bounded correlation/gain check against the actual progress PCM over up to 650 ms
of echo delay. It is not an arbitrary-energy trigger or speaker authentication.
Up to one second of onset pairs is retained. Detected speech stops queued
progress sources and requests an exact request/playback-ID handshake; retained
and arriving speech waits at most another 1.5 seconds (2.5 seconds total) before
an explicit discard/repeat. Only a matching current-session acceptance resumes
the buffered speech, on the same socket. Old primary bytes/turn completion during
that handshake cannot silently discard the onset or acknowledge an undelivered
reply. A short same-generation recently-ended progress lease handles the
progress-to-primary race; a superseded/rejected/expired lease asks for repetition.

Progress completion/interruption never calls readback `playback_done`.
Old non-executing confirmation authority is invalidated; submitted writes are
never replayed or cancelled by an audio acknowledgement. With the automatic flag
on, page delivery also waits for actual browser playback completion, not merely
native generation completion, so an interrupted page cannot be skipped.
The existing manual interrupt button remains a fallback; ordinary native reply
interruption remains separate.

Offline checks exercise the actual shipped WASM/worklet, aligned frames, cloud
flag-on/off routes, startup failures/cleanup, bounded onset and exact/stale
handshakes, competing primary output, manual/native interruption, protected
readback and pagination. Controlled local synthetic speech over delayed digital
progress echo retains its first phoneme while silence/noise/output-only controls
do not trigger. These are implementation checks, **not** physical-device/AEC,
mobile scheduling, ASR accuracy, noisy-floor false-trigger or latency/quality
qualification. Real room echoes beyond the tested delay/gain assumptions and
other people's speech can still require the manual fallback; neither feature
establishes speaker identity or plant-action authority.
