# MaintainX integration

## Status and scope

The adapter is implemented for an isolated, account-free localhost pilot. Offline contract and voice-gate tests
are separate from real vendor acceptance. An API key being generated does not prove endpoint permissions.
No MaintainX account, location, asset, part or work order is created automatically at startup.

Supported:

- Asset/name onboarding from one explicitly selected organisation and location, with approved display-name aliases.
- Current stock at that location, fetched from MaintainX rather than cached SQLite quantities.
- Open work-order reads with vendor status, and read-only reconciliation/status checks for known submissions.
- Confirmed basic breakdown reports with no parts, creating a REACTIVE work order with the verified asset and location.

Not integrated: part requests, parts consumption, critical requests, delegated engineer approval, webhooks, PDF
synchronisation, or production worker authentication. Supplied parts and critical actions are blocked, not
dropped or converted into normal work orders. API acceptance and ticket status are never engineer approval.
`chaukasWorker` is local session attribution, not authenticated employee identity.

## Secret setup

In this worktree, append the key locally to **`secrets.env`**, which is Git-ignored.
Do not paste it into chat, a screenshot, an AI prompt or source code. Do not overwrite existing Gemini configuration.
Use your editor/password manager, not a shell command containing the literal key in its history.

```dotenv
MAINTAINX_API_KEY=<your key, entered locally>
```

The backend sends the key only in the Authorization header to `https://api.getmaintainx.com/v1`.
It refuses redirects and never forwards raw vendor errors, headers or credentials to the browser/model.
The inspection command prints organisation and location names/IDs, not the key. Inspect only an organisation whose data you
are authorised to access; use a dedicated fictional demo organisation.

## Read-only discovery and onboarding

Run from this worktree:

```bash
node --import tsx scripts/maintainx.ts inspect
```

This makes only GET requests and lists accessible organisations and locations.
Actual location-list replies can omit `organizationId`; onboarding checks accessible organisations and
lists locations using the selected organisation header, rejecting any conflicting organisation field.
A multi-organisation key may require an organisation header before listing; enter the authorised
`MAINTAINX_ORGANIZATION_ID` locally and repeat rather than expanding access.
If access is denied or the demo location is absent, stop and fix configuration; do not purchase or create
unrelated records automatically.

Create `Chaukas Demo Floor`, `Compressor 2`, `Compressor 12`, and optional fictional parts in the MaintainX UI.
Then append the IDs from discovery and these settings to your local configuration:

```dotenv
CMMS_PROVIDER=maintainx
MAINTAINX_ORGANIZATION_ID=<demo organisation ID>
MAINTAINX_LOCATION_ID=<Chaukas Demo Floor ID>
MAINTAINX_WRITES_ENABLED=false
CHAUKAS_DB=chaukas-maintainx.db
HOST=127.0.0.1
PORT=8085
```

Use a **new persistent database**, never the parent app or Hindi fixture database. It binds to the selected
organisation/location and refuses rebinding. MaintainX mode never runs synthetic `seed()`, even in development.
The app remains loopback-only; no remote production hosting is enabled.

```bash
node --import tsx scripts/maintainx.ts sync
# Optional, only if inventory access is available:
node --import tsx scripts/maintainx.ts sync --parts
```

Sync writes only the dedicated local identity store, never the vendor. Local IDs are `MX-A-<vendor asset ID>`
and `MX-P-<vendor part ID>`, not seeded `MCH-*` IDs. Sync retains separately approved aliases, removes stale
vendor-owned names, and bumps `data_version` so an outstanding confirmation requires a fresh readback.
Asset-only sync preserves previously imported parts; `--parts` reconciles both registries.
Inventory permission failures are explicit and leave the previous local registry untouched.

Run `npm start` on the separate port. Existing Gemini configuration is still required for voice.
For a development-only, document-free integration check, set `CHAUKAS_ENV=development` and `RAG_ENABLED=false`;
MaintainX mode still requires persistent storage and does not seed. Normal preproduction keeps existing RAG rules.
If asset names/location change externally, re-sync and reconfirm: the adapter refuses a changed or missing asset
at submission instead of silently selecting another one.

## Controlled writes and uncertain results

Only after read-only access, scope and the fictional assets are validated, set
`MAINTAINX_WRITES_ENABLED=true` locally and restart **this** worktree's server. This enables real vendor writes;
it is not a mock mode. Leave the parent's 8083/8084 servers untouched.

Pipeline: resolve -> second listen -> risk -> fully played readback -> exact confirmation -> durable dispatch.
The session rejects repeated confirmations/new actions while its dispatch is running.
SQLite records `cmms_submissions` before the network call, using FULL synchronous durability.
A deterministic, per-organisation/location request ID becomes the vendor's unique `externalId`.

The adapter verifies the actual receipt with `GET /workorders/external/{externalId}`, checking organisation,
location, asset, request reference, issue and known status. It does not announce success from a POST response alone.
Known HTTP rejection is recorded as failed. Timeout, transport failure, malformed receipt or conflict is
reconciled by GET; if a matching ticket cannot be verified, the outcome remains **unknown**, not failed or created.
Retries/restarts of the same request perform lookup only: no automatic second POST, no local fallback ticket.
An uncertain submission must be investigated before another report for that asset; the ledger blocks new
request IDs for an asset with an unresolved sending/unknown submission.
There is no universal deduplication of independently spoken new requests or a multi-host dispatcher.

The visible result includes `externalId`, which is the durable reconciliation reference:

```bash
node --import tsx scripts/maintainx.ts reconcile <externalId-from-result>
```

This only reads the vendor and updates the local submission receipt/status. It does not approve, modify or
resubmit a ticket. Check the MaintainX UI and ask an authorised operator to resolve failures; the CLI does not
automatically retry a rejected submission. Operation results/errors are audited without raw vendor payloads.

## Real acceptance checkpoint

Observed in the isolated demo on 28 November 2026:

- Scoped organisation/location discovery, two-asset/two-part onboarding, live stock and open-order reads succeeded.
- Both bearings have **0 available units**. Values 10/4 are minimum-stock thresholds, not stock quantities.
  No inventory records were changed by the integration.
- Synthesized Hindi PCM went through real Gemini Live and the independent second listener, which agreed on
  Compressor 12's imported ID. After generated readback audio finished and the driver simulated draining its
  playback queue, spoken confirmation created MaintainX work order **131336582**, status **OPEN**.
- Verified external reference:
  `chaukas-8b2988bf98bddd32cd8f2f849371077a40d1336a9a4d60c0c7f96dc9c9229126`.
  External lookup verifies the same asset, location, issue and ticket; live open-order reads return it too.
- Replaying that exact persisted request with POST explicitly forbidden returned the same vendor ticket
  with `created: false`; at that synthetic checkpoint the local submission ledger contained exactly one row.
- Earlier synthetic replies were classified as correction/unclear and made no submissions. Repeating an asset
  number without an active challenge is a correction, not affirmative confirmation. An unambiguous
  `जी हाँ, सही है। हाँ, सही है।` succeeded without weakening any gates.

The successful test used synthesized audio and simulated client playback, not a human microphone or physical
speaker. Human/noisy-floor acceptance remains outstanding. Offline tests cover duplicate confirmation,
cancellation/correction, missing/changed mappings, denial, timeouts, crash recovery and unsupported workflows.

For another explicitly authorised synthetic demo, generate 16 kHz PCM16 mono request/confirmation WAV files
locally (for example with macOS `say -v Lekha` and `afconvert`), then run:

```bash
node --import tsx scripts/maintainx-live-smoke.ts request.wav confirmation.wav --allow-demo-write
```

This **creates another real ticket**, not a dry run. Use a clearly labelled demo issue; the driver requires the
configured `Chaukas Demo Floor`, enabled writes and an onboarded `Compressor 12`. It refuses to confirm without
second-listen agreement and completed readback audio. It never automatically resubmits a failed/uncertain run.
The driver does not record a microphone, play a speaker, or change ticket status.

Remaining plant acceptance, distinct from the synthetic checkpoint:

1. Verify scoped assets, live stock (if enabled) and open-order reads.
2. Speak a Hindi basic breakdown for Compressor 12. Verify second-listen agreement on its imported ID.
3. Confirm only after the readback finishes. Check the exact asset, issue and external reference in MaintainX.
4. Confirm again: no additional POST/ticket. Cancel/correct an unconfirmed proposal: no POST.
5. Change the ticket's status in MaintainX; verify open-order/reconciliation reads reflect it.
6. Exercise denial/timeout, missing or changed mapping and unsupported parts/critical requests. No success-shaped fallback.

Offline tests are not proof of real endpoint permissions, real microphone recognition, noisy-floor safety,
vendor external-ID behaviour or engineer approval. Production additionally requires authenticated worker access,
permissions, monitoring, backups, deployment controls and plant acceptance.

## Clarification and native-voice checkpoint

Implemented in the isolated integration worktree on 28-29 November 2026:

- Missing machine/part/issue context stays session-local. Short replies fill that field without replacing
  the recorded fault or treating Compressor 12 as part Compressor with quantity 12. Scoped choices, explicit
  machine-versus-part guidance and bounded recovery replace the endless generic repeat prompt.
  Machine vote splits also retain the missing-machine context; disagreement never selects a majority.
- Numeric-only faults require a description; contextual descriptions such as `Error code 2 is displayed`
  remain valid. Readback/status questions replay the same action with playback completion reset.
  An interrupted action cannot be confirmed by stale yes. Explicit cancellation/new intent clears it.
- Typed reviewed Hindi templates cover common stock/order reads, clarifications, readbacks/challenges,
  cancellation, pending/errors, unsupported operations and receipts. They use fresh verified data,
  preserve identities/digit sequences and never cache stock or approval results. Dynamic fault/document
  content and other-language operations retain protected translation fallback. Greetings and sample text
  are available in all six existing languages.
- **Advanced** offers Aoede, Charon and Sulafat, with conversational/steady delivery prompts.
  Pause voice, choose a voice and sample language, then click **Listen sample**. It opens a sample-only
  connection without microphone capture or plant tools. Selecting/reconnecting clears pending confirmation
  and is refused during dispatch. Pausing during dispatch stops the microphone but retains the receipt
  connection; it does not replay the write. The delivery setting is prompt guidance, not a guaranteed
  numeric speech rate.

All **329 offline tests**, typecheck and client lifecycle checks pass. Native Gemini `gemini-3.8-live`
generated actual Hindi PCM for all three voices; its output transcriptions matched the reviewed sample.
This verifies generation/configuration, not subjective naturalness or independent acoustic transcription.

Sequential synthetic Hindi audio checks used real Gemini and scoped MaintainX reads, with no microphone,
speaker playback, affirmative submission or inventory mutation. Successful read samples:

| Case | n | Speech end to first audio p50 | p95 | Maximum |
|---|---:|---:|---:|---:|
| Bearing 6205 stock | 3 | 3005.43 ms | 7807.83 ms | 8341.43 ms |
| Compressor 12 open orders | 3 | 3081.86 ms | 5007.87 ms | 5221.87 ms |

Each case ran once with each voice. These are small, sequential samples with different voices, not paired
before/after measurements or factory-noise benchmarks. Do not compare them as a controlled speedup against
the earlier mixed-session baseline or add stage medians.
These six reads used templates, not translation-provider calls. Observed operational template formatting
was 0.01-0.33 ms. Tool-response-to-first-audio across those reads: n=6, p50 764.10 ms, p95 785.55 ms.
The slow stock sample spent 6066.28 ms in the live CMMS read stage; fresh reads were not cached to hide it.

Negative cases remain important. An additional stock utterance reached the resolver as `Airing 6205` and
correctly requested part clarification. Short/ambiguous machine replies sometimes reached Live's tool as
Compressor 2 while the independent listener heard Compressor 12; the split was blocked, not silently fixed.
One second listener exceeded the 5-second remaining-wait limit: its readback remained unverified and required
an active machine-number challenge. Recognition and network delays therefore remain release work.

A final synthetic missing-machine sequence successfully completed explicit name recovery on turn
`64546c2b72`: the originally recorded fault `असामान्य आवाज आ रही है` was retained, both listeners agreed on
`MX-A-23929013`, and the generated readback completed. Spoken `नहीं, अनुरोध रद्द कर दीजिए` cancelled it.
Recovery took 4454.71 ms speech-end-to-first-audio; cancellation took 1722.64 ms. The recovery listener
started about 1006.2 ms before the tool, completed in 3361.5 ms and required 2354.68 ms remaining wait:
these are overlapping observations from one turn, not independent latency stages.
The submission ledger remained at the two existing tickets **131336582** and **131336991**.
No extra ticket was created by these checks. The second listener verifies identity/quantity slots, not fault
prose; readback/worker confirmation still supplies that check. Human accents, noisy hardware, naturalness
and a newly confirmed human write after these improvements have not been accepted.

## Natural-number speech checkpoint

User-directed follow-up on 29 November 2026:

- Ordinary Hindi equipment references say **कंप्रेसर बारह**. All write confirmation readbacks say
  **कंप्रेसर बारह—अंक एक, दो**, including reversible writes, retaining the existing stronger safety policy.
  Ordinary quantities use whole-number speech; multi-digit quantities in write readbacks add the digit cue.
- Codes such as `MOTOR-012B`, leading-zero equipment identities, part codes and ticket IDs remain
  digit-oriented. Display cards, canonical IDs, fingerprints, independent voting and playback-bound
  confirmation are unchanged. Only verified operational metadata supplies pronunciation overrides;
  dynamic fault/document translation retains its protected-value checks.
- Shared helpers cover all six existing languages with reviewed whole-number words for 0-20.
  Larger whole numbers remain numeric for native audio, without an arbitrary-number dictionary.
  Hindi operational templates receive the natural/safety distinction directly; other-language operations
  retain guarded translation. The Hindi **Listen sample** demonstrates both styles without a microphone.

All **338 tests across 15 files**, typecheck and diff checks pass. Four actual Sulafat/Gemini Live Hindi
audio outputs were generated from synthetic typed requests on the isolated 8085 preview:

| Case | Evidence | Generated PCM bytes |
|---|---|---:|
| Audition-only Hindi sample | Both exact ordinary and safety phrases | 531846 |
| Fresh Compressor 12 open-order read | Turn `6cbb1bd7cd`: `कंप्रेसर बारह के तीन खुले कार्य आदेश हैं` | 744482 |
| Breakdown readback, not submission | Turn `d329e51aca`: `कंप्रेसर बारह—अंक एक, दो। समस्या: असामान्य आवाज आ रही है` | 400322 |
| Negative cancellation | Turn `42631f5bfb`: `ठीक है, अनुरोध रद्द कर दिया` | 99842 |

Returned model output transcriptions matched the complete authorised text in all four cases.
This is actual native audio generation, not independent acoustic transcription, speaker playback,
subjective naturalness or noisy-floor acceptance. Typed input supplied no microphone evidence;
the readback therefore retained an active machine challenge, followed only by cancellation after
simulated playback completion. No affirmative confirmation was sent.
The ledger already contained three entries before these checks and remained at three afterward;
the fresh CMMS read likewise reported three existing open orders. No new ticket or inventory change
was made by this follow-up. Historical two-ticket evidence above remains a separate earlier checkpoint.

## Documents and references

CMMS attachments are **not** synchronised into local RAG. Uploading a PDF to MaintainX alone does not make it
searchable by Chaukas. Existing approved local RAG is unchanged; live stock/status never comes from embeddings.

Contracts checked against the official OpenAPI on 28 November 2026:

- [OpenAPI](https://api.getmaintainx.com/v1/openapi.json)
- [Authentication and key setup](https://help.getmaintainx.com/build/getting-started)
- [Build guide](https://help.getmaintainx.com/build/build-with-maintainx)
- [Official native Live voices, languages and tone guidance](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/configure-language-voice)

The schema documents unique work-order `externalId` per organisation and external-reference GET lookup;
this is used for reconciliation, not assumed to be a universal HTTP idempotency-key header.
Work-order `partsUsed` represents consumption, not a part request, and is deliberately not used here.
