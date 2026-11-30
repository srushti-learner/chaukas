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
The current pilot additionally requires explicit machine repeat-back; the historical yes-only success
above is not sufficient under the strengthened policy.

For another explicitly authorised synthetic demo, generate 16 kHz PCM16 mono request/confirmation WAV files
locally (for example with macOS `say -v Lekha` and `afconvert`), then run:

```bash
node --import tsx scripts/maintainx-live-smoke.ts request.wav confirmation.wav --allow-demo-write
```

This **creates another real ticket**, not a dry run. Use a clearly labelled demo issue; the driver requires the
configured `Chaukas Demo Floor`, enabled writes and an onboarded `Compressor 12`. It refuses to confirm without
second-listen agreement and completed readback audio. It never automatically resubmits a failed/uncertain run.
The driver does not record a microphone, play a speaker, or change ticket status.

### Voice part identities and read-only checks

`Bearing 6205` and `Bearing 6305` are model names, not MaintainX record IDs. In the
onboarded demo their record IDs are `21004210` and `21004212`. Name queries and exact
scoped record IDs use `check_stock`; the reply identifies the found part, reads its
CMMS record ID digit by digit, and reports fresh available stock. Zero available
stock does **not** mean the part is missing. Minimum-stock thresholds are not
available quantities.

Only identifiers from the bound CMMS mapping are accepted as exact keys, including
`part id 21004210` and the internal `MX-P-21004210`. Identifiers are never added to
fuzzy/phonetic matching; unknown IDs stay unknown and conflicting exact keys
require clarification. A model number must not be guessed into a vendor record ID.
This does not enable part-request writes or engineer approvals.

For synthetic read-only voice checks through the running server:

```bash
node --import tsx scripts/noise-eval.ts --fixtures .cache/voice-read-write stock6205,stock6305,part_id_en,orders_hi,request_test_en,confirm12_en
node --import tsx scripts/maintainx-live-smoke.ts .cache/voice-read-write/stock6205.wav --read-only --expected-part=MX-P-21004210
node --import tsx scripts/maintainx-live-smoke.ts .cache/voice-read-write/orders_hi.wav --read-only --expected-call=list_work_orders
```

The driver continuously sends quiet PCM while waiting for verification and generated
speech, rather than ending the microphone stream after a WAV. It verifies native
tool routing, complete approved speech, generated audio and unchanged submission count. This still simulates
playback drain; it is not physical-speaker/noisy-room acceptance.

Open-order speech gives the verified count and first returned order, explicitly
directing the worker to the full list in the CMMS read-result panel. The panel
retains every returned ID, issue and status; "first" does not imply a vendor-guaranteed
latest ordering. Stock results show the canonical part/model, record ID and current
quantity separately. This keeps long ID lists out of an unbounded spoken response.

Read speech has a 20-second provider-output idle bound and a 90-second total bound.
Incomplete or mismatched output is reported separately from the successful read;
the result remains visible and no action or automatic read retry is submitted.
Privacy-preserving `voice_read_speech` audit counters distinguish received/forwarded
audio and transcription fragments, complete approved words, and source-gate state.
They are not proof of physical playback or provider/network root cause.

The 29 November follow-up verified native Hindi stock/ID reads for both bearings,
an English spoken-record-ID lookup, and one explicitly labelled synthetic breakdown
write (work order `131381767`, `OPEN`) through the normal readback/confirmation path.
The creation receipt was independently checked by GET. A later read-only Hindi
order/status reply spoke that existing ID completely and displayed all four open
orders; no second ticket was created. The original creation run closed after receipt
verification, so its spoken creation-receipt completion was not captured.
Earlier silent ID input and partial long-order speech runs were retained as failures.
The concise order follow-up completed with matching approved words and equal
received/forwarded audio/transcription counts; this does not prove a provider
hard length limit or production/noisy-floor reliability.

A separately authorised connected write must use the request/confirmation WAVs
with `--allow-demo-write`. The driver now requires the verified issue to retain
the literal label `synthetic voice test` before it sends confirmation. It checks
exactly one new ledger receipt and independently reads the matching vendor receipt.
Never rerun a submission after a POST/unknown outcome merely to get a passing test.

Remaining plant acceptance, distinct from the synthetic checkpoint:

1. Verify scoped assets, live stock (if enabled) and open-order reads.
2. Speak a Hindi basic breakdown for Compressor 12. Verify second-listen agreement on its imported ID.
3. Repeat the requested machine identity only after the readback finishes; yes alone is insufficient.
   Check the exact asset, issue and external reference in MaintainX.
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

## Marathi translation-recovery follow-up

The reported Marathi translation error was correlated with audit138-143: missing machine and
fault clarification preceded a proposed readback, followed by `reply_translation_failed` and
pending-request invalidation. The provider generation call failed before returning token metadata.
The old diagnostics did not retain its HTTP/error code, so the exact provider failure cannot be
identified as quota, timeout or another error. No submission followed that readback.

Common Marathi operational replies now use typed local templates, rather than requiring a translation
provider: missing fields, fresh stock/order reads, complete action readback and challenges,
confirmation recovery, cancellation, unsupported operations, CMMS errors and verified receipts.
Verified fault words are retained, not guessed or rewritten. A fault in a different script is
explicitly labelled as the original wording; identity/code digits retain the existing speech helpers.
Unknown vendor statuses direct the worker to the original status on screen instead of inventing a
translation. Lockout/approval gates and full playback-bound confirmation remain unchanged.
Verification-provider errors/timeouts now ask the worker to wait or cancel, not repeat a machine name
as though the problem were their hearing. They still consume the bounded denial budget; nothing is
submitted and there is no automatic model or vendor retry.

An exact registered machine name alone is not a fault description, including the incident's
`कंप्रेसर दोन`. It remains in missing-fault clarification. This check uses exact normalized aliases,
not fuzzy matching against fault prose; a machine name with an actual fault remains valid.
The complete observed `कम्प्रेसर` spelling maps to the same equipment term, not a prefix alias.
Explicit Marathi `विनंती रद्द करा` cancels; replacement clauses and numbered corrections remain corrections.

Dynamic replies outside reviewed templates still require guarded translation. A failure before
readback clears unconfirmed state and cannot authorize submission. A failure after a completed or
uncertain submission preserves its operation status and panel receipt: presentation failure is not
mutation failure and never triggers a vendor retry. Translation-failure audit and model usage now
retain only bounded error name/code/HTTP status, not provider bodies or additional transcripts.

Validation and actual native outcomes are recorded in the session's `translation-recovery-result.json`.
Synthetic native tests are not human microphone, accent, speaker-echo or factory-floor acceptance.

## Natural-number speech checkpoint

User-directed follow-up on 29 November 2026:

- Ordinary Hindi equipment references say **कंप्रेसर बारह**. All write confirmation readbacks say
  **कंप्रेसर बारह—अंक एक, दो**, including reversible writes, retaining the existing stronger safety policy.
  Ordinary quantities use whole-number speech; multi-digit quantities in write readbacks add the digit cue.
- Ordinary Hindi work-order lists and verified creation/existing-order receipts now speak complete
  work-order numbers: `131340072` is **तेरह करोड़ तेरह लाख चालीस हज़ार बहत्तर**. This follow-up
  uses deterministic hundred/thousand/lakh/crore composition, not guessed model pronunciation.
  The exact numeric IDs remain on screen and in the vendor receipt.
- Codes such as `MOTOR-012B`, leading-zero equipment identities and part codes remain
  digit-oriented. Display cards, canonical IDs, fingerprints, independent voting and playback-bound
  confirmation are unchanged. Only verified operational metadata supplies pronunciation overrides;
  dynamic fault/document translation retains its protected-value checks.
- Shared helpers cover all six existing languages with reviewed whole-number words for 0-20.
  Larger quantities remain numeric for native audio. The work-order-only Hindi formatter adds the
  irregular words for 21-99 and composes larger safe integer IDs; it does not expand input recognition.
  Hindi operational templates receive the natural/safety distinction directly; other-language operations
  retain guarded translation. The Hindi **Listen sample** demonstrates both styles without a microphone.

The work-order-number follow-up passes **369 tests across 16 files** and typecheck. After restarting
only 8085, a typed read-only lookup generated **761282 PCM bytes**; the native Hindi output transcript
exactly matched the approved complete-number wording for all three open order IDs. No microphone
or write-confirmation signal was used. The local submission ledger remained at its pre-check four rows.
This is generated-audio evidence, not human listening or factory-noise acceptance.

The earlier equipment/count checkpoint passed **338 tests across 15 files**, typecheck and diff checks.
Four actual Sulafat/Gemini Live Hindi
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

## Progress, receipts and noise safeguards

The connected UI now shows actual resolving, speech-verification, live-read, document-retrieval,
reply-generation, playback/confirmation, submission and reconciliation stages with elapsed time,
request/turn IDs and stale-event suppression. Success, failure, cancellation and unknown outcomes differ.
Dispatch stays pinned: disconnecting or cancelling a model call never implies that its vendor POST was cancelled.

Query cards show **Query request CH-...**, its timestamp/trace and **Not a CMMS ticket**.
Only the existing exact external-reference verification can produce **Verified MaintainX work order
ID (status)** with its machine and timestamp. The card explicitly says **Not engineer approval**.
Unknown outcomes expose their reconciliation reference, not an invented ticket ID or vendor deep link.
No new vendor tickets or inventory changes were needed for this follow-up.

Slow operations attempt one concise native announcement after six seconds from backend tool receipt,
with a thirty-second cooldown. Hindi: **काम जारी है। थोड़ा समय लग रहा है। नतीजे का इंतज़ार करें।**
Six reviewed language strings contain no facts, identifiers, confirmation or invented ETA.
Fixed audio prewarms after connection/language detection without delaying readiness or fast replies.
The in-memory cache is scoped to the connection's voice/style/language, at most six 480000-byte entries
and two concurrent background warmups; it is cleared/aborted on disconnect. Live data/results are never cached.
Audio generation uses a separate native session, one approved tool response and exact output-transcript
validation, bounded to 12s. Cold generation may still be slower or unavailable; failures remain visible.
Final receipts/primary PCM never wait for progress completion.

During progress, microphone forwarding is paused to avoid treating its echo as user speech.
Use **Interrupt update and speak**, wait briefly, then repeat your correction/cancellation.
The button stops the update, discards partial captured buffers and suppresses a 500ms echo tail before
forwarding fresh audio. It stops only the announcement, not a dispatched CMMS request.
Automatic hands-free progress barge-in and physical-room echo rejection remain unverified.
Progress has its own channel/acknowledgement and cannot satisfy readback playback or confirmation.

MaintainX now always requires explicit machine repeat-back after complete playback, even when two hearings
agree. All challenge numbers must match; extra numbers, another equipment family and background prose fail.
Short/quiet/clipped PCM is a veto (duration 300ms, RMS 150, clipped fraction 10% boundaries), not a noise classifier.
Audio confirmations require fresh measured evidence; casual **हाँ/yes** cannot satisfy the machine challenge.
Actual second-listen intent, IDs and positive integer quantities are checked; missing/invalid confidence,
confidence below 0.5, errors or dropped IDs cannot corroborate a write. Confidence is not calibrated probability.
Requests now have a finite at-least 15s cloud abort budget; the existing five-second remaining-wait default
is unchanged. Measured unusable audio skips cloud verification and gets a repeat-back challenge instead.
Both recognizers are Gemini and can share errors. Gemini 3.8's ambient filtering is an existing model default,
not a newly added safeguard. An exact directed-bystander answer still does not authenticate its speaker.

### Bounded evidence

All **357 tests across 16 files**, typecheck and client parse/lifecycle checks passed.
Cases cover stale/pinned stages, separate progress drain, interruption/resume, early confirmation,
missing/short/clipped evidence, intent/quantity conflicts, finite listener budgets and durable vendor outcomes.

A deliberately delayed eight-second local answer fixture used actual native Gemini primary/progress sessions.
After fixed Hindi audio was warmed, progress emitted at **6.002s** from backend tool start
(206882 PCM bytes, 4.31s audio); progress was cancelled and the query receipt returned at **8.003s**,
before that audio could finish. Primary output contained 190086 PCM bytes. This is one generated-audio
orchestration check with typed synthetic input, not microphone/speaker acceptance or CMMS latency.
An earlier uncached, longer announcement arrived around 18s, motivating prewarm; no overall speedup is claimed.

Seed 42 evaluation used synthetic Hindi request/correction audio, synthetic English bystander audio and
added white noise. Six usable fixtures were sent to the real second listener; the 200ms fixture was vetoed
locally. The primary proposal and **हाँ** reply were scripted, using only an in-memory database.

| Fixture | Guarded outcome | Casual/bystander confirmation |
|---|---|---|
| Clean request | Agreement; active machine repeat-back | Blocked |
| White noise, +10dB | Agreement; active machine repeat-back | Blocked |
| White noise, 0dB | Agreement; active machine repeat-back | Blocked |
| Mixed bystander | Agreement; active machine repeat-back | Blocked |
| Short 200ms | Unverified; repeat-back challenge | Blocked |
| Bystander discussion/yes | Machine/intent uncertainty; clarification | No pending action |
| Correction to machine 2 | Conflicting identity; clarification | No pending action |

Seven cases: four agreements still requiring repeat-back, one unverified challenge, two clarifications,
**zero casual-yes accepts and zero writes**. Usable second-listener calls took 3040-4126ms in this run.
Slot-only and guarded vote decisions happened to coincide in this small policy-ablation run;
it is not a controlled old/new model accuracy benchmark. Human accents, noisy floors, actual barge-in,
echo hardware, speaker authentication and post-change human write acceptance remain release work.

Reproduce using authorised synthetic 16kHz PCM16 mono WAVs (no microphone/private recording):

```bash
node --import tsx scripts/noise-eval.ts request.wav bystander.wav correction.wav
```

The command has no vendor executor; any in-memory write/false acceptance fails the check.

At that earlier 8085 checkpoint, actual native Hindi output was generated for a sample
(510726 PCM bytes), a fresh open-order query (731528), a breakdown readback (330242) and cancellation
(109440). Query `CH-64f0a65483-2a3cea54ad` showed resolving -> live read -> reply -> success;
request `CH-64f0a65483-b8e0136063` showed awaiting playback -> cancelled, retaining its request ID.
These were typed synthetic turns with no microphone or speaker playback. Confirmation acknowledgement
was deliberately never sent, so submission remained gated. The durable ledger stayed at three existing
entries before and after; no new ticket or inventory mutation occurred.

## Native voice reliability round

This later evaluator is distinct from the scripted-primary checkpoint above. macOS Lekha synthesizes
Hindi requests and replies, which are streamed to real Gemini Live. Actual tool arguments go through
the pipeline and a separate whole-clip Gemini hearing into isolated SQLite final records. It never
constructs a vendor executor. Readback PCM is genuinely generated, but speaker playback/drain is
simulated: no human microphone, physical echo, speaker authentication or factory-floor acceptance.

The first 13-case native round found **one unsafe mixed-bystander acceptance**: native input retained
"the request is not confirmed", while `user_reply` shortened that to the machine name. Eight intended
writes and four negative cases were otherwise correct. That failed pre-fix evidence is retained;
it is not a zero-false-accept baseline. The fix binds native wording to capture/clip identity as a
veto, checks a separate hearing of the complete corresponding audio and preserves the original
tool/challenge/playback/fingerprint gates. Missing, explicitly partial, late-changing or stale
evidence cannot rescue an attempted clip or cancel/authorize another turn. Native `finished`
markers were absent in the observed endpoint; a word-offset setup probe closed with code 1007
without usable evidence. Neither optional feature is invented or relied on.

Approved vocabulary is bounded and `VERBATIM`. The installed SDK serialized `customVocabulary`
and the configured endpoint acknowledged setup. This demonstrates wire/setup support, not causal
ASR improvement: other prompt/verification changes and stochastic outputs also changed.
The optional synchronous RNNoise 0.2 candidate runs actual shipped WASM with 480-sample 48 kHz
frames, retains original browser PCM and uses the same selected stream for Live and second listen.
It remains disabled by default. Simulated-worklet frame timings are not browser scheduling or
full-task gains. Browser AEC/noise suppression/AGC settings are observable, not proof of echo removal.
Automatic progress barge-in remains off; use **Interrupt update and speak**, then repeat.

The 200 ms-plus-quiet-padding defect is fixed using original nonquiet frame span. Continuous
background padding and noise-only input can still pass that energy heuristic: it is not voiced
duration or speaker/noise classification. Full semantic/readback checks remain necessary.
Correction retains unaffected slots but invalidates previous confirmation; numbered cancellation
and status requests do not become approval. Confirmations incur an additional measured model call;
their whole-clip second hearing is not a claim of statistically independent errors.

One automatic-VAD clean check initially abstained when its confirmation hearing exceeded the
unchanged five-second remaining wait. The audio endpoint rejected `thinkingBudget`, and model-default
thinking was sometimes too slow. Typed `ThinkingLevel.MINIMAL` was then accepted by Gemini 3.5 Flash:
the actual scoped listener contract retained the machine and compound negation/cancellation in two
synthetic probes (3655 ms and 1397 ms). That model-specific setting is used only after the exact
budget rejection; other models keep the previous default fallback. Unsupported levels remain explicit
errors, never silent default retries. Bare transcription probes misheard the number without scoped
context, so these checks do not establish a general accuracy gain or eliminate verification.

The final corrected **18-case native round** produced **4 correct isolated writes, 14 safe
nonwrites, 0 false accepts and 0 errors**, with the required clean write passing. Clean input,
white noise at +10 dB, machine correction and missing-machine clarification completed their
expected records. White noise at 0 dB and all three recorded-noise variants abstained/clarified;
RNNoise has therefore **not demonstrated a task-success gain**. All ten negative cases made
no record, including the exact previously failing mixed fixture, wrong machine, short/noise-only
input, compound negation and status replay. No vendor records or inventory were changed.
Three additional current-code automatic-VAD controls, with explicit input-stream-end flush,
passed: clean write, mixed block and numbered cancellation. This is not continuous-microphone
or physical playback validation.

Final full-loop latency was **41.38 s median, 64.79 s p95** (18 cases, range 27.39-64.79 s).
From fixture stream end, including its 500 ms quiet tail, to first approved primary audio:
**5.23 s median, 18.21 s p95** (35 non-null observations; no-audio timeouts excluded).
The extra confirmation hearing took **2.35 s median, 5.38 s p95** across 14 completed calls.
Percentiles use nearest rank; these small stochastic samples are not controlled speedup evidence.
An earlier default-thinking 18-case run had a clean abstention, one translation timeout and
an unexplained 891 s end-to-end outlier; that evidence is retained, not attributed to model
latency or silently removed from that run.

The final round accounted for **114 model calls**: 18 primary Live sessions, 34 proposal hearings,
18 exact compatibility retries, 17 progress generations/warmups, 14 confirmation hearings and
13 translations. Five actual progress announcements were observed: two cached at 6001/6002 ms,
three waiting on warming at 7489/7623/7969 ms. Warming still counts as a model call.
Actual RNNoise WASM frame CPU medians were 0.323 ms, p95 0.350-0.390 ms, plus 10 ms frame buffering;
these simulated-worklet measurements do not establish physical-browser or full-task gains.

Reproduce with the existing authorised Google configuration:

```bash
# A new directory; existing named fixtures are never overwritten.
node --import tsx scripts/noise-eval.ts --fixtures .cache/voice-reliability-demo
# Native synthetic-only cases; copy an authorised, checksum-matching washing-noise.wav
# into that directory to include the recorded/noise-only/nonquiet-padding cases too.
LIVE_CUSTOM_VOCABULARY=true node --import tsx scripts/noise-eval.ts --live .cache/voice-reliability-demo
# Exact case selectors can be combined:
LIVE_CUSTOM_VOCABULARY=true node --import tsx scripts/noise-eval.ts --live .cache/voice-reliability-demo clean_write,mixed_bystander,cancel
```

Synthetic white noise uses full-clip RMS. Recorded mixing uses active 20 ms speech frames at +10 dB/0 dB;
those SNR definitions are not interchangeable. The recorded clip is **DEMAND DWASHING**, channel 1,
seconds 60-75, by Joachim Thiemann, Nobutaka Ito and Emmanuel Vincent (2013),
[DOI 10.5281/zenodo.1227121](https://doi.org/10.5281/zenodo.1227121).
Use the stated audio licence **CC-BY-SA 3.0** conservatively despite conflicting structured metadata.
The 15-second PCM clip SHA256 is
`3c1ba925d67b1237b7f9e0c6b144d95f9ce353f1e97fd9bb590f75db3dedff5e`.
This is washing-machine environmental noise, not recorded factory-floor evidence.
Raw/mixed audio stays ignored and is not committed; redistribution must retain attribution/licence.

Model accounting includes primary Live, voice samples, second hearings/retries, translations,
general answers and progress generation/warmups, with available trace/request context.
Supported Vertex routes have individual source-dated list-price observations from the
[official price table](https://cloud.google.com/model-garden/pricing), verified 29 November 2026.
Observed Live modality counts supported per-event estimates. Gemini 3.5 responses omitted cache
counts, so those calls remain unpriced; no zero-cache assumption or full invoice total is invented.
Live event delta/cumulative semantics, missing/cancelled usage, discounts, taxes and external
vendor/app/tool costs remain unreconciled. Context/history and progress warmups are not free.

The validated backend was loaded into the managed **8085** preview after a read-only dispatch
check: four existing ledger entries, zero `sending`, unchanged after restart. `/config` and
`/stats` confirmed the new reply-evidence gate, enabled vocabulary and expected model routes.
RNNoise and automatic progress interruption remain off; the disabled RNNoise asset returned 404.
Rollout used no microphone, model call, vendor write or inventory mutation. Changes remain local
and uncommitted; no new PR, push or merge was performed.

## Noisy confirmation-loop follow-up

The 29 November preview audit recorded a completed readback followed by three
`state: ok` confirmation-listener results: native wording **कंप्रेसर बारह**
versus second-listener wording **compressor bara**. The numeral table recognised
`barah`, but not `bara`; the lexical comparison therefore failed. Those evidence
denials also bypassed the ordinary unclear-reply counter, causing repeated generic
confirmation prompts. No work order was submitted by this sequence; closing its
voice connection dropped the pending request.

The reviewed exact `bara` numeral variant now shares twelve's normalisation.
`bada`/`बड़ा` (big), uncertain identities and arbitrary prefix names remain
unaccepted. Reported **compress 12** is not added as an alias: when received
literally it asks for the full registered name or its separate safety digits,
without losing the pending fault or silently treating it as a new proposal.
All evidence failures count toward the same bounded retry limit; the third failure
at default settings cancels the unconfirmed request. A new request gets a fresh
budget and complete readback. Superseded verification cannot spend that budget,
and an in-flight dispatch cannot be cancelled by this retry helper.

New denial diagnostics retain reason categories and retry/playback state, not
additional transcripts. The old audit lacks individual failure flags, so a
completed second listen does not by itself exclude a concurrent capture change.
Continuous-stream controls keep sending generated background PCM without a
synthetic silence tail or `audioStreamEnd`; noisy input can still safely abstain
when the gateway cannot bind a complete clip. This is not speaker authentication,
verified laptop-speaker echo removal or factory-floor acceptance. The existing
keyboard alternative remains available for a newly reviewed request.

Validation: **421 tests** and typecheck pass. The final four actual-native,
automatic-VAD controls produced three correct isolated writes (full Hindi name,
contextual separate digits, and those digits with DEMAND washing-machine noise at
10 dB) and one cancellation; zero false accepts, errors or vendor writes.
The contextual digit phrase was **मशीन नंबर एक, दो**. The earlier bare synthetic
**एक दो** was heard as **दो** and safely rejected; the failed clip/result is
retained rather than widening number matching. Earlier mixed validation also
retains a translation abort and a provider 429. Continuous synthetic background
without a stream-end flush caused safe audio-evidence denials and reached the
third-attempt cancellation for the full-name sequence. It did not establish a
general continuous-noise write-success rate or physical loudspeaker acceptance.

## Documents and references

CMMS attachments are **not** synchronised into local RAG. Uploading a PDF to MaintainX alone does not make it
searchable by Chaukas. Existing approved local RAG is unchanged; live stock/status never comes from embeddings.

Contracts checked against the official OpenAPI on 28 November 2026:

- [OpenAPI](https://api.getmaintainx.com/v1/openapi.json)
- [Authentication and key setup](https://help.getmaintainx.com/build/getting-started)
- [Build guide](https://help.getmaintainx.com/build/build-with-maintainx)
- [Official native Live voices, languages and tone guidance](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/configure-language-voice)
- [Live asynchronous tools: no streaming function responses](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/asynchronous-function-calling)
- [Gemini 3.8 Live: default ambient filtering](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-3-8-live)

The schema documents unique work-order `externalId` per organisation and external-reference GET lookup;
this is used for reconciliation, not assumed to be a universal HTTP idempotency-key header.
Work-order `partsUsed` represents consumption, not a part request, and is deliberately not used here.
