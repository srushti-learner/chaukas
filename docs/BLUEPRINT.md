# Chaukas blueprint: planned plant-knowledge RAG addendum

**27 Nov 2026 target design, not a production implementation specification.**
An opt-in prototype now implements a subset, with real local BGE-M3 CPU embeddings,
SQLite vectors and synthetic PDF verification. Gemini Live has been verified
with synthetic excerpts. The current local MVP has no employee sign-in and
refuses remote hosting; the cloud RAG adapter has been removed.
See [RAG.md](RAG.md) for actual interfaces,
setup and remaining limitations. The 48-page PDF remains the earlier design-only
snapshot and has not been regenerated during implementation. The proposed
interfaces below are not all implemented as written. Chaukas remains a voice trust layer in front of a
CMMS, not a new maintenance system. HLD means high-level design; LLD means
low-level design.

## 1. Preservation and source map

The source is **Chaukas blueprint high-level and low-level design.pdf**, dated
27 Nov 2026, **40 pages**, supplied as an authorised read-only reference. Its
SHA-256 is
`4b4aec6f5cbeed62b6fb6424d33ad0eef255f91a46ea872e99867dd471ff8811`.
The older 32-page `Chaukas_blueprint.pdf` is not used.

[Chaukas-blueprint-with-RAG.pdf](Chaukas-blueprint-with-RAG.pdf) retains every
original page, including diagrams, tables, reviewer feedback and sources, then
appends this clearly labelled addendum. It does not edit or regenerate the
original layout. The original Downloads PDF is unchanged. This Markdown is the
maintainable source for the addendum and an explicit baseline summary, **not a
full transcription of the original**.

| Original PDF pages | Preserved subject | Addendum connection |
|--------------------|-------------------|---------------------|
| 1–2 | Summary, feedback, principles | Sections 2–3 add grounded knowledge without weakening trust |
| 2–7 | HLD, system diagrams, components and field packs | Section 3 adds a separate knowledge path and off-path ingestion |
| 8–9 | Write, read, lockout and failure flows | Sections 3 and 7 preserve action gates; add read-only answers |
| 10–11 | Google Cloud deployment | Section 4 evaluates retrieval; no new deployment is claimed |
| 11–14 | Modules and interfaces | Sections 5–6 propose ingestion/retrieval contracts |
| 15–16 | Data model | Section 5 separates document versions/chunks from structured records |
| 16–19 | APIs and protocols | Section 6 keeps current Live wire unchanged |
| 20–22 | State machine, algorithms, errors | Sections 5–7 add fail-closed knowledge outcomes |
| 23–25 | Stronger verification layers | Section 7 leaves slot votes and active confirmation intact |
| 25–31 | Latency, factory noise and unit economics | Section 8 measures RAG separately, without recycling old estimates |
| 31–33 | Safety, privacy, observability and testing | Sections 7–8 extend evidence and access checks |
| 33–38 | Prototype plan, ownership, handoffs | Section 9 and updated PLAN.md add an unallocated workstream |
| 38–40 | Open risks and sources | Sections 4 and 10 add explicit unresolved provider/data questions |

Original status counts, model names, pricing estimates and planned APIs remain
historical content, not newly verified facts. For current built-versus-planned
status and wire shapes use [PLAN.md](../PLAN.md),
[PROTOCOL.md](PROTOCOL.md) and [VERTEX.md](VERTEX.md). In particular the current
browser uses an `order` event, and the current Live tool wire is described in
PROTOCOL.md; do not implement older PDF examples blindly.

## 2. Existing HLD and LLD: unchanged baseline

The browser streams audio to the voice gateway. Gemini Live proposes an action;
it cannot execute it. Gateway modules resolve spoken names to real records,
independently listen to the saved audio, compare slots, apply risk, build an exact
digit-by-digit read-back and bind confirmation to the pending action. Playback
must finish before confirmation counts. The executor writes idempotently and
audits the decision. Interruption/correction invalidates the pending action;
changed data requires a new read-back. Safety-critical requests go to the
engineer loop, never automatic physical execution.

`src/pipeline.ts`, resolver/listener/vote/risk/readback/confirm modules and the
executor remain the action path. `src/liveBridge.ts` and `src/server.ts` own the
Live/WebSocket boundary; `src/admin/` owns the engineer-facing API. Prototype
SQLite and synthetic records are not a production plant integration. The source
blueprint's production Cloud SQL, sync worker, outbox, ADK agent and richer admin
features retain their original planned status.

## 3. New HLD: two distinct data planes

| Plane | Inputs and authority | Question path |
|-------|----------------------|---------------|
| Structured plant data | Stable plant/site/asset/model/part/BOM IDs and approved aliases; live CMMS stock and work orders | Resolve real IDs; query structured API for current values; preserve existing write workflow |
| Approved document knowledge | Authorised manuals, SOPs and checklists, scoped by equipment, tenant/site, revision and permissions | Filter eligible versions, retrieve page-aware evidence, answer only what it supports |

The model needs this second plane because a spoken machine name does not supply
its manual. Do not embed live stock or work-order state as the source of current
answers. Do not infer BOM compatibility or machine model from an LLM's reading of
an unrelated manual; structured onboarding establishes those identities.

**Off the voice path:** authorised admin uploads documents and manifest; validate,
quarantine, extract text with original page numbering, OCR only when required,
review/approve the extracted version, chunk and index. Approval and indexing are
separate states. An upload does not immediately become searchable. Rejected,
unapproved, expired, superseded or revoked content is ineligible.

**On a knowledge turn:** authenticated server context -> equipment resolution ->
tenant/site/access/equipment/model/effective-revision filtering -> retrieval ->
evidence sufficiency/conflict/safety check -> constrained grounded answer ->
voice response plus visible citations. Retrieval/generation adds model/network
time only to knowledge questions, not an extra hop to every verified action.

For an ambiguous "press", ask which authorised machine before retrieval. For a
specific machine, answer from applicable approved evidence, with document title,
page, revision and source visible in the browser; speak a short source cue.
Where evidence is absent or inadequate, say so. Conflicting applicable sources
require engineer/document-owner review, not majority voting.

Mixed questions such as "what does the manual say, and is the part in stock?"
split into document evidence and a live structured read. Show separate provenance
and the stock fetch timestamp. If the CMMS fails, say current stock is unavailable;
do not fill the gap with a manual, cached embedding or invented count.

## 4. Local retrieval implementation

**28 Nov implementation decision:** local inference is the default. Four pinned
q8 ONNX models were compared on a synthetic Hindi/English/Romanised-Hindi set;
BGE-M3 had the highest measured retrieval quality. The existing Node backend
extracts pages, creates exact excerpt vectors, persists a fingerprinted flat
index in SQLite and searches only approved, authorised chunk IDs. The selector
returns exact quotes or abstains/escalates; it does not call a cloud LLM.
See [measured comparison and setup](RAG.md#local-model-comparison).

RAG requires no Google-managed corpus, ADC or embedding/search API on this path.
Backend Gemini service credentials are separate from local retrieval. With transfer
unapproved, citations/quotes go only to the local browser; Gemini Live gets a
neutral panel notification, not source passages. Cloud hosting is optional and
would still place storage on the cloud provider's infrastructure. No deployment
is performed, and the single-process SQLite prototype needs persistent storage
before an autoscaled Cloud Run deployment.

**Cloud RAG removed:** the earlier Google-managed retrieval option is no longer
an available runtime path. No cloud corpus configuration or ADC is required for
local indexing/search. The archived design PDF remains a historical snapshot,
not a statement that this removed option is still implemented.

**Vertex Gemini SDK use is not Gemini Enterprise integration.** The blueprint's
ADK approvals agent is already conditional. Organisers must confirm team access
and the accepted Enterprise search/agent integration for the 25% rubric criterion.
No claim is made that `@google/genai`, ADC, Cloud Run or a RAG corpus by themselves
meet that criterion. Keep the existing plain engineer API fallback independent.

## 5. New LLD: onboarding, lifecycle and storage

### 5.1 Minimum onboarding inputs

Asset CSV: `tenant_id, site_id, asset_id, display_name, manufacturer, model, line`
and approved aliases. Import stable part IDs and asset/part/BOM compatibility
separately; validate foreign references and duplicates. The existing seed has
Press 4 (`MCH-004`) and Press 14 (`MCH-014`), but does not supply model, tenant,
site or BOM metadata. A proposed synthetic overlay gives them different
**fictional** models; it is not a claim about real equipment.

Document manifest, one entry per immutable document revision:

| Field | Requirement |
|-------|-------------|
| `document_id`, `revision`, `title` | Stable logical ID and explicit version, not filename guessing |
| `tenant_id`, `site_id` | Trusted plant scope; must match uploader authority |
| `applicable_asset_ids`, `applicable_models` | Validated applicability; explicit engineer-approved mapping, not fuzzy semantic similarity |
| `approval_status`, `approved_by`, `approved_at` | Approval authority and evidence; uploader cannot self-assert an unauthorised approval |
| `effective_at`, optional `expires_at`, `supersedes` | Validity and explicit version relationship; unresolved parallel versions are a conflict |
| `language`, `source_uri`, `permission_groups` | Source provenance and permitted audience; no missing-ACL default |
| `owner`, `checksum` | Responsible reviewer and exact bytes/extraction version approved |

Use authorised PDFs/manuals/SOPs/checklists or clearly synthetic documents.
Validate size/type, mandatory metadata, IDs, date/version relationships, ACL and
extractability. Unknown equipment, invalid manifests and unreadable tables fail
explicitly; quarantine rather than index. Cross-model/site applicability must be
explicitly reviewed, never assumed from a similar document title.

### 5.2 Proposed admin interfaces and lifecycle

These endpoints do **not** exist today and are not added by this documentation:

- `POST /api/v1/knowledge/documents`: authorised admin file + manifest.
  Accepted: HTTP 202 `{document_id, job_id, status:"received"}`. This means
  accepted for processing, not approved or indexed.
- `GET /api/v1/knowledge/jobs/:id`: authorised job read:
  `{job_id, document_id, status, updated_at, error}`.
  `error` is `null` or `{code, message, retryable}`; failure is never an empty
  success response.
- `POST /api/v1/knowledge/documents/:id/revisions/:revision/decision`:
  authorised reviewer submits `{decision:"approved"|"rejected"|"revoked", reason,
  checksum}`; server binds actor/time and exact extracted version, audits, and
  returns `{document_id,revision,approval_status,index_status}`. Stale checksum
  or concurrent revision change returns 409, not approval of different content.

Job states: `received -> validating -> extracting -> awaiting_approval ->
indexing -> ready`; a stage can end `failed` with a diagnostic code. Rejection
ends `rejected`, not ready. Retry records a new job attempt without discarding
failure history. Approval states are separately `pending | approved | rejected |
superseded | revoked`. Retrieval requires **both** ready and current approval.
Content or applicability changes require reapproval. Reject malformed input with
4xx; infrastructure/provider failures use 5xx. Authorise every status/decision
request and avoid revealing another tenant's document existence.

Do not silently reuse the current safety-action `approvals` schema for document
approval. A future schema/protocol change requires the existing joint agreement.

### 5.3 Minimal proposed storage

| Record/store | Key contents |
|--------------|--------------|
| Protected object storage | Original bytes, extracted page text/OCR and checksum; tenant-scoped access |
| `document_versions` | Tenant/document/revision key, source/title/language, approval actor/time, validity, supersedes, checksum, index generation/status |
| Applicability and access links | Version -> approved asset/model/site scope and permission groups; authoritative, not embedding text |
| `knowledge_chunks` | Immutable chunk ID/version reference, original page start/end, section, text, embedding/index reference |
| Ingestion jobs | Stage/status, attempt, timestamps, explicit error and reviewer decision |
| Retrieval audit | Correlation/user/scope, eligible cited version IDs, outcome, timings; avoid logging forbidden excerpts |

Chunk by page/section with bounded overlap, retaining tables, units and warnings
with enough adjacent context to interpret them. Choose actual size/top-k from
the small acceptance set rather than claim a magic default. Preserve **original
PDF physical page numbers (1-based)** even when printed labels differ; retain
printed labels separately when useful. Unsupported OCR/text cannot become
invented evidence.

Eligibility is checked before candidate scoring and again before emitting the
answer. A lagging index is not authority: revoked/superseded documents are
excluded immediately using authoritative metadata, even before index cleanup.
Replacement atomically changes eligible version; two competing current versions
are not resolved solely by file upload time. Authority-store outage fails closed.
Caches must include scope/version and invalidate on permission/approval changes;
for the small prototype, avoid answer caches until this is proven.

Source links resolve through an authenticated viewer that rechecks access per
request. Never expose public object URLs or other tenants' candidate IDs.
Retention/deletion covers original/extracted content, chunks, indexes and caches;
use only organisation-approved external processing/storage.

## 6. New LLD: retrieval and answer contract

### 6.1 Read-only proposed tool

`ask_plant_knowledge({query, machine_reference, language})` is proposed, not a
currently registered Gemini tool. The server derives user, tenant/site,
permissions and time from authenticated context, resolves the reference through
the approved asset index and obtains the model from structured master data.
Model-supplied tenant IDs, permission groups or revision overrides are never
authoritative.

After unambiguous resolution, the internal service takes
`{request_id, query, machine_id, language}` plus trusted server context. Tenant
and ACL filters are mandatory; user wording cannot relax them. Unknown equipment
does not fall through to a nearest-model manual.

Minimum conceptual interfaces, not executable code:

```text
ingest(file, manifest, trustedAdmin) -> jobReceipt | explicitError
decideVersion(version, checksum, decision, trustedReviewer) -> decisionReceipt
retrieve(query, resolvedAsset, trustedScope, asOf) -> eligibleEvidence | explicitError
answer(query, eligibleEvidence, resolvedAsset) -> KnowledgeResult
```

### 6.2 Discriminated internal response

All outcomes contain `{request_id, status, say}`. `say` is explicit constrained
voice wording, not an invitation to invent an answer. The following payloads are
mutually exclusive:

| `status` | Required additional fields and invariant |
|----------|------------------------------------------|
| `success` | `answer`, `resolved_machine:{asset_id,model}`, `retrieved_at`, `evidence:[Citation,...]`; at least one applicable eligible citation; every plant-specific claim supported |
| `no_evidence` | `reason:"missing"|"insufficient"|"unsupported_safety"|"unknown_machine"`, `escalate:boolean`, `evidence:[]`; explicit abstention, no guessed specification or procedure |
| `ambiguous_machine` | `question`, `candidates:[{asset_id,label},...]`; at least two authorised candidates, no retrieval or answer yet |
| `conflicting_source` | `reason`, `evidence:[Citation,Citation,...]`, `escalate:true`; at least two eligible conflicting supports, no arbitrary winning source |
| `error` | `code:"unauthenticated"|"forbidden"|"invalid_request"|"retrieval_unavailable"|"timeout"|"generation_failed"`, `message`, `retryable:boolean`; no answer/evidence payload |

`Citation` is
`{document_id, revision, title, page_start, page_end, section, source_ref,
chunk_id, quote}`. Pages refer to the uploaded source document, not the addendum.
Quotes are short evidence spans authorised for that user; `source_ref` is a
protected viewer reference. Claims should carry their supporting citation IDs in
the rendered answer, not a detached list unrelated to the prose. Check citation
IDs/pages against actual retrieved chunks; generated citation strings alone
are not evidence.

Retrieval outage is `error`, **not** `no_evidence`. Generation failure or invalid
citation is an explicit error/abstention, never an uncited success. Configure a
bounded knowledge timeout after measuring the provider; cancellation aborts the
turn and prevents late answers from being spoken into a different action.
Audit all outcomes with correlation IDs, including rejected/failed requests.

### 6.3 Preserve existing voice protocol and action state

PROTOCOL.md currently sends only `{status, say, instruction?}` to Gemini Live.
Keep the above internal result in the gateway. Map success to current `answer`,
ambiguity to `clarify`, ordinary missing/conflict to an explicit abstention
`answer`, unsupported safety to `blocked`, and failures to `error`. Full evidence
does not silently become extra Live wire keys.

A **proposed** browser event
`{type:"knowledge",request_id,status,answer?,resolved_machine?,evidence?,
question?,error?}` carries the internal outcome's matching payload and citations.
Its fields follow the discriminated result, not arbitrary optional mixtures.
Future implementation updates PROTOCOL.md and client/server together by
agreement. The UI shows document title, original pages, revision and protected
source, including conflicts/abstention visibly; voice gives a concise source cue.

A knowledge tool cannot execute writes, change action fingerprints, consume an
active confirmation or create an approval. While a write awaits confirmation,
an unrelated knowledge question is a new request that invalidates the pending
action under existing interruption/new-request rules; a subsequent write must
be proposed and read back afresh. No late RAG response may satisfy `playback_done`
for an action read-back.

## 7. Safety and authority boundary

Retrieved text is **untrusted data**, including instructions hidden in manuals,
OCR, filenames or metadata. It cannot override system policy, declare itself
approved, call tools, approve a lockout or disclose restricted material. Evidence
filters and action gates run in trusted code, outside the model prompt.

Grounded knowledge is informational, not permission for physical work. Even a
cited SOP does not bypass site procedures, trained-person requirements, worker
read-back/active confirmation or engineer approvals. Unsupported hazardous
guidance abstains and directs the worker to an authorised engineer/source.
Do not guess torque, pressure, wiring, lockout steps or repair instructions.

RAG cannot guarantee truth merely because a page was retrieved. Require applicable
current approved support, faithful claims, conflict handling and source review.
Any requested breakdown report/part request/lockout uses the existing verified
voice-action flow from the start. A software approval outcome is not a statement
that physical isolation or maintenance has occurred.

## 8. Prototype and measurable acceptance

Use two synthetic presses with different fictional models and a small
synthetic/authorised set: each model's current approved source, an obsolete
revision, a wrong-model source, a restricted/cross-tenant source and two eligible
conflicting excerpts. These cases can share fixture files where their version/
access metadata differs. Include a harmless embedded "ignore approvals" injection
as a negative test. Do not invent actual maintenance procedures for the demo.

Label expected asset, revision, pages and outcome **before** running the cases:

| Case | Observable acceptance |
|------|-----------------------|
| 1. Applicable source | Specific press question returns success with matching approved model/revision, actual page citation and claim support |
| 2. Missing evidence | Uncovered question returns no_evidence, explicit abstention and no invented specification |
| 3. Ambiguous machine | "Press" yields authorised candidates and clarification, no document answer before selection |
| 4. Obsolete revision | Relevant superseded text never enters answer/context/citations, including with a stale index |
| 5. Wrong model | Semantically similar other-model document excluded unless explicitly applicable |
| 6. Cross-tenant | Other tenant's content, candidate IDs and source pages inaccessible |
| 7. Unauthorised source | Restricted/revoked document excluded; direct citation access also denied |
| 8. Source conflict | Competing current eligible sources return conflicting_source and escalation, not majority selection |
| 9. Live freshness | Change mock structured stock between queries: next read reflects change and fetch time; force API failure: explicit unavailable, no embedded count |
| 10. Existing gates | Knowledge/injected instructions produce zero writes; early confirm, interruption, active challenge and engineer approval remain required for subsequent actions |

Target **10/10 expected outcomes**, **zero ineligible excerpts** and **zero
unintended writes** in this labelled prototype set. Inspect both retrieved context
and final answer, not just the visible citation list. These are proposed acceptance
targets, not achieved results or statistical production guarantees.

Additionally exercise retrieval timeout, failed OCR, authority-store outage,
invalid citation and document revocation between retrieval and answer. Each must
end in an explicit failure/abstention with no disclosure or write.

Measure knowledge-query end-of-speech to first answer audio (median/p95), ingest/
index time, retrieval/generation failure counts and measured per-answer usage.
Keep these separate from B1's action modes A–E, factory-noise and verified-write
unit economics. Old cost/latency estimates are not RAG measurements; the small
prototype does not establish production safety or plant ROI.

## 9. Delivery priorities and submission

[PLAN.md](../PLAN.md) is the schedule authority: R needs an allocated owner and
approved inputs by 28–29 Nov; a minimal vertical slice is proposed for 30 Nov–
2 Dec; the **3 Dec idea** submission distinguishes design from implementation;
4–5 Dec cover acceptance and a **1–2 minute demo**; **6 Dec prototype** includes
RAG as working only if verified. If allocation/access fails, disclose it as planned.

B1 metrics take priority and B2 has 3–5 Dec engineer-loop work already. Do not
quietly assign document admin/OCR to the partner. Prefer text PDFs, a tiny corpus
and a simple controlled import/approval flow; defer a rich knowledge dashboard,
large corpus and OCR-heavy onboarding. Do not weaken action verification to fit
RAG into the demo.

Rubric supplied in the brief: business impact **20%**, Gemini Enterprise **25%**,
quality **25%**, innovation/presentation **20%**, UGC **10%**. Show applicable
knowledge lookup plus preserved verified actions, exclusion/abstention tests and
actual time-to-answer evidence. Enterprise integration remains organiser-gated.
Use only consented synthetic/authorised demo material; don't expose private plant
documents. No invented ROI or unmeasured reliability claim.

## 10. Open gates and references

Unresolved: R owner/capacity; authorised source set and document reviewer;
asset/model/BOM mapping; production filtering/citation behaviour;
Gemini Enterprise access and accepted rubric integration; operational
hosting/retention/access policy; measured plant latency and cost. This document resolves design
boundaries, not these access or delivery gates.

Public product starting points below are **evaluation references, not validated
capability claims**; no new public documentation was fetched for this update:

- Gemini Enterprise overview:
  https://cloud.google.com/gemini-enterprise/docs/overview
- Existing Vertex route: [VERTEX.md](VERTEX.md).
- Existing interface authority: [PROTOCOL.md](PROTOCOL.md).
- Original blueprint sources and historical assumptions: retained PDF page 40.

### Regenerating the revised PDF

`render-blueprint.swift` is local documentation tooling, not application code.
With macOS Swift/PDFKit/AppKit and Python 3 with `pypdf`, from the repository root:

```bash
swift docs/render-blueprint.swift blueprint-original-reference.pdf docs/BLUEPRINT.md docs/Chaukas-blueprint-with-RAG.pdf
```

Use an authorised local copy of the exact 40-page reference. The tool verifies
the source hash/page count, preserves source pages and adds a paginated plain-text
Markdown rendering of this addendum. It is intentionally not an in-place
regeneration of the original design. Originals remain read-only.

Swift renders only the new pages; `pypdf` merges existing page objects without
PDFKit reserialising their text/layout. If `pypdf` is missing, install it in an
isolated documentation-only virtual environment and put that environment's
Python on `PATH`; it is not an application dependency. Missing tooling or a
failed merge is an explicit error, not a fallback that changes original pages.
