# Chaukas

A voice trust layer between Gemini Live and enterprise systems. Gemini Live understands the worker and only
**proposes** an action. Chaukas decides: it matches names to real records, checks the audio again with a second
Gemini listen, applies a risk tier, reads the exact action back, and executes only after the worker's confirm.
Initial use case: plant maintenance (technicians report breakdowns, request parts, check stock by voice).

## Try the prototype

**[Live application](https://chaukas-pilot-930096865746.us-central1.run.app)** |
**[Submission/demo video](https://www.youtube.com/watch?v=LMvCkQ3zsW8)**

As of **9 Dec 2026**, the full application is deployed on Cloud Run in `us-central1`.
Choose **Sign in**, then a sample Worker, Engineer or Admin alias. These are public
demo identities, not verified people; use only the approved synthetic/demo plant data.
This is live backend/voice functionality, not the separate scripted landing-page preview.
Browser microphone/audio permission is required for voice, and provider usage can be billed.
The prototype is **not production-qualified or proven reliable on a noisy factory floor**.
The video is submission material, not evidence of industrial-noise qualification.

Current deployment and access modes: **[Cloud Run](docs/CLOUD_RUN.md#current-deployment-9-dec-2026)**.
Use the application link above: Cloud Run's other reported hostname currently
returns a canonical-origin rejection rather than the application.
Historical schedule and current-status navigation: **[PLAN.md](PLAN.md)**.

Design rule for this repo: **low latency**. Every stage is timed from day one. See `docs/LATENCY.md`.

Normal Live conversations now use one typed dialogue act per input, rather than
word-list business-intent routing. Discussion does not start a ticket; only an
explicit requested action can propose one, with the existing write gates unchanged.
See [the intent contract, regex audit and real-model benchmark interface](docs/VOICE_INTENT.md).
Acoustic trust scores are reported separately; code/test coverage is not a 4.5/5 qualification.

Document-grounded plant knowledge: **[Plant knowledge and local setup](docs/RAG.md)**.
Repository-only container/Cloud Build preparation (not hosted deployment):
**[Google Cloud build foundations](docs/GOOGLE_CLOUD_CI.md)**.
Restricted authenticated Cloud Run preparation, managed persistence and operator
qualification inputs are preserved as alternatives in **[Cloud Run hosting](docs/CLOUD_RUN.md)**;
the live public-alias prototype is deployed, but not production-qualified.
Optional MaintainX integration: **[Setup, scope and acceptance](docs/MAINTAINX.md)**.
For authenticated normal plant CMMS writes, explicit Gemini Enterprise evidence
transfer and supported convenience opt-ins, see
**[normal-use integration configuration](docs/CLOUD_RUN.md#normal-use-integration-configuration)**.
Activation requires operator-owned scope/source/assistant pins and qualification;
enabled flags alone do not prove a successful integration or qualify every workflow.
The plant UI keeps audit/policy
details collapsed while preserving exact previews, citations and human decisions.
The adapter supports scoped asset onboarding, live inventory/open-order reads and confirmed basic breakdown
submissions. Local SQLite remains the default; remote writes are opt-in. A synthesized Hindi confirmation
created a verified real MaintainX demo ticket; human-microphone/noisy-floor acceptance remains outstanding.
CMMS PDF synchronisation and engineer approvals are not integrated.
BGE-M3 was selected from four measured local models;
indexing, search and quote selection run in Chaukas with no Google RAG calls.
The optional Google/cloud retrieval adapter has been removed.
The normal launch path is the local MVP: no user accounts or sign-in,
persistent plant storage, and no automatic sample-data seeding. Only this computer
can access that default mode. Explicit Cloud Run mode uses shared PostgreSQL
authority and a selected authentication mode: public sample aliases in the live
prototype, or signed IAP/verified Google identity in the restricted alternatives.
It does not expose the account-free local bootstrap.
Source excerpts stay out of Gemini Live unless document transfer is explicitly approved.
The voice interface is hands-free: enable the microphone once, then
continuous audio and Gemini activity detection handle successive spoken questions
without Send or machine-entry forms. A teal waveform shows listening,
hearing, thinking and playback states, with microphone-level response while hearing.
The mobile-first workspace keeps voice controls in the foreground;
transcripts, keyboard input, plant documents and advanced settings expand in place.
The animated artwork can be paused and becomes a still image with reduced motion.
Browser microphone/audio consent remains required; Pause and
hiding the page stop capture. Keyboard input and transcripts are collapsed
alternatives, not the primary workflow.
**Pause voice** now saves bounded conversational context; **Resume voice** reconnects
to the same conversation. Two minutes without conversational activity auto-pauses capture
(not while a request or playback is active). Returning to a hidden page never restarts
the microphone automatically. **End conversation** explicitly deletes the retained context;
it does not undo submitted requests.

Cloud context is bound to the current application identity, plant, permissions and master-data
scope. It expires with that application session, at most eight hours after creation.
Only the opaque conversation ID is kept in browser session storage. PostgreSQL retains
up to 24 bounded text turns, symptom observations with their original timestamps,
language preferences and a non-executable draft; raw audio and old confirmations are not
archived or restored. Generated replies are not proof that they were heard.
Resumed reads fetch current data; submitting a retained draft requires the complete request
again, independent hearing, full readback and fresh confirmation. An uncertain submission
is never resent: its exact saved ledger reference is checked and new writes remain blocked
if no verified receipt exists. See [the continuity protocol](docs/PROTOCOL.md#conversation-continuity).
Connected requests now show real backend stages, elapsed time and a Chaukas trace/request ID.
Confirmed MaintainX submissions show the externally verified work-order ID; query IDs are explicitly
not CMMS tickets. Every audible utterance comes from the one main Live session and its single configured
voice; there is no separate progress-speech session and no browser/OS speech. During slow operations the
visible stage and elapsed time are the only cue. Speak over Chaukas at any time (barge-in): on the native
`interrupted` event the client synchronously stops and discards every queued reply, recovery and progress
buffer, stale completions are ignored, and an interrupted readback can never confirm a write.
`AUTOMATIC_PROGRESS_INTERRUPTION_ENABLED` is accepted for compatibility but no longer affects speech,
because no spoken progress is generated; it still gates the paired neural-VAD capture path below.
By default, MaintainX writes require active machine/record/quantity repeat-back even
when both hearings agree. **The live demo sets `HAAN_CONFIRMS_ALL_WRITES=true`**:
it removes spoken challenges, including external/critical/unverified cases, so a valid
affirmative such as "haan" can confirm after complete readback playback.
With `NATIVE_CONFIRM_ON_SECOND_LISTEN_OUTAGE=true` (the source default), this also
allows external/critical/internal confirmations to proceed on matching current native
wording during a second-listen timeout/error when only outage-related failures remain.
This deliberately weakens redundant confirmation; it is not an unchanged safety policy.
Usable confirmation audio, current clip-bound native evidence, full playback, fresh
fingerprints, authorization/source scope and provider/approval gates still apply.
Available contradictory hearing evidence still blocks. Short/quiet/clipped audio or
stale/mismatched native evidence cannot approve. This is not speaker authentication
or proven noisy-floor reliability. See [confirmation semantics](docs/VOICE_INTENT.md#confirmation-policy-and-demo-exception).
Optional `LIVE_CUSTOM_VOCABULARY=true` adds bounded approved equipment/part vocabulary with
verbatim transcription. `RNNOISE_CANDIDATE_ENABLED=true` applies noise reduction automatically when
voice starts in local and authenticated cloud mode. Server-enabled progress interruption also starts
automatically; there are no end-user audio option checkboxes. Both operator flags default off and require an actual
48 kHz AudioWorklet context; automatic interruption also requires browser echo cancellation.
Original, delay-aligned audio remains available for safety checks. See
[audio activation and limitations](docs/CLOUD_RUN.md#audio-capture-and-progress-interruption).
Neither feature authenticates a speaker or proves factory-floor safety.
Native fixture/noise evaluation runs against an isolated SQLite CMMS, not vendor records.
Audio replies require utterance-bound native wording and a separate hearing of the complete captured clip.
Both are vetoes, not independent authorization; missing/conflicting evidence cannot confirm shortened tool text.
See [native noise evaluation](docs/MAINTAINX.md#native-voice-reliability-round)
for commands, observed outcomes and remaining physical-device limitations.
English, Hindi, Marathi, Bengali, Tamil and Telugu reply languages are detected automatically per turn,
including switches within one conversation; there is no language dropdown.
Reviewed common Hindi and Marathi operational replies, including Marathi fault-discussion
follow-ups, use typed local templates rather than a translation-model round trip.
Marathi relative-onset answers such as "पाच मिनिटां आधी" retain their original wording.
Plain Hindi/Hinglish asset-list questions read the scoped registry even if the model selects
a document tool; explicit document questions keep their requested source.
Equipment discovery also accepts structured read intent from the existing Live call,
so differently phrased list/group questions do not require a matching phrase.
Type replies contain only justified categories; counts remain count-focused. Unknown
classification and registry provenance stay in the panel, without inventing CMMS types.
The advertised voice tools carry semantic turn intent, requested fields and explicit
read references from the existing Live model, rather than reclassifying new requests
through phrase lists. Fault observations quote the current worker turn exactly;
earlier description/timing/frequency remain available. A malformed plan gets one
internal correction attempt without asking the worker to repeat. Connected Live tools
must supply this metadata, including after reconnect; direct legacy callers retain
compatibility routing. Other-language operations retain the
protected translation fallback. Greetings are concise in all six languages.
Numbers follow semantic roles: model/ticket/bin identifiers use English individual digits,
while quantities, counts and machine ordinals use proper numbers. For example,
**Demo Bearing six two zero six के twenty four पीस उपलब्ध हैं।**
Explicit identifier/quantity language preferences are connection-local; raw IDs stay unchanged.
Unique scoped numbered shorthand can prompt "Do you mean Drive Motor 3?" without learning
an alias. Acknowledging that identity only prepares the request: writes retain their full
exact-identity readback, independent hearing and fresh confirmation requirements.
Asset/type/count replies omit spoken page labels and repeated inventory caveats; provenance
remains in the panel. Fault details persist without being recited at every follow-up.
Engineer request reads distinguish pending internal reviews from decisions by the current
reviewer, with explicit seven/thirty-day windows. CMMS completion-by-me requires a verified
vendor-user mapping that this adapter does not have; deletion remains unsupported.
`preview_request` is a separate unsubmitted, non-confirmable stage: it creates no pending
action, review, hearing/readback authority or work order. It can reuse explicitly referenced,
scoped fault observations and an explicitly supplied priority; corrections can remove that
priority. A later real proposal needs fresh audio and all existing confirmation/approval gates.
Fault slots survive incidental reads and same-input repairs; an explicit new fault clears
unrelated observations.
Semantic counts explicitly select all registered names or a nonempty preserved group.
Omitted/inconsistent scope receives one repair, never an implicit all-assets count.
An AUDIO repair retains its exact current transcription across Live tool-turn completion,
but new input invalidates it; this snapshot does not restore hearing or confirmation authority.

Local evaluation may opt into `VOICE_PLAN_DIAGNOSTICS_ENABLED=true` only in development.
Selected enum values and validation categories are recorded; private fields are hashed with
length/current-input offsets, never raw credentials, actor IDs or document content.
Both failed attempts emit gated `trace` diagnostics with `status:validation_failed`;
diagnostics remain off by default and unavailable in production/cloud.
Unresolved machine names offer up to three real scoped alternatives, prioritising the same
registered-name category and nearest number. Missing categories are stated explicitly.
Unknown identity advances to a list/already safely visible label, then supervisor help,
without selecting equipment or automatically creating a request.
Discussion and unclear registry reads consume the current audio's second-listen result as
an explicitly confirmable candidate only. Abstention/timeouts retain normal identification
help. Its transcript never replaces worker observations; later writes need their own fresh
clip, independent vote, readback and confirmation.
`SECOND_LISTEN_HINT_DIAGNOSTICS_ENABLED=true` optionally records only status
(`ok/none/timeout/error/not_started`) and whether a candidate was offered, including in
production. It defaults off and includes no audio, transcript or equipment identity.
Interpretation recovery uses the same primary Live voice, not browser/OS TTS. Error-only
PCM is buffered until the completed transcription matches the approved recovery, and its
drain receipt never acknowledges a request readback. Failed recovery remains visible.
The chat displays gateway-approved reply text rather than re-transcribing its spelling.
Progress clips are no longer generated in separate Live sessions, removing the per-clip voice/pitch
change. Native audio still has no pitch-lock guarantee; prosody, accent and speaker consistency within
the one session require audible qualification, not a passing text test.
For an isolated voice test, run `node --import tsx scripts/voice-local-demo.ts` with the
existing Gemini credentials. `DEMO_PORT` defaults to 8111; preserved ports 8097–8100
are rejected. It uses disposable synthetic data, local-only CMMS writes, and redacted
hint traces. `--without-second-listen` supports comparison; `--index-documents`
indexes only the explicitly marked synthetic references. Gemini usage is billed.
The demo database is in memory and `/audit/:turn` stays closed to signed-in sessions, so the demo
mirrors every audit row (dialogue act, plan validation and repair, reply, recovery, writes) to a
gitignored `.cache/voice-audit/*.jsonl` file. `npm run audit-view` prints the newest trail turn by
turn, flagging failed validations and recoveries with `!`; add `-- --follow` while testing, `--last N`,
`--turn <id>`, `--all` or `--full`. It reads only that local file.
Opening the demo URL works like production prototype sign-in: **Sign in → Sign in as Worker**
(or Engineer/Admin) signs in `worker@plant.example` with the production plant role and permissions
and opens the real voice workspace; there is no recorded sample playback. Accounts and sessions
live in a disposable in-memory store, and the cookie is unprefixed only on this loopback live demo.
With synthetic local development and diagnostics enabled, **Developer tools → Offline app
playback check** offers a saved headerless 24 kHz mono PCM16 greeting through the actual app
playback scheduler. It requires a disconnected voice socket and creates no microphone, model or
submission authority. It reports playback completion, not verified human hearing or microphone
qualification. The former OS-voice recovery-notice gesture was removed: Chaukas never uses browser speech.
In **Advanced**, pause voice to compare **Aoede**, **Charon** and **Sulafat** with **Listen sample**.
Its language selector applies only to the sample; it never captures a microphone or submits a request.
Changing voice opens a fresh connection and discards pending confirmation. Selection is blocked during
a CMMS submission; pausing then stops capture but keeps the receipt connection without replaying the write.
Questions route automatically to approved plant evidence, labelled Gemini
general knowledge/logical reasoning, or live current date/time and outdoor temperature.
Weekday/date/time use the server clock with the automatically supplied browser
timezone; no GPS or language dropdown is needed. Public web questions use a separate
backend Google Search-grounded request, with source links and Google Search Suggestions.
Mixed questions retain separate source-backed components; missing plant evidence is
never replaced with web/general knowledge. Public searches reject known plant identities,
private-data patterns and wording not present in the worker's actual current question.
Weather without a city
automatically requests one browser-permissioned GPS/Wi-Fi fix; there is no setup
button. Native permission is still required; fixes expire in five minutes.
Chaukas does not persist coordinates or send them to Gemini.
Stock and work-order requests keep their existing structured tools and action gates.
With separately approved document transfer, semantic voice questions receive a concise
native-language explanation grounded in up to three approved excerpts. This uses one
bounded text-generation call after local retrieval, not another intent classifier or
translation chain. Exact quotes and revision/page citations remain available in the
panel. Citation and numeric validation are structural checks, not independent proof of
semantic accuracy; real-model/noisy-microphone qualification remains necessary.
Generation failure produces an explicitly labelled excerpt fallback, never a guessed
answer. Revoked sources or changed access cannot produce a summary or stale excerpt.
Legacy/no-composer paths retain exact quotations. Disabled/unready sources stay explicit.
The default voice is Sulafat, with a less aggressive end-of-turn detector
(`LOW`, 650 ms silence, 150 ms prefix); human/noisy-plant listening remains unqualified.
See the
[multilingual flow and limits](docs/RAG.md#english-documents-multilingual-indian-language-conversations).

Stack: **Node.js + TypeScript** (`node:http` + `ws`, `@google/genai`, built-in `node:sqlite`), plain HTML/JS client.

## Quick start
Needs **Node.js 22.13 or newer** (`node -v`). Install from https://nodejs.org or `brew install node`.

```bash
npm install
npm run embedding-setup -- bge-m3
npm start            # http://localhost:8080
```

The public starting page can run separately without accounts, databases, models
or application credentials:

```bash
LANDING_WORKSPACE_ORIGIN=https://chaukas-pilot-930096865746.us-central1.run.app PORT=8088 npm run start:landing
```

Open `http://127.0.0.1:8088`. This uses the same home design; **Sign in** and
**Start talking** navigate to the configured workspace without starting a microphone
or simulated conversation. It does not expose workspace APIs. The Docker
`public-landing` target packages the static server, pages, demo scripts and fonts,
without the application backend or its dependencies;
deploying it as a separate public service requires separate operator approval.
Running this command does not change any hosted service or its Google/IAP protection.

For a public **sample-only judge demo**, add `LANDING_DEMO_ENABLED=true` to the
same command. The intro's Sign in button offers prepopulated Worker, Engineer
and Admin sample aliases without Google login. Each visitor's sample changes
exist only in that page's memory and reset on reload. Conversation playback is
scripted text/animation, not live voice: no microphone, Gemini, CMMS, document
transfer or real account access. The public server still exposes no application
APIs, authentication or WebSocket endpoint; its browser policy blocks network
connections. This is separate from the protected plant workspace, not a way to
sign into it as another role.
The interface uses ordinary role and equipment labels with one small **Preview**
indicator, rather than repeating fixture terminology in each screen or reply.
Execution results still state when nothing was submitted; exact vendor names,
quoted evidence and internal scope/audit fields are never relabelled.

For the **complete application with public sample-alias sign-in**, use the normal
`npm start` / `src/main.ts` bootstrap with `DEPLOYMENT_MODE=cloud-run` and
`CLOUD_AUTH_MODE=prototype`. Opening `/` shows the landing page; selecting an alias
creates a real server session and opens the ordinary application, without Google
sign-in or browser-preview interception. Voice, shared requests/review, people,
approved documents/RAG and configured CMMS/Enterprise integrations use their
existing backend implementations. Role permissions, scope, confirmation, audit
and provider qualification still apply; Engineer access is not Admin access.
Alias sign-in does not impose extra AI quotas, voice-duration/question/connection
limits, application-session counts or database/plant/object-prefix naming rules.
It uses the configured shared backend, private originals, pinned model and approved
provider configuration. It does not work by switching flags on the voice-only container. See
[full-platform prototype hosting](docs/CLOUD_RUN.md#full-platform-prototype-with-public-aliases).

For **isolated voice only with public test aliases**, use `src/publicPrototype.ts`, not
the static landing server. It retains the existing microphone/PCM playback client
and Gemini Live bridge. Each voice connection has a private loopback backend and
disposable in-memory records; no plant APIs, credentials, documents or databases
are exposed. The role chooser discloses Gemini audio/question transfer.
The operator must explicitly provision a private quota bucket and prediction-only
Vertex permission for the isolated runtime, then set `LANDING_WORKSPACE_ORIGIN`,
`GOOGLE_CLOUD_PROJECT`, `PROTOTYPE_VOICE_BUDGET_BUCKET` and
`PROTOTYPE_VOICE_CAMPAIGN`. Start with
`node --import tsx src/publicPrototype.ts`.
The fixed campaign permits ten connections across restarts, at most three minutes
each and two concurrently, with twelve typed questions per connection. These are
usage bounds, not a monetary cap. Exhaustion/storage errors fail closed without
opening Gemini; changing the campaign is an explicit operator budget renewal.
Do not grant the runtime object deletion/overwrite rights or reuse a plant bucket.
Voice replies use the isolated registry/stock; plant-document answers remain
unavailable because this runtime has no approved document index. The other
workspace panels retain browser-local walkthrough data, not live integrations.
An optional `PROTOTYPE_VOICE_STAGING_ORIGIN` pins the service's `voice-fix` route
for qualification before changing public traffic.

For a **static sample-only prototype at the existing URL**, run only this
standalone server with an isolated, unprivileged runtime and no plant credentials,
database/model mounts or real application bootstrap. Real plant access is
unavailable at that URL in this mode. Changing IAP/public invocation requires
explicit operator approval; restore the protected boundary before restoring the
real backend. See [same-URL prototype hosting](docs/CLOUD_RUN.md#same-url-sample-only-prototype).

For the **same-URL public intro with a protected real workspace**, see the
opt-in Google web sign-in mode in [Cloud Run hosting](docs/CLOUD_RUN.md#same-url-public-entry).
The sample aliases enter immediately; real plant access still requires a
verified, currently admitted Google identity. Default IAP hosting is unchanged.

Configure `secrets.env` (git-ignored) using `.env.example`: set `PLANT_TENANT` and
`PLANT_SITE` for your authorised plant. Configure Gemini through Vertex AI or an API key,
and explicitly approve excerpt transfer before enabling grounded Gemini replies.
For local mode, only backend Gemini service credentials are needed; employee OAuth
setup is not required. Cloud authentication is configured separately as described above.

`CHAUKAS_ENV=preproduction` is the default. It uses `chaukas-mvp.db`, distinct from
the old sample databases. Use **Upload documents** in the header or the visible
**Plant documents** section below the voice interface. Choose the applicable equipment
and a text PDF, click **Upload**, then **Index**. **Ready for answers** appears only
after indexing succeeds. No manifest, checksum or review form is required.
Equipment must already have an authorised asset/model registration; missing scope
is reported rather than inferred from the PDF. The local operator can manage
documents without an account. New machine records require their real display names and line.
Existing machine records are not renamed by
this flow. No sample accounts, stock, specifications or manuals are inserted.
Use `http://localhost:8080/` for the real local microphone-enabled workspace and
uploads; `/?console` remains an alias. The explicitly selected role-switching sample
workspace is a simulation, not real voice or persisted ingestion.
Use a fresh database for each environment; do not point the MVP at a fixture store.
The database binds to one plant/site and rejects conflicting metadata. All requests
must use a loopback address; browser writes and WebSockets must originate from the
same localhost page. Do not tunnel/proxy this account-free server. Remote
`CHAUKAS_ENV=production` startup is refused. Plant-data onboarding, backups,
deployment access controls and factory-device validation remain release prerequisites.

On a Mac you can also double-click `start.command` in Finder: it installs on first run, starts the server and opens
the browser.

If your machine installs packages through a company feed: the lockfile pins every package to a version published
before 16 Oct 2026, because feeds often hold back brand-new releases. When you update packages, keep that in mind
(`npm install --before=YYYY-MM-DD` picks only versions older than a date).

Other commands (need the full `npm install`, which also brings the test tools):
```bash
npm test             # offline regression suite
npm run bench        # latency of our own stages (no model or network time)
npm run typecheck    # TypeScript check
npm run dev          # restart the server when a file changes
```
Never use real plant or patient data on a free-tier key.

### Developer-only fixtures

Historical `rag-demo`, `rag-data-demo`, `rag-browser-demo` and `rag-live-demo`
commands remain isolated regression tools, not the MVP entry point. Their sample
PDFs/plant contexts are intentionally labelled synthetic; no account-selection buttons
are exposed in the application.
`CHAUKAS_ENV=development npm run dev` retains the seeded development store.
Do not reuse those databases, identities or document approvals for a plant pilot.

## Layout
| Path | What it is |
|------|------------|
| `src/pipeline.ts` | the trust layer: propose, resolve, second listen, risk, read-back, confirm, execute |
| `src/resolve.ts`, `normalize.ts`, `fuzz.ts` | match spoken names to real records (aliases, fuzzy, phonetic, Hindi number words) |
| `src/secondListen.ts` | independent Gemini Flash listen on the saved clip, answers limited to real IDs (plus a mock for tests) |
| `src/vote.ts` | the slot vote: agree, unverified, split (ask which) or repeat, per machine, part and quantity |
| `src/risk.ts`, `readback.ts`, `confirm.ts` | tier policy, natural-number speech with safety digit breakdowns, challenges, fingerprint, reply classifier |
| `src/executor.ts`, `audit.ts`, `db.ts`, `seed.ts` | idempotent writes, audit trace, SQLite mock CMMS, synthetic plant data |
| `src/liveBridge.ts` | Gemini Live session: tool declarations, VAD settings, audio in and out |
| `src/operationalReply.ts` | typed local operational-language templates, with guarded dynamic translation fallback |
| `src/vocabulary.ts`, `src/modelUsage.ts` | bounded approved vocabulary, model-call/usage observations and route/metadata-qualified source-dated list-price observations; missing billing remains explicitly unpriced |
| `src/server.ts`, `src/main.ts`, `client/index.html` | HTTP + WebSocket gateway, entry point, browser client with a live latency readout |
| `src/genai.ts` | which route reaches Google: an AI Studio key, or Vertex AI signed in with ADC |
| `src/admin/routes.ts` | the Admin API under `/api/v1` (the engineer's side; owned by the second stream) |
| `docs/PROTOCOL.md` | the contract every client builds against; `npm run fake-worker` replays it live |
| `test/`, `scripts/bench.ts` | tests (vitest) and the local benchmark |

## Status
As of **9 Dec 2026**; implementation and bounded historical checks are not complete
end-to-end or acoustic qualification. See [latency evidence and gaps](docs/LATENCY.md).

| Part | State |
|------|-------|
| Matching, risk, read-back, confirm binding, executor, audit, VAD, timing | built and tested |
| Interruption invalidates a pending action; early "haan" ignored; data change forces re-read | built and tested |
| Trust layer step 1: real IDs only, slot vote, safety digit breakdowns, one order line per step, active confirmation, order card | built and tested with mocks |
| Speculative second listen (parallel with Live), on all speech since the last request | built and tested with a mock; real cost and gain unmeasured |
| Third voter (Chirp 3), behind a switch | not started (trust layer step 2) |
| Vertex AI route (no key; ADC, Cloud billing) | actual Gemini Live access verified using ADC and the configured project |
| Contract for other streams: `docs/PROTOCOL.md`, `npm run fake-worker`, `/api/v1` mounted, alias index reloads on a data-version change | built and tested |
| Gemini second listen (`GeminiSecondListener`) | actual Hindi synthesized audio resolved Press 14 through Vertex Flash; human-microphone/noisy-plant acceptance remains open |
| Live bridge (`src/liveBridge.ts`) | real Gemini Live tool calls, synthetic plant-document answers, transcripts and generated PCM audio verified |
| Browser client | basic normal-browser microphone question and spoken Gemini reply confirmed by the user; noisy-plant performance unverified |
| MaintainX clarification and native-voice comparison | bounded session-local missing-field/vote-split recovery; three native voices generated actual Hindi samples; synthetic recovery/cancellation verified without new tickets |
| Cloud Run full-platform prototype | deployed in `us-central1` with public sample-alias sign-in; synthetic/demo data, not production qualification |
| Gemini Enterprise advisory review | implemented separately from voice/RAG, with evidence/transfer consent, pinned sources/assistant and human review; enabled on the live service, not autonomous approval or proof every review succeeds |
| Proposed ADK approvals agent on Agent Engine | not implemented; distinct from the existing Gemini Enterprise advisory review |
| Plant-document RAG, page citations, approval/equipment/revision/access checks | local BGE-M3 CPU/SQLite implementation; selected synthetic excerpts grounded actual Gemini Live answers; account-free localhost access; Google RAG removed |
| Dialect memory (learn aliases from confirmed corrections, engineer approval) | index supports adding aliases; the learn-and-approve flow is not built |
| Voice undo, plant-system-down queue | not started (stretch goals) |

## Configuration
The second listener defaults to `gemini-3.5-flash`, with a separate
`SECOND_LISTEN_LOCATION=global` Vertex endpoint. The Live model keeps its own
`GOOGLE_CLOUD_LOCATION`; do not move Live to fix a second-listener region error.
`/stats` exposes the effective second-listen model, location and timeout.
Listener service errors appear in the per-turn trace and audit as errors, never agreement.
The bounded remaining-wait timeout is now 5 seconds: a real synthesized Hindi
voice run exceeded the previous 2.5-second limit. This trades a longer worst-case
wait for a usable verification window; a timeout is never agreement.
Default challenge/outage policy and the live demo exception are described
in [the confirmation contract](docs/VOICE_INTENT.md#confirmation-policy-and-demo-exception).
Actual plant latency/accuracy remain unmeasured.
An empty machine registry explicitly requests asset onboarding rather than asking
the worker to repeat a name that cannot resolve.

For an isolated second-listen voice check without plant documents or MVP writes:

```bash
CHAUKAS_ENV=development CHAUKAS_DB=:memory: RAG_ENABLED=false SECOND_LISTEN=true PORT=8084 npm start
```

Open `http://localhost:8084`, enable voice and say
"प्रेस चौदह बंद हो गई है। इसकी खराबी की रिपोर्ट दर्ज करो।"
Verify the readback names Press 14 and the turn's `/audit/:turnId` records
`second_listen: "agrees"`, `vote: "agree"` and `MCH-014` in `second_listen_raw`.
An `unverified`, timeout or error is not a verification pass. The database contains
synthetic assets and is discarded on Ctrl+C; real Gemini usage is billed normally.
Do not use `rag-live-demo` for this check: that fixture disables the second listener.

Environment variables (or lines in `secrets.env`), defaults in `src/config.ts` (see `.env.example`). Model names change
often across Google's docs: verify `LIVE_MODEL` and `SECOND_LISTEN_MODEL` before an
operator-approved model/configuration change; this documentation refresh runs no paid probes.
