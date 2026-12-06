#  The Chaukas contract

Everything a client needs: the worker's app, the engineer's screens, and the eval harness.

**This file is the agreement between the two streams.** Nothing outside `src/` reaches inside it; clients go
through the interfaces below. Changing any of them takes one commit that updates this file and both sides
together, agreed by both people first. See `PLAN.md`.

## See it before you read it

```bash
npm run fake-worker
```

Four complete sessions, no Gemini key and no microphone: an ordinary order, a disagreement between
listeners, an unverified write, and a lockout. It prints every message shape described below, produced by
the real pipeline. Read its output alongside this file.

---

## 1. The gateway WebSocket

`ws://<host>/ws?user=<worker id>`

One socket per worker. Language is inferred per worker turn through the Live
tool's `reply_language` metadata (`en`, `hi`, `mr`, `bn`, `ta`, `te`, or `und` to retain the last
language). English is the initial default. Language changes do not reconnect
or confirm an action. Binary frames are audio; text frames are JSON.

Wait for `ready` before real-time microphone input: headerless little-endian signed
PCM16, mono 16,000 Hz, nonempty even-length binary frames of at most 6,400 bytes
(20 ms is 640 bytes). Send speech and silence; automatic Live VAD owns the boundary
(default 650 ms silence). There is no input `activityEnd`/`audioStreamEnd` control.
Output binary PCM16 is mono 24,000 Hz. `playback_done` means actual output drain,
never input completion or consent. The app emits `turn_complete` with `final:true`
and `output:"audio"` only after response audio began and no tool call is active or
present in that Live message. Intermediate tool-call completion is suppressed even
after PCM starts. `output:"routing_error"` marks exhausted source routing with no
approved answer audio. A final generation marker is not a playback/hearing receipt.

The semantic `preview_request` tool accepts `show`, `confirm_machine`, `reject_machine`
or `cancel`, with turn kind `preview_request`/`correction` and operation `preview_request`
(cancel may use kind `cancel`). Machine/issue and optional priority quote are exact current
input spans. Priority is `NONE|LOW|MEDIUM|HIGH`; `priority_relation:set|remove` distinguishes
an affirmative value from removal of a previously supplied value. Explicit
`turn.reference:machine` may reuse current scoped fault identity/quoted slots.
Unique candidate acknowledgment selects only that connection/owner-scoped preview.
The emitted frame is:

```json
{"type":"request_preview","turn_id":"<tool turn>","submitted":false,"confirmable":false,"executable":false,"pending":false,"draft":{"machine":"<registered name>","issue":"<user facts>","priority":"MEDIUM"}}
```

Priority is omitted when unsupplied/removed. The accompanying `cmms_read` card has
provider `unsubmitted-preview`, title `Unsubmitted preview`, headline `Not submitted ·
not confirmable`, machine/issue/optional preview-priority fields and no action/idempotency
key. No internal review, CMMS write, pending confirmation or independent-hearing claim
exists. Preview audio is consumed; a real proposal requires the separate fresh-hearing,
readback, confirmation and engineer-approval path.

An exhausted interpretation repair emits visible `error` first, then
`{"type":"error_recovery","reason":"interpretation","authority":"error_only","language":"hi","text":"<authoritative template>","turn_id":"<tool turn>"}`.
The event additionally includes `voice:live`. The primary Live session speaks only
the approved recovery. Its PCM is bounded and buffered until completed transcription
matches the gateway text; an unverified or incomplete recovery is not released.
The app uses its ordinary PCM scheduler, but after actual drain reports
`{"type":"error_recovery_done","turn_id":"<same turn>","status":"played|unavailable"}`.
The server emits source delivery with status `complete/incomplete/superseded`; the
client's later receipt is informational. The server accepts its bounded outstanding ID once and emits
`error_recovery_delivery` with `authority:error_only`, `reported:true`,
`hearingVerified:false`. This informational receipt never calls `playback_done`.
No OS TTS or additional provider session is used for live recovery, and the client contains no
browser speech synthesis.
Final recovery generation emits `turn_complete` with `final:true,output:error_recovery`;
incomplete/timed-out recovery emits `output:recovery_error`. Intermediate tool-turn
completion is not final, and source delivery is not proof of listener hearing.

An unknown `discuss_fault` machine offers scoped names, never a guessed selection.
`machine_relation:unknown` advances list/visible-label help and then supervisor guidance.
A bare number may offer a single actual registered candidate; only the worker's explicit
choice identifies it. Second-listen suggestions use the same current clip, never its
transcript as authoritative text and never restored write evidence. A later write uses its
own clip and unchanged vote/readback/confirmation gates.
`SECOND_LISTEN_HINT_DIAGNOSTICS_ENABLED` defaults false. Its optional trace/audit note
contains only `status:ok|none|timeout|error|not_started` and `candidate_offered:boolean`,
with no audio, transcript or identity. Unlike detailed plan diagnostics it is safe to
enable explicitly in production. This PR does not enable it on a live service.

`VOICE_PLAN_DIAGNOSTICS_ENABLED=true` is development/local-only and defaults off.
It records actual selected safe enums and validation categories in existing trace/audit
events; private fields use length/SHA256/current-span offsets. It adds no raw production
logging or unauthorised debug endpoint.
Each failed semantic attempt emits an existing-format `trace` event with
`status:validation_failed` and `trace.notes.voice_plan` / `voice_plan_validation`,
before either `repair_required` or the visible exhausted error. Notes include only
redacted selected fields and static validation categories. Input context reports
audio/text mode, acoustic capture generation and whether the one pending repair
snapshot supplied validation text; it is not an identity or hearing claim.

For a language mismatch, preserve the browser transcript before reloading. Compare
`user_text`, the `language` event, `localized_reply` (approved wording), and
`assistant_text` (generated output transcription). An English operational `say` in
the database audit is not proof that English was spoken: localization happens later.
Full, unbounded conversation transcripts are not retained. Opt-in continuity connections
retain the bounded text context described below; legacy connections do not. An incomplete
breakdown intent must still call `report_breakdown`, using empty strings for
missing machine/fault fields. The gateway retains that action and asks one missing
field at a time in the worker's language; `converse` and free model clarification
are not substitutes. Required tool fields do not require inventing their values.

The established prose language survives equipment/part-name-only turns and numeric
replies, even if Live incorrectly labels an English equipment name as an English
conversation. A genuine conversational language switch or explicit preference
still changes the reply language; identifier pronunciation remains independent.

On a fault turn, Live can propose its own short interpersonal acknowledgement alongside
the tool call. The gateway accepts it only in the current language and from a
bounded vocabulary that cannot express plant facts, instructions, identifiers,
questions, diagnoses or guarantees. Rejected wording is audited without its content;
the gateway omits it rather than delaying safety advice. No additional model call is
needed. Affirmative smoke, fire or spark reports prioritise gateway-owned safe-distance
and immediate supervisor/site emergency-team guidance, not routine timing questions.
This also applies when a hazard is mentioned later or the machine is unknown; the
urgency stays with that discussion even if a later detail replaces its description.
Later observations are acknowledged rather than repeating the same emergency message
on every turn; the safety reminder remains available when there is no new detail.
Urgent discussion does not wait for document retrieval. After reconnecting, the
next discussion turn repeats the safety advice instead of assuming it was heard.
This is general personal-safety escalation, not a diagnosis, machine-operation
instruction, or physical clearance. Negated and synthetic/demo/test observations do
not assert a live emergency. A maintenance request or recorded history is not emergency help.

An explicit contextual request such as "आप रिक्वेस्ट बना दीजिए" retains the scoped
discussion. When usable native audio for every discussion turn is still available,
the gateway combines it with the new request and independently rehears the whole
clip. The current worker, scope, exact registered machine, quoted observations,
transcript, intent and fault must agree. Each retained clip stays bound to its
original native input; late transcript changes, corrections, cancellation, new
unhandled speech, scope changes, disagreement or expiry invalidate the shortcut.
Qualifiers such as synthetic or test from the fault discussion must remain in the
quoted issue; otherwise the worker is asked for a complete statement.
On a simple contextual request, an observation copied verbatim from the retained
discussion is not treated as a new claim; invented or changed observations still fail validation.
If an observation quote fails validation, the single internal repair receives the current
worker transcription as untrusted text to quote; it does not create new hearing evidence.
Audio is kept only in the live session, for at most 120 seconds and within the
configured clip-size limit. The regular readback and fresh confirmation remain
mandatory. If any evidence is missing or uncertain, the gateway recaps the known
facts and asks for a complete machine/problem statement instead; remembered text
alone never authorises a write.

During read-only fault discussion, a current explicit report command takes precedence
over continued diagnosis, even if Live chooses a discussion, clarification,
browsing or read-only question tool. Hindi commands after the machine or symptom, including "रिकॉर्ड दर्ज
करो", enter the existing report workflow rather than becoming an onset or machine
name. Recovery uses only an exact registered alias in the current statement;
missing facts still require clarification. If no issue field was supplied, the current
fault statement is retained in its own words, minus the separately resolved machine
name, not reconstructed from earlier discussion.
Negated and explanatory commands do not initiate this transition. Active pending
or executing actions, independent hearing, complete readback, confirmation and
engineer/vendor approval gates remain unchanged.

Scoped equipment browsing also recognises Hindi "लिस्ट" and Marathi equipment and
category questions. Browsing does not select a machine or authorise a report.
Plain Hindi/Hinglish enumeration, including "plant me konse konse assets hai",
uses the scoped registry even when Live proposes a document-source tool. Explicit
manual/document questions are not rerouted. Routine read/clarification receipts and
correlation IDs remain in browser diagnostics, not the primary conversation UI;
actual internal/vendor receipts and uncertain submissions remain visible.

Reviewed Marathi operational templates cover clarification, fresh reads, complete readback,
confirmation/cancellation, errors and receipts without a translation-provider call. Verified fault
words stay unchanged; different-script faults are labelled as original wording, not guessed translations.
Read-only fault-discussion prompts are also templated in Marathi, including missing-guidance
and unknown-machine branches. Relative timing such as "पाच मिनिटां आधी" advances onset
collection without authorising a report or physical action.
An exact registered equipment name alone cannot fill the fault field. Dynamic untemplated replies
still use guarded translation. If presentation fails after dispatch, the tool retains the actual
operation `status` and adds `operation_status` plus `reply_status: "unavailable"`; the panel receipt
remains authoritative. No mutation is retried. Before readback, translation failure invalidates pending
confirmation and returns an error. Audit/model diagnostics record bounded failure name/code/HTTP
status without raw provider bodies or additional transcripts.

Confirmation evidence failures share the normal unclear-reply budget. With the
default two retries, the third failed attempt cancels the unconfirmed request;
no submission occurs and a fresh complete readback is required to start again.
Recovery names the expected registered machine and its separate safety digits,
not an unapproved abbreviation. Reviewed `bara` and `barah` both mean twelve;
`bada`/`बड़ा` (big) and arbitrary prefixes such as `compress` are not number/name
aliases. Whole-word identity, negation and both-hearing checks still apply.
Privacy-preserving confirmation-denial audit records expose failure categories
(audio, native source, second-listen status/confidence, capture change, identity
or wording mismatch), retry count and playback state, without adding transcripts.
Continuing PCM is not itself authorization or a new intent. A new acoustic
capture can veto in-flight confirmation; energy alone cannot distinguish noise
from superseding speech, so that veto remains conservative.
The existing **Accessibility: keyboard alternative** can start a new request
when microphone input remains unreliable. It still requires the complete
readback and explicit identity confirmation; it is not an automatic-submit path.
Laptop/external-speaker echo has not been qualified: browser AEC settings and two
Gemini hearings do not establish speaker identity or removal of local playback.

An explicit synthetic native Hindi/English/Hindi diagnostic uses isolated SQLite,
never a vendor executor, and does not change the default noise evaluation scenarios:

```bash
node --import tsx scripts/noise-eval.ts --fixtures .cache/language-sample greeting_hi,greeting_en
LIVE_CUSTOM_VOCABULARY=true node --import tsx scripts/noise-eval.ts --live .cache/language-sample language_switch
```

Generate `missing_breakdown` in the same directory and select
`missing_breakdown,language_switch` to also test a Hindi breakdown request with
both details omitted. These explicit diagnostics fail on incorrect action routing,
lost clarification context, mismatched approved/generated wording or language, or
any record creation. `native_output_transcriptions` includes raw model text that
may have been rejected by the source gate; only `output_transcriptions` describes
text forwarded as sourced output.

Its output includes per-turn localized replies and generated output transcriptions,
in addition to the actual tool arguments. Synthetic success is separate evidence
from a reported human microphone incident; Roman-script input is not necessarily English.

### Extended CMMS tools and results

`read_cmms` accepts `operation` from `asset_details`, `asset_history`,
`find_tickets`, `ticket_details`, `part_storage`, `technicians`, `pm_schedules`,
or `checklist`. Supply exact scoped `machine`/`part` as applicable and the
worker-provided decimal-string `ticket_id` for ticket/checklist reads. Optional
`status`/`priority` filters use vendor enums. These are fresh CMMS reads, not
retrieved PDF facts; storage requests must not route to stock-only answers.

Work-order searches and legacy `list_work_orders` accept `spoken_detail:"list"`
(actual returned titles/status/priority) or `"details"` (start the first record).
`ticket_details` speaks substantive fields by default. Ordinary short search summaries
offer voice drilldown instead of requiring a screen.

`read_record({action,record_number?,ticket_id?})` is **read-only**. Actions are `list`,
`details`, `next`, `previous`, `issue`, `notes`, `status`, `priority`, `timestamps`,
`repeat`, `continue`, and `refresh`. List positions are one-based; vendor IDs are
never guessed from positions. The connection retains the actual scoped IDs/order,
selection and current field/chunk for the active voice channel, bound to identity,
user, provider and master-data version. A different connection cannot inherit them.
Detail/field/repeat/continue requests GET the exact ticket and comments afresh and
recheck its machine/site/organisation. Changed source requires an explicit `refresh`;
deleted/moved records never silently select a replacement. Multiple unselected records
require a position/ID or spoken list. A newly refreshed list clears selection.

Record titles/descriptions and notes are quoted source data, not inferred faults,
repair proof or executable instructions. Known enum labels are localized; source
prose remains in its original words. Speech preserves every requested field in bounded
sections (at most 540 Unicode characters of body per section, plus short navigation
scaffolding). Say `continue` for remaining sections or `next` for the next record.
No automatic continuation, hidden truncation, or claim that all details were spoken.
Complete approved output acknowledges a section; incomplete provider speech leaves
it available to `repeat` or `continue` without advancing. These are source-output
checks, not proof of human listening or browser-speaker playback.
`cmms_read` still carries the full underlying result, optionally with `spoken_section`
metadata; the panel is a companion, not required for navigation.
Inherited read IDs are never used to fill a write. Mutations still require explicit
worker record IDs/values, full readback and all existing audio/confirmation gates.

`manage_cmms` supports `add_ticket_note` (`ticket_id`, original `note`),
`set_ticket_status` (`ticket_id`, `value` in OPEN/IN_PROGRESS/ON_HOLD),
`set_ticket_priority` (`ticket_id`, `value` in NONE/LOW/MEDIUM/HIGH), and
`assign_technician` (`ticket_id`, exact existing `technician_id`),
`update_pm_schedule` (`schedule_id`, `location_id`, `value` as first due date
`YYYY-MM-DD` explicitly at midnight UTC, or exact `YYYY-MM-DDTHH:mm:ss.SSSZ`
UTC timestamp with the non-midnight clock explicitly heard as `at HH:mm[:ss[.SSS]] UTC`),
and full-order `reserve_parts`/`consume_parts`
(`ticket_id`, `location_id`, `all_parts:true`, complete `parts` array with exact string
`part_id` and integer `quantity` for every already attached item). PM and inventory
writes are limited to explicitly synthetic demo records, not production authority.
It also recognizes unsupported checklist completion/internal request operations so their actual limits
are explained instead of fabricated successes. See [MaintainX boundaries](MAINTAINX.md).
Enabled mutations require a full readback and fresh native/secondary evidence
for the exact ticket or schedule ID. Record-ID confirmations use only exact digits/digit
words, never fuzzy numeral normalization. A field change also carries the
expected old value and fresh preflight snapshot; this is not external atomic CAS.
Schedule readback retains all affected assets, dates/UTC and unchanged recurrence; inventory
readback retains the full item/quantity/location set, original stock and whole-order stage effect.
Partial-item instructions cannot authorise a full-set transition. Stale stock, critical items,
unknown quantities and conflicting postconditions block or remain unknown, never fall back to zero.

Extended reads emit the existing `cmms_read` event with:

```json
{"kind":"cmms","title":"part_storage","subject":"registered part name","headline":"short sourced summary","fields":[{"label":"storage","value":"R1/BIN-01"}],"rows":[{"id":"123","label":"record label","value":"recorded detail"}]}
```

The browser renders every field/row as text, never source HTML. Short summaries
use structured `speech` facts. Requested record details read the actual stored title,
description, notes and available timestamps in bounded sections, with recorded-state
labels and voice navigation; they do not invent procedure prose or require the panel.
Number speech has explicit semantic roles, independently of the surrounding prose language.
Identifiers (ticket/vendor IDs, bearing/model codes, bin codes and leading-zero identities)
default to **individual English digits**: `6206` is `six two zero six`.
Quantities, counts, thresholds and recognised trailing machine ordinals use proper
English cardinals by default: `24` is `twenty four`, and `Demo Pump 12` is `Demo Pump twelve`.
An unknown/code-like equipment label stays an exact identifier, not a guessed ordinal.
The same typed helpers cover legacy stock/open-order replies, record navigation,
machine browsing, complete write readbacks, challenges and receipts. Exact calendar dates
use month/day/year speech; timestamp instants explicitly use UTC hours/minutes/seconds,
including nonzero milliseconds. Signs, fractional zeros and code separators are retained;
raw IDs never pass through numeric coercion.
Routine name-based stock/history replies omit unsolicited vendor IDs; set optional
`include_record_id:true` on `check_stock`, `list_work_orders` or `read_cmms` when the
worker explicitly asks for IDs/numbers. Exact part-ID queries also speak the found ID.
The current native utterance preserves explicit ID requests even if the model omits
the read flag, and supplies number-preference text instead of a model paraphrase.
Required write-confirmation IDs and full affected quantities are never omitted.
Full raw IDs, labels, fields and recorded-history caveats remain
in the panel; a recorded status is never evidence that physical work was performed.
Read-result completion accepts only the approved number words or an exact numeric
transcription of those words at the same position. Identifier `two four` cannot become
cardinal `twenty four`, or vice versa; changed values, signs, status words, extra claims,
missing leading zeros and omissions still fail. Unstructured fault/note prose is not
reinterpreted: only numbers with explicit known quantity units become cardinals; ambiguous
numbers remain identifier-oriented and the source's wording/negation is retained.
Mutation readbacks retain full semantic detail, exact record-ID challenges and unchanged
confirmation authority. Quantity challenges additionally accept the exact generated cardinal
for their expected value, not a fuzzy parse of arbitrary number prose.

`set_number_speech({text,field,language,turn})` uses canonical
`identifierLanguage|numberLanguage` and `en|hi|mr|bn|ta|te` choices from Live's semantic
interpretation. Legacy `set_number_speech({text})` processes explicit requests such as "ticket number Hindi mein
bolo", "I cannot understand English digits, Hindi mein repeat karo", or "return to English
digits". It changes only this connection's identifier-digit language. Explicit "quantities
in Marathi" changes ordinary-number language separately. Supported choices are English,
Hindi, Marathi, Bengali, Tamil and Telugu; unsupported or ambiguous choices ask for
clarification. Speaking Hindi alone changes neither preference. A number-language request
never changes surrounding prose language. A fresh scoped read repeats the retained read
context; missing/expired context asks for the record instead of replaying stale facts.
During a pending write the same canonical action/fingerprint is retained, but all readback
steps and playback/confirmation freshness restart. Preference/repeat is never approval.
Protected operational translation retains the already chosen digit/cardinal language;
worker input languages and unrelated document translation remain unchanged.

Receipts distinguish `kind:"note"` (comment ID plus
`ticket_id`), `kind:"ticket_update"` (ticket ID), `kind:"schedule_update"` (schedule
record ID) and `kind:"inventory_update"` (ticket ID) from newly created work orders.
None proves physical repair, authenticated speaker identity or engineer approval.
Read-only recovery for all expanded operations is
`node --import tsx scripts/maintainx.ts reconcile-operation <correlation_id>`;
it may update the local ledger but never sends a vendor mutation.

An empty native `turnComplete` after a tool call is not completed read speech.
The read watchdog remains armed until actual response audio/text arrives; it
still fails on 20 seconds of silence, 90 seconds total, or mismatched/incomplete
approved words. It neither retries a mutation nor marks a readback as played.

### The client sends

The browser connects to `/ws?user=raju&time_zone=Asia%2FKolkata` using its
automatically detected timezone, not GPS. The server validates the timezone;
missing values use UTC, while invalid values produce an explicit error and close.

Optional `voice` selects a supported Gemini Live prebuilt voice (empty means model default);
`voice_style` is `conversational` or `steady`. Invalid settings produce an error and close.
`audition=1` opens a sample-only connection: ordinary text, microphone binary frames and plant tools
are refused. Samples have their own language setting; normal conversation language remains automatic.

### Conversation continuity

The normal UI connects with `conversation=new`, receives an opaque 48-hex ID, and
uses `conversation=<id>` on Resume/reconnect. Audition sockets never attach a conversation.
The ID alone grants no access. Each attach requires the same application-session hash,
worker subject, tenant/site, current identity and master-data/provider fingerprint.
A replacement connection atomically takes ownership; old owners cannot save or execute,
and cloud input/output still requires current authorisation. No provider session-resumption
handle or executable tool history is restored.

`pause_conversation` stops browser capture/playback immediately. The gateway snapshots context
before resetting its live session, then sends `conversation_paused` only after durable save
and closes the provider/socket. While a confirmed operation is executing it instead sends
`conversation_pause_pending`: the mic stays off and the existing receipt connection remains
open. Pause is not cancellation. The UI auto-pauses after two minutes without conversational
activity, excluding request processing and playback, and whenever hidden. It cannot identify
who is speaking; nearby speech while capture is active can still count as activity. Returning
to the page requires an explicit Resume tap.

`conversation` carries `id`, `resumed`, `expires_at` (epoch milliseconds), `turns`,
optional non-executable `draft`, and optional `submission` (`key`, `state`, saved `result`).
Turns contain `role`, `text`, and original epoch-ms `at`. Assistant text is the generated,
gateway-authorised reply, **not** playback/receipt acknowledgement. Restored context is
untrusted model background, never current speech, evidence, approval or permission to write.
The gateway refuses historical-context tool requests before new worker input. Pending
actions, confirmation challenges, independent-hearing clips, playback acknowledgements,
navigation delivery tokens and source caches are not restored. Symptom evidence is invalidated;
operational/document reads must refresh. Relative symptom onset keeps its original observation
timestamp, not the reconnection time. Retained drafts require the worker's complete request
again and the normal independent-hearing/readback/fresh-confirmation gates.

Before execution, a durable submission marker records the existing exact idempotency key.
Resume checks internal-request, local-record or verified CMMS ledgers by that exact reference,
without calling a create/update API. A saved receipt is historical, not current vendor status.
If no verified saved result exists, the outcome remains unknown and new writes are blocked;
inspect/reconcile it through the existing authorised workflow rather than retrying the write.
A late in-flight completion may settle only its own marker, never overwrite a new owner's context.

`POST /api/v1/conversations/<id>/end` deletes the caller's retained context and fences an active
local connection. Ending cannot undo an existing business operation. Logout revokes all context
for that application session. Access expires at the earlier of the application-session expiry
or eight hours from creation; resume does not extend it. Expired rows are deleted on attach and
by a one-minute cleanup task while the service is running. When scaled to zero, expired rows
remain inaccessible and are removed after the next startup/cleanup; this is not a storage-backup
erasure guarantee. Browser session storage holds only the ID. A lost ID cannot be discovered
or resumed through the UI.

Storage keeps at most 24 turns of 3,000 characters each, a bounded symptom/draft object and
language/number preferences, with a 120,000-character total context limit. There is no raw-audio
archive. Malformed, expired, changed-scope or failed-save context produces `conversation_error`,
never a silent fresh conversation. Another owner produces `conversation_replaced` and stops
the old page. Explicit End can clear one's own changed-scope conversation. A failed save means
only earlier completed saved turns may survive.

PostgreSQL requires additive migration **6** and the updated runtime grant for
`voice_conversations` before rollout (`npm run migrate:postgres` with the existing migration
identity/runtime-role settings). Runtime still cannot perform DDL or mutate schema/identity
policy. Apply and verify this deliberately; unlike the previous release, this is not
an image-only change.

### Connection frames

| Frame | Meaning |
|-------|---------|
| binary | PCM16, mono, 16 kHz, little-endian. Send as it is captured, roughly 20 ms per frame |
| `{"type":"audio_frame","selected":"<base64 PCM16>","raw":"<base64 PCM16>"}` | Selected and original PCM16 mono16kHz, aligned equal lengths. Requires `RNNOISE_CANDIDATE_ENABLED=true` or `AUTOMATIC_PROGRESS_INTERRUPTION_ENABLED=true`, local or authenticated cloud; never accepted by audition sessions. Noise reduction off sends original audio on both channels. Both forms are bounded to 6400 bytes and require whole samples. Invalid/disabled frames emit an error, never fall back silently |
| `{"type":"text_input","text":"..."}` | A typed user turn to the connected Gemini Live session, without microphone capture. Nonempty text, at most 3000 characters. Uses the same tools and action gates; invalid/unsupported input emits `error` |
| `{"type":"weather_location","request_id":"...","location":{"latitude":0,"longitude":0,"accuracy":100,"observedAt":0}}` | Illustrative shape only: respond to an active location request with a browser-permissioned fix and actual epoch-ms timestamp. Matching request ID is required; late/unknown IDs are rejected. Finite coordinates, accuracy 0-10000 m, age at most five minutes and clock skew at most one minute; rounded to three decimals. Gateway/weather-only context, never a Gemini tool argument |
| `{"type":"weather_location","request_id":"...","location":null}` | Acquisition denied, unavailable, timed out or disabled; resume the same weather call with honest city clarification |
| `{"type":"weather_location","location":null}` | Clear the connection's fix and cancel in-flight coordinate-based weather lookup/translation |
| `{"type":"playback_done"}` | The audio queue drained. **Required.** A confirm is ignored until the read-back has actually finished playing |
| `{"type":"progress_done","request_id":"CH-...","playback_id":"1"}` | Separate progress audio finished or was manually stopped. Releases only its microphone/audio lease; never confirms or completes a readback. Playback ID prevents a stale completion from releasing a newer announcement; omitted ID remains compatible with older clients |
| `{"type":"progress_interrupt","request_id":"CH-...","playback_id":"1"}` | Opt-in speech-triggered interruption of the exact active announcement. Wait for a matching accepted `progress_interrupted` before forwarding bounded onset audio. Does not acknowledge playback, cancel/replay a submitted operation or grant action confirmation |
| `{"type":"client_latency","ms":812}` | Measured end of speech to first audio back. Optional, feeds `/stats` |
| `{"type":"voice_sample","language":"hi"}` | Request reviewed sample text in an audition-only connection. No microphone or plant action |
| `{"type":"prepare_voice_change"}` | Request permission to replace the connection. Rejected during dispatch; otherwise clears pending action/clarification and closes the old connection. Never replay its confirmation |
| `{"type":"pause_conversation"}` | Durable pause of a continuity socket; wait for `conversation_paused` or the explicit pending/error event |

`playback_done` is not optional politeness. Chaukas ignores a "haan" that arrives before the read-back
finished, because a worker cannot have agreed to something they have not heard.

### The server sends

| Frame | Meaning |
|-------|---------|
| binary | PCM16, mono, **24 kHz** audio to play. Note the rate differs from the input |
| `{"type":"ready","model":"..."}` | The Live session is open |
| `{"type":"voice_capability","capability":"custom_vocabulary","status":"setup_accepted","phrase_count":12}` | Optional approved vocabulary setup was actually acknowledged by `setupComplete`; not an ASR-accuracy or speaker-authentication claim. Default status is `disabled` |
| `{"type":"order","card":{...}\|null}` | The pending order, or `null` when nothing is pending. See below |
| `{"type":"user_text","text":"..."}` | Transcript of the worker, as it arrives |
| `{"type":"assistant_text","text":"..."}` | Transcript of what Chaukas is saying |
| `{"type":"localized_reply","language":"hi","text":"...","original":"..."}` | Validated translated tool reply and original text. Optional `source:"template"` identifies a reviewed typed local reply; original citations stay unchanged |
| `{"type":"language","language":"mr","mode":"auto"}` | Inferred reply language for this turn, not a user-selected setting |
| `{"type":"answer_source","workflow":"general","status":"answer","text":"..."}` | General/current answer provenance, separate from plant-document evidence; clears stale PDF citations. Weather also includes provider, location, `temperature_c`, `as_of`, `retrieved_at` and `source_url`. Clock replies use `workflow:"clock"`, `time_zone`, `as_of` and `retrieved_at` |
| `{"type":"weather_location","status":"enabled"}` | Location-control acknowledgement: `enabled`, `cleared`, `expired` or `error` (with `message`). Never echoes coordinates |
| `{"type":"weather_location_request","request_id":"..."}` | Automatically acquire one browser-permissioned fix for an eligible weather question without a city. No extra application confirmation. Gateway waits at most twenty seconds; browser fix timeout is fifteen seconds |
| `{"type":"weather_location_cancel","request_id":"..."}` | Invalidate pending acquisition; do not send any late fix for this ID. Issued on new question, timeout, failed acquisition or disconnect |
| `{"type":"interrupted"}` | The worker spoke over the reply. Sent before any other interruption bookkeeping. Synchronously stop and discard every queued reply, recovery and progress buffer, reset the schedule, and ignore completions from discarded audio; never send `playback_done`/`error_recovery_done` for it. The server has already invalidated any incomplete readback, so it cannot confirm a write |
| `{"type":"turn_complete"}` | The model turn ended. When the queue drains, send `playback_done` |
| `{"type":"trace",...}` | Per-turn timings and the decision, for debugging |
| `{"type":"latency","name":"...","ms":12.3}` | A single measurement |
| `{"type":"work_status","request_id":"CH-...","turn_id":"...","sequence":1,"stage":"resolving","elapsed_ms":12,"timestamp":"..."}` | Actual backend stage and monotonically increasing connection sequence. Ignore stale events; submitting/reconciling pins the request |
| `{"type":"receipt","request_id":"CH-...","turn_id":"...","kind":"query","state":"answered","provider":"Chaukas","operation":"check_stock","timestamp":"..."}` | Query/request trace proof, not a CMMS ticket. Verified MaintainX work orders instead include `kind:"work_order"`, `state:"confirmed"`, `record_id`, `vendor_status`, `machine` and `correlation_id` |
| `{"type":"cmms_read","provider":"maintainx","turn_id":"...","observed_at":"...","result":{"kind":"stock","label":"Bearing 6205","recordId":"21004210","quantity":0}}` | Verified read-result panel, separate from spoken completion. Stock identifies the found record even when quantity is zero. `kind:"orders"` carries machine and every returned order ID/issue/status; concise speech offers voiced drilldown, while requested details are read in bounded sections. The panel is optional, not a prerequisite |
| `{"type":"progress_availability","language":"hi","status":"warming"}` | Fixed native audio warmup is `warming`, `ready` or `error`; not plant work or an operation outcome |
| `{"type":"progress_audio","request_id":"CH-...","playback_id":"1","stage":"fetching_live_data","text":"...","data":"..."}` | Base64 PCM16 mono24kHz approved progress, separate from normal binary/readback audio. Does not contribute to answer latency or playback completion. Not emitted by the default gateway: spoken progress from a separate Live session was removed so only the main voice speaks; the message is retained for a future main-voice progress speaker |
| `{"type":"progress_cancel","request_id":"CH-...","playback_id":"1"}` | Stop only this announcement immediately |
| `{"type":"progress_interrupted","request_id":"CH-...","playback_id":"1","accepted":true}` | Exact interruption accepted and progress microphone lease released. A stale/disabled request returns `accepted:false`, not an authentication failure. Only matching current-generation client audio may resume |
| `{"type":"progress_error","request_id":"CH-...","message":"..."}` | Spoken progress failed; keep showing actual request status, never substitute client TTS or claim success |
| `{"type":"submission_state","in_flight":true}` | Disable voice replacement/new actions until the final submission result. Pause may stop microphone capture while retaining this receipt connection |
| `{"type":"voice_change_ready"}` | Pending confirmation is cleared; open a fresh connection with the selected voice |
| `{"type":"voice_change_rejected","message":"..."}` | Submission is in flight; keep its connection and wait for the recorded result |
| `{"type":"error","message":"..."}` | Something failed. Show it; do not fail silently. `connection_closed:true` means the Live session ended: stop stale audio/socket state and reconnect for the next question |
| `{"type":"access_denied","message":"..."}` | Nonlocal/cross-origin connection rejected; stop audio and use the Chaukas localhost page |

### The order card

Sent on every `order` event. This is the full detail; the audio carries only what is being read back now.
Show it in large type: a worker who misses a word in plant noise can still read it.

```json
{
  "title": "Breakdown report",
  "tier": "write_reversible",
  "step": 0,
  "steps": 1,
  "lines": [
    { "label": "Machine", "value": "Hydraulic Press 14", "step": 0 },
    { "label": "Problem", "value": "hydraulic leak",     "step": 0 },
    { "label": "Part",    "value": "Bearing 6205 × 2",   "step": 0 }
  ],
  "confirm": "Say \"haan\" to confirm",
  "check": "agree"
}
```

| Field | Meaning |
|-------|---------|
| `tier` | `read`, `write_reversible` or `safety_critical`. Safety-critical goes to an engineer after the worker confirms |
| `step` / `steps` | Which order line is being read back now, of how many. Bold that line, fade the rest |
| `lines[].step` | Which step each line belongs to |
| `confirm` | What the worker must say. Either the confirm word or an active challenge ("Say the machine number to confirm") |
| `check` | `agree` if a second opinion confirmed the hearing, `unverified` if none did. Worth showing: it is why the challenge is stricter |

---

## 2. What Chaukas returns to Gemini Live

Every tool call is answered with `{status, say, instruction?}`. **Only these three keys cross that wire.**
Live says `say` word for word and follows `instruction` when present. Everything else the pipeline returns
stays in the gateway and reaches the browser as events.

Voice output requires a nonempty authorised tool reply. A direct model answer
without one is suppressed and produces an `answer_source` error with
`workflow: "unresolved"`. Intermediate Live tool-call completion markers are
not forwarded as playback completion; `turn_complete` follows the actual
authorised audio turn, so a readback cannot complete on an early tool marker.

Number pronunciation is presentation-only. Identifiers default to English individual digits;
ordinary values default to English cardinals (`कंप्रेसर twelve`, quantity `twenty four`).
Verified operational metadata supplies protected pronunciation overrides for translation;
arbitrary fault/document text is not reinterpreted as equipment or quantity.
Canonical action IDs, order-card values, fingerprints and listener/confirmation checks are unchanged.
The `localized_reply` event contains the final authorised speech text, which can differ from canonical
audit/readback text. Leading-zero identities and alphanumeric part/model codes keep exact digit order.
Ticket IDs remain digit-oriented even when quantities use cardinals. Explicit connection-local
number-language preferences preserve that distinction. Full raw receipts remain on screen.
Exact expected quantity-cardinal spellings are accepted without weakening record-ID challenges,
independent source verification or active confirmation.

MaintainX now always uses active machine repeat-back, even with slot agreement. All expected numbers must
match exactly; unrelated background prose, another equipment family and extra numbers do not satisfy it.
Measured PCM shorter than 300ms, RMS below150, or clipped fraction at least10% cannot corroborate a request
or confirm a write. At least300ms of nonquiet 20ms energy frames are also required, so VAD preroll/trailing
silence cannot make a200ms fragment usable. Nonquiet background padding/noise-only audio CAN pass
this energy heuristic; semantic/readback gates remain essential. It is not measured speech or speaker identity.
Audio-origin confirmations also need current measured evidence; typed input remains
explicitly separate. These vetoes are not a speech/noise classifier or speaker authentication.
For audio `user_reply`, native wording is bound to the gateway capture generation and saved clip
sequence, not a global last transcript. It is a semantic-loss/negation veto, never a replacement
positive authorization. A separate second-listener call transcribes the whole corresponding saved
clip, including discussion/negation. Missing, partial, stale, late-changing or contradictory
evidence yields clarification and consumes that attempted clip; late text cannot rescue it.
Tool text still passes the existing exact challenge, full playback and fingerprint gates.
Status/correction/cancellation must also agree with corresponding evidence; native wording
alone cannot authorize or cancel a different turn. Setup acknowledgement is not proof of
transcript completion: the observed endpoint omitted `finished`, so complete captured audio is
checked separately rather than inventing that marker. Shared ASR/model errors remain possible.
Denial diagnostics distinguish unbound/consumed clips, empty/partial/changed native
transcripts and a changed acoustic generation. An acoustic generation can change before
a new complete clip exists; background or own-playback energy can therefore cause safe
abstention, not proof of a new speaker or intent. Source-only invalidation no longer
blames a correctly matched equipment name: Hindi/Marathi recovery asks for a whole
new answer after speech ends, explains the separate keyboard/new-request option,
and retains cancellation and the same bounded retry limit. These diagnostics do
not reconstruct the original recording or relax any source/capture/negation gate.
Request second-listener results include intent and bounded numeric confidence. Confirmation hearing uses
a smaller whole-clip transcription and scoped machine-ID schema rather than extracting a new intent or
parts; it does not see Live's answer. Missing/invalid evidence, confidence below0.5, errors and
unregistered IDs abstain. High confidence never overrides disagreement.
The underlying request has an abort budget of at least15s (or configured remaining-wait duration if longer);
the default remaining wait is eight seconds. After full readback playback, a usable confirmation clip starts
its second hearing as soon as the gateway detects its end; source, capture and wording vetoes still apply.
No retry follows request-budget cancellation.

Fault evidence includes original-language `issue` words. A bounded English/Hindi/Roman-Hindi
fault/component/polarity comparison asks for clarification on supported contradictions, including
oil versus water, an added valve and `nahi`/`no`. It is not complete semantic verification for all
faults or languages; unknown/shared model errors still require the full worker readback.
Corrections keep the original action and unaffected slots but invalidate old confirmation.
Explicit numbered cancellation cancels rather than treating the equipment number as approval.

`LIVE_CUSTOM_VOCABULARY` defaults off. When opted in, setup uses typed
`AudioTranscriptionConfig.customVocabulary` with `VERBATIM`, at most 64 approved registry/alias
phrases, each at most 120 characters and 5000 aggregate characters. Vocabulary is a connection
snapshot, not a live stock cache. Setup acceptance does not establish ASR improvement.

`RNNOISE_CANDIDATE_ENABLED` also defaults off at the server. When enabled, noise reduction starts
automatically with voice in local and cloud mode, without an end-user option. The actual synchronous RNNoise 0.2 worklet processes 480 samples at 48 kHz, then the client
resamples both selected/original frames to 16 kHz. Live and second listen receive the same selected
PCM. Acoustic vetoes are computed on original browser-captured PCM before RNNoise (after whichever
AEC/noise-suppression/AGC the browser applied), so the candidate cannot erase clipping/quiet/short
evidence. The initial overlap-add output is dropped; each subsequent selected frame is paired with
its actual preceding raw frame, retaining the engine's 10 ms algorithmic alignment.
Actual browser settings are in collapsed Audio details, not a cloud-hidden developer panel. Unsupported
rates/processor failures stop capture explicitly, without silently reverting to another stream.
With automatic interruption off, progress pauses both channels and discards partial buffers; use
the explicit interrupt control, wait for echo-tail suppression, then repeat.
`AUTOMATIC_PROGRESS_INTERRUPTION_ENABLED=true` starts automatic progress interruption with voice;
there is no end-user option. The server flag is its independent off switch. It independently loads the
same neural worklet for speech probability (without forcing noise suppression). At least 150 ms
of sustained high-probability speech, an adaptive noise floor and a delay-tolerant progress-PCM echo
check are required, not arbitrary audio energy. The echo check searches up to 650 ms of delay and
rejects strongly correlated output; this is not physical-room or speaker authentication.
The client retains up to one second of selected/raw onset in memory, stops queued progress sources,
and requests the exact playback handshake. Audio is held for at most 1.5 additional seconds,
2.5 seconds total, before explicit discard/repeat. Only a current accepted response releases it,
in ordinary bounded frames. Stop/logout/reconnect/voice replacement, supersession,
overflow or timeout discard retained speech explicitly. Intervening old-result primary bytes
cannot silently clear the pending onset: they are suppressed until its handshake resolves,
without acknowledging playback. Stale responses cannot replay retained speech. No audio is persisted.
The handshake invalidates any non-executing pending action's old readback authority; it never
calls `playback_done`, advances an undelivered page or replays an in-flight write.
With the flag on, verified page generation alone no longer marks delivery: its callback
waits for the actual browser playback acknowledgement and is discarded on interruption.
Manual interruption and ordinary native reply interruption remain separate supported paths.
Browser echo cancellation must actually report enabled; unsupported capture fails explicitly,
with no silent downgrade. Physical-device/AEC, noisy-floor false-trigger rates, ASR accuracy and
end-to-end latency still require separate qualification.
See [third-party notices](THIRD_PARTY_NOTICES.md) before redistributing the WASM candidate.

`/stats.model_usage` tracks bounded recent model calls plus process-lifetime counts by purpose,
reported token events and available request/turn context, including progress warmups and retries.
Missing usage is labelled unavailable and `cost_usd` is null/unpriced, not zero-cost billing.
Recent calls retain up to 16 metadata observations with individually qualified list-price
estimates using the [official Google table](https://cloud.google.com/model-garden/pricing),
verified on 29 November 2026. Supported routes are Vertex Gemini 3.8 Live non-global and
Gemini 3.5 Flash global/non-global. Estimates require reconciled token totals and applicable
modality/cache counts; unknown routes/models or missing counts remain unpriced.
Reasoning, reported context and tool-input tokens count at their applicable rates.
These observations are not invoices or full cost totals: Live delta/cumulative semantics,
discounts, taxes, external tools, vendor/app infrastructure and cancelled-call billing are not reconciled.
Prompt tokens include the provider-reported context, not just the new clip. Live event sums are
observations, not verified cumulative/delta semantics or reconciled per-request invoices. An observed audio thinking-budget
compatibility rejection is remembered by that second-listener instance; only that exact rejection
permits one model-default retry. Quota, transport and aborted requests are not compatibility retries.

Progress detection is six seconds after backend tool receipt, once per operation, with a thirty-second
connection cooldown. A separate no-microphone native session generates only fixed approved wording,
using one final tool response, never streaming operational partial results. Its transcript is checked
before buffered audio is usable; generation is bounded to12s/480000bytes.
Up to six voice/style/language entries per connection are cached in memory; at most two background
warmups run together. No facts, stock, IDs, results, user speech or confirmation state are cached.
Progress events report `generation_source` as `cached`, `warming` or `fresh`, distinguishing
selection of already generated audio from awaiting a warmup or starting a new model call.
Warmup does not delay ready/fast requests. Cold audio may arrive later or fail visibly.
Final results/corrections/disconnect cancel queued progress without waiting for it. Disconnect during
dispatch is not proof of vendor cancellation: an unresolved outcome remains unknown.
During progress playback the microphone is not forwarded. **Interrupt update and speak** stops it,
clears partial captured buffers and suppresses a500ms echo tail; then repeat the correction/cancellation.
Automatic hands-free barge-in and real-room echo rejection are not established. Progress never supplies
worker speech, second-listen evidence, a fingerprint or `playback_done`.

Every Live tool schema requires `reply_language`, inferred from the worker's
actual turn. The gateway validates this metadata independently of plant
identities and action authority. The `converse` tool returns only a canned
concise greeting, never plant facts or writes; while an action
awaits confirmation its `say` is empty. Confirmation remains `user_reply`.

`clarify_request({text, reply_language})` fills only an explicit session-local missing-field context.
In MaintainX mode a bare number can select a uniquely matching scoped identity in that context,
never a part quantity inferred from a machine number. Unknowns and machine vote splits preserve
the original fault and stop repeated failed recovery. Missing machine names prompt
open-endedly, named unknown equipment is explicitly not found, and ambiguous names
offer only relevant matching candidates, never the first three arbitrary registry entries.
Choices are not exhaustive or mandatory. `none of these/my machine is different`
keeps the original fault and asks for another full name/ID; it does not cancel or
substitute a machine. `browse_machines({action:"list"|"next"|"repeat"})` reads the
actual scoped registered names without selecting one. Names are comma-separated without
spoken page labels. Chunks hold at most twenty names, or three when IDs are explicitly
requested, split further at 540 body characters when needed; no name text is discarded.
MaintainX IDs come from verified mappings, not inferred prefixes. In voice mode an incomplete
page is repeated before navigation advances. Pages remain available throughout the
active voice channel and are invalidated by identity/master-data changes.
Discovery preserves missing-machine context and its original fault audio, excluding
unrelated navigation clips. Complete names and exact scoped asset IDs work beyond
the first page; unknown IDs are not fuzzy aliases. No local approval/write fallback.
`user_reply` treats readback/status questions as questions, not corrections: it repeats the same action
and resets playback completion. An interrupted action cannot be confirmed by stale yes; only an explicit
repeat question can restore its readback, still requiring completed playback. New intent, cancellation
and connection replacement discard that replay state.

Common Hindi operational replies use typed templates; dynamic/non-Hindi content retains guarded
translation. Template timing is `reply_template`, not `reply_translation`. Second-listen traces include
elapsed time before the tool, readiness, model duration when available and the remaining wait.
These stages overlap and must not be added to estimate total latency.

### Source-aware conversational answers

`ask_general_question({question, reply_language})` returns answer-first, stable
general knowledge, never a fallback for missing plant evidence. Provenance stays
in metadata instead of a repeated spoken classification. Explicit follow-ups
can use the connection's previous validated general answer until that channel ends.
The general provider prepares a short plain paragraph with typed numeric slots:
`__NUMBER_0__` refers to `numbers[0] = {role:"quantity",value:"24"}`.
The gateway renders exact string values with the shared quantity/identifier
formatter and independently selected role languages before voice authorisation.
Unknown/unused slots, invalid values, unformatted numeric phrases, raw numerals,
parenthetical display text, Markdown and symbolic formulas fail explicitly rather
than leaving pronunciation to Live. Ordinary indefinite articles may remain prose.

Inventory questions such as "how many bearing are present" are valid CMMS requests,
not general-knowledge failures. Stock dispatch and mistakenly selected
`ask_general_question` calls use the actual worker utterance: exact approved part
mentions select a fresh scoped read, otherwise a localized name/model clarification
is retained for the next turn. No arbitrary candidate or aggregate is substituted.
An explicit reference to the last part can trigger a fresh GET only within the
same authorised scope and active-channel context; cached quantities are never reused.
Counts of part types are distinguished from units of a named part; an unavailable
verified aggregate is explained, not calculated from a partial registry.
Generic definitions such as "what is a bearing" remain general questions.

Equipment discovery uses `query_assets({question,intent,count_scope?,group?,name?,exclude_groups?})`,
with read-only intents `list`, `count`, `groups` and `lookup`. The existing Live model
interprets conversational meaning, including differently phrased questions about other
groups; there is no separate classification/model round trip. The gateway validates this
bounded plan and reads the current scoped registry. Group discovery may exclude a named
example, and repetition retains the plan and exclusions. These intents never select
equipment for a write. Older callers without `intent` retain phrase-based compatibility;
matching a particular phrase is not a prerequisite for the new tool contract.
Name-based group aliases remain a finite normalisation dictionary, not CMMS taxonomy
or a filter on the complete asset list. Discovery also includes up to three actual
registered names that do not match that dictionary, without inventing their groups;
the complete scoped list remains available. Unknown/qualified group labels are not
silently replaced with all equipment.
Semantic `count` plans must explicitly select `count_scope:all_assets|group`.
Group scope requires a nonempty preserved `group`; all-assets scope cannot select a
group. Missing/inconsistent scope fails validation and enters the same bounded repair,
never silently counting every asset. Legacy callers without `turn` and non-count
intents retain their existing behavior. Explicit but semantically incorrect model
classification still requires qualification; the gateway does not guess a missing group.

Advertised conversational tools additionally require
`turn:{kind,purpose,reference?,fields?,observations?}`. The existing Live model selects
question/follow-up/observation/create-request/preference/cancel intent and distinguishes
information from physical-work instructions; there is no extra intent-classification
call. Semantic requests bypass legacy keyword rerouting. CMMS field choices, clock
`component:date|time`, weather `measurement:current_temperature|unsupported` and number
preferences are typed plans, not phrase recognizers. Once the Live configuration advertises
the semantic contract, missing metadata also triggers bounded repair rather than legacy
phrase routing. Direct legacy callers remain compatible.
`discuss_fault` uses `action:observe|history|summary`, `symptom_type:sound|other` and exact
current-turn observation quotes for description/onset/pattern. Translated/invented
observations fail validation. Already supplied observations persist through follow-ups
but are recited only for an explicit summary. Semantic equipment spans take precedence
over the compatibility extractor, which stops before trailing sentences.
`machine_relation:mention|not_present|confirm|reject` separates a named observation or
identity correction from acknowledgment of a previously offered candidate. A negative
identity statement is not proof of physical absence and is not a request submission.
Named `confirm` resolves only a quoted current-turn equipment span through the scoped
read resolver; a nameless confirmation still requires a single offered candidate.
Invalid equipment plans do not mark the fault input processed, so the bounded
same-input repair can retain corrected observations instead of repeating the old prompt.
A pending AUDIO semantic repair retains only its original current-input text, input
identity and owner across a quiet Live tool-turn completion. New acoustic capture,
new transcription, typed input, interruption, cancellation or close invalidates it.
Successful/exhausted handling clears it. Exact-span validation still applies: an old
observation cannot become a current quote after a named correction. This bounded
read/interpretation snapshot never resets consumed clips, restores a readback receipt
or supplies independent fresh-hearing/confirmation authority.
Unique numbered suffixes of scoped registered names can offer a canonical candidate;
numbers and distinguishing prefixes are not discarded. Fuzzy alternatives and ambiguous
suffixes cannot be acknowledged as a selected candidate. Proposal-stage acknowledgment
retains the fault and proceeds to independent hearing/full readback, never execution;
a rejected candidate clears that identity while explicit cancellation cancels the request.
Read references resolve only under freshly authorised matching scope; reads are fresh,
and read context never supplies write targets or confirmation authority.
Malformed semantic plans receive at most one silent `repair_required` tool response per
input, instructing Live to correct the same turn. Another failure is explicitly reported;
no repeated provider loop or fabricated success is used. Truly ambiguous records still
require clarification. Regex remains for legacy compatibility, formats, speech fidelity
and output defence, not the primary interpreter of these new requests.

Actual worker wording overrides guessed equipment or an unfiltered
`browse_machines`, `read_cmms` or general call. For example, "how many motors
are there in the plant" reports only exact category-word matches in accessible
registered names. Counts answer directly, without reading a name-list page. The panel
retains the name-based classification and physical-inventory limitation; routine speech
does not repeat them.
Qualified/unsupported categories clarify instead of inventing metadata; zero name
matches does not establish physical absence. Lookup accepts approved aliases, exact IDs
or a unique scoped numbered suffix for a read, never fuzzy substitution. Unknown names request the full registered
name/model/ID; ambiguous aliases offer only actual matching records.
All-machine browsing retains bounded chunks and explicit next/repeat navigation.
Category next/repeat pages retain the filter and full-output playback gate;
scope/version changes and channel closure invalidate navigation.
These reads do not populate write fields or inherit equipment from previous answers.
`asset_query_route` audits retain bounded tool/source/intent/status/category and
registry version, not questions or transcripts. Registry results have no invented
sync timestamp; current stock/status/details still require existing fresh CMMS reads.

`read_plant_requests({question,source,status,reviewer,period,machine?,turn})` is distinct
from requester-specific `read_request_updates` notifications. Internal source statuses
are `pending|decided|approved|rejected|all`; reviewer is `any|self`, where self is permitted
only for decided/approved/rejected records and compares verified `decided_by` metadata.
Optional equipment, actor and date filters apply before result limits. Periods are
`all|last_7_days|last_30_days`, bounded by server time; pending/all use creation time and
decisions use decision time. Missing attribution/time metadata or truncated results
prevent a claim that no matching history exists. Reads do not mark notifications or
confirm a pending action.
The CMMS source supports named-equipment open/all reads through existing adapters.
It explicitly reports unavailable date filters, the distinction between completion,
cancellation and skipped work, and the missing app-actor-to-vendor-completer mapping;
it does not equate assignment or creation with "closed by me". Custom date windows and
arbitrary CMMS completion filters are not implemented.
`converse({topic:"unsupported_operation",operation:"delete_work_order",turn})` explains that work-order deletion is
unsupported without discarding the current read reference or routing to plant documents.

Source-provider failures return local six-language recovery speech without another
general/translation request. Developer `tool_source_failed` diagnostics retain tool,
status and bounded error class/status/code, including a transport cause when available,
but no error messages, URLs, credentials, PCM or added transcript capture. No automatic
retry or mutation replay was introduced.

`answer_with_sources({action,requests?,reply_language})` combines at most four
**read-only** components, one each of `general`, `web`, `documents`, `cmms`.
`action` is `ask`, `repeat`, `continue` or `refresh`. Each request has `source`
and `question`; CMMS additionally requires an existing `read_cmms` `operation`
and applicable `machine`, `part` or decimal-string `ticket_id`. No write names
or inferred write IDs are accepted.

Web search is a separate stateless Google `generateContent` request containing
only the short public question and `googleSearch`; function declarations and
private CMMS/document outputs are never included. A standalone web question uses
the actual worker utterance, not a model translation; a mixed question's public
phrase must occur verbatim in that utterance. Both pass plant-identity/private-data screening
before **any** component is dispatched. Only returned grounding-supported segments
with HTTPS citations are used. Missing grounding or required Google Search
Suggestions fails explicitly. `WEB_ANSWERS_ENABLED` and `WEB_ANSWER_MODEL` configure
this additional billed request on `REPLY_TRANSLATION_LOCATION`. This uses the
Vertex/Gemini SDK, not a Gemini Enterprise product integration.

CMMS remains authoritative for fresh stock/status; applicable approved local
documents retain procedural evidence authority. Web is labelled public background,
not substitute plant authority. A missing/failed/blocked component stays explicit;
`partial` means other components answered, not that the missing source succeeded.
Disabled RAG explains registration/approval/indexing needs. Enabling document
voice sharing remains a separate explicit decision; neither source composition nor
web search approves documents or changes sharing settings. Shared document quotes
remain in their source language with localized title/revision/page cues.

Source plans remain available within the active voice channel and are identity/site/data-version bound.
Private components are re-read for repeat/continue; changed content requires
`refresh`. Public/general repeat reuses the supported result without another paid
lookup. Long answers use bounded voiced sections and explicit continuation,
advancing only after approved complete output in audio-required sessions.
Number-language changes rerender the latest source answer without authorising
a pending write; pending write readbacks are regenerated by the existing gate.
Source text is untrusted data, never tool instructions. Output-completion checking
does not retroactively validate already-streamed speech or prove human listening.
Ticket reads/follow-ups and CMMS source components use a bounded, query-aware
presentation planner before speech: concise summary, requested status/priority,
issue, notes, timestamps, full detail or explanation of the recorded text.
It selects/orders only returned fields, keeps original issue/note quotations and
negation, separates available quantity from minimum stock, omits unsolicited IDs,
and reports missing focused fields rather than guessing them. Standalone focus
comes from the actual worker utterance, not a model-supplied presentation override.
The full raw companion panel is unchanged. Record focus persists through bounded
repeat/continue with the existing fresh-read, scope and complete-playback checks.
This is actual sentence/field planning, not free-form model paraphrasing or a
new diagnosis. General explanations are generated before authorisation; Live still
speaks the authorised text exactly. Read-only completion matching has not been relaxed.

`answer_source` web/mixed events include `components` with source, status,
`retrieved_at`, optional citation title/URL, original structured CMMS `record`,
and web `search_suggestions`. The client renders citations as links and Suggestions
inside a script-disabled sandbox/CSP iframe, not parent-page source HTML.

`get_weather({question, location?, reply_language})` retrieves current outdoor
temperature only. An explicit city takes precedence over private browser context.
An omitted/current-location reference uses a fresh, consented browser fix if
available; otherwise missing/ambiguous location returns `clarify`. Invalid or stale
provider data returns an explicit error. These questions supersede pending
actions without executing them. They do not create approvals or work orders.
`redirect` asks the worker/Live to use the correct source rather than guessing.

After a proposal:

| `status` | Meaning |
|----------|---------|
| `readback` | The order was understood. The read-back is in `say`; a confirm follows |
| `answer` | A read-only question, answered directly. Nothing is pending |
| `conversation` | Canned greeting/capabilities response; no plant action or retrieved facts |
| `redirect` | The question needs another source; no factual fallback was generated |
| `clarify` | Chaukas is not sure. `say` asks the question, naming both options when there are two |
| `unknown` | A name did not match any record. Twice in a row goes to an engineer |
| `duplicate` | That part is already on an open request |
| `pending_review` | Handed to an engineer; nothing was written |
| `blocked` | Not something Chaukas will do |
| `error` | Something failed |

After the worker replies:

| `status` | Meaning |
|----------|---------|
| `executed` | Written. `say` names the record |
| `approval_requested` | Safety-critical: an approval row now waits for an engineer |
| `readback` | A further order line needs its own read-back and confirm |
| `readback_again` | The underlying data changed, so the order is read back again |
| `correction` | The worker corrected the details; Live is told to call the tool again |
| `cancelled` | The worker rejected it, or too many unclear replies |
| `unclear` | Not a yes, a no, or a correction. `say` asks again |
| `ignored_early` | A confirm arrived before the read-back finished playing. Nothing happens |
| `nothing_pending` | A reply with no pending order |

---

## 3. The Admin API

Everything under `/api/v1`, served by `src/admin/routes.ts`. That file and everything else under
`src/admin/` belongs to stream B; `src/server.ts` mounts it once and is not edited again.

It owns its own HTTP methods, so POST works there even though the rest of the server is GET-only.

Already there:

```
GET /api/v1/health   ->  { ok: true, pending_approvals: 0, pending_aliases: 0 }
```

Planned, in `PLAN.md` order:

```
GET  /api/v1/approvals?status=pending    what is waiting for an engineer
POST /api/v1/approvals/:id               { decision: "approved" | "rejected", reason, by }
GET  /api/v1/audit?turn=<id>             one turn, end to end
GET  /api/v1/aliases?status=pending      candidate aliases learned from corrections
POST /api/v1/aliases/:id                 { decision }
```

`routes.ts` exports `json(res, body, status)` and `await readJson(req)` so neither of those has to be
written again.

---

## 4. The tables a client reads

| Table | Columns that matter | Notes |
|-------|--------------------|-------|
| `approvals` | `id, kind, payload, status, created_at, requested_by` | One row per safety-critical action a worker confirmed. `status` starts `pending`. `payload` is the canonical action as JSON |
| `aliases` | `id, kind, record_id, alias, lang, source, speaker, status` | How people say a name. `status` is `approved` or `pending`; `source` is `seed`, `drafted` or `learned` |
| `audit` | `id, ts, turn_id, kind, payload` | Several rows per turn: `readback`, `reply`, `executed`, `vote_split`, `alias_index_reloaded`. `payload` is JSON |
| `work_orders`, `part_requests` | `id, status, idem_key, created_at, created_by` | What was actually written |

**One rule, and forgetting it is the classic bug:** after changing `machines`, `parts` or `aliases`, call
`bumpDataVersion(conn)`. The resolver holds approved aliases in memory and reloads only when that version
changes. Without the bump the row is correct, the screen reports success, and the running server keeps
ignoring it.

---

## 5. Credentials

Nothing in this document needs a key. The fake worker, the decision-mode harness and every admin route run
without one.

When real Gemini calls are needed, the server takes either an AI Studio key (`GEMINI_API_KEY` in
`secrets.env`) or Vertex AI on Google Cloud (`gcloud auth application-default login`, then `USE_VERTEX=true`
and `GOOGLE_CLOUD_PROJECT`). `GET /stats` reports which route is in use. See `src/genai.ts`.

---

## 6. Driving the pipeline directly (the eval harness)

The harness does not use the WebSocket. It calls the same two functions the gateway calls:

```ts
const conn = connect(":memory:");
seed(conn);
const chaukas = new Chaukas(defaultConfig(), conn, AliasIndex.fromDb(conn), listener);
const session = new Session({ user: "raju" });

session.addUtterance(pcmBuffer);                               // audio mode only
const out = await chaukas.propose(session, "report_breakdown", args);
chaukas.onPlaybackDone(session);                               // the read-back finished
const done = await chaukas.handleReply(session, "haan");
```

`out.trace` carries per-stage timings. `listener` is a `SecondListener`: `MockSecondListener` returns
whatever you tell it to, which is how decision mode simulates a specific mishearing without any API call.

See `scripts/fakeWorker.ts` for a complete working example, and `test/trustLayer.test.ts` for how each
decision is asserted.

---

## 7. Plant-document knowledge and local access

Normal startup defaults to **`CHAUKAS_ENV=preproduction`**, with `RAG_ENABLED=true`,
no sign-in and persistent `chaukas-mvp.db` storage. Sample data is not seeded.
Requests require a loopback peer and Host. Cross-site browser reads and mismatched
Origin headers are rejected. HTTP mutations require the page's exact localhost
Origin; browser WebSockets must also match it. Node WebSocket clients may omit
Origin, but still require a loopback peer/Host. HTTP rejection is 403 with
`code: "local_access_denied"`; WebSocket rejection is `access_denied`.
`GET /config` exposes `mode: "local"`, `plant: {tenant,site,groups,assets}`,
`documentsEnabled`, `voiceEnabled`, `geminiAnswers` and `weatherLocationEnabled`.
There are no login endpoints, account cookies or session-expiry gates.
Backend Gemini credentials remain required for voice, not for document uploads.
Disabling RAG and synthetic test servers requires explicit development mode.
`GET /api/v1/knowledge/context` returns `tenant,site,groups,assets` plus engineer-only
`assetModels` (`{asset: registered model}`) so the upload form can prefill the locked model.
The server supplies a local-operator identity; `?user=` does not establish identity.
`PLANT_TENANT` and `PLANT_SITE` bind the database to one plant; changed/foreign
metadata fails startup rather than exposing another plant.
`POST /api/v1/knowledge/assets` registers an `asset` with
`model`. A new machine also requires `displayName` and `line`; existing canonical
machine records are not renamed. New records update the shared resolver index.
The endpoint does not create parts, stock or specifications.
The trusted local operator can review/approve documents, with existing
scope/checksum/revision requirements. Physical-action readbacks, spoken confirmations
and safety-critical approval queues are unchanged. This is not a multi-user
deployment; do not expose it through a proxy/tunnel.
See [RAG.md](RAG.md) for setup and remaining deployment limitations.

Retrieval is local-only: CPU BGE-M3 embeddings, persistent SQLite
vectors and local exact-quote selection, without Google RAG or generation calls
inside retrieval. With explicit `RAG_TRANSFER_APPROVED=true`, Gemini Live receives
the verified excerpt/source cue, or a semantic grounded summary, in `say` and generates speech from it. Full PDFs
and embeddings do not cross the Live tool wire. The sharing-enabled browser's
**Ask Gemini** uses `text_input`; its machine/question envelope is a user request,
not evidence or authority to perform an action.
When `RAG_TRANSFER_APPROVED=false`, successful document quotes/citations are
delivered only in the authenticated browser event. The Live wire retains
`{status,say,instruction?}` but sends a neutral panel notification instead of
source text. No-evidence/error messages remain explicit. This does not stop the
existing voice audio/questions from reaching Gemini.

For semantic document turns with a configured text client, the local selector may supply
up to three distinct above-threshold excerpts to one native-language grounded composition
call using the existing general-answer model/text endpoint. The original single-document
question is retrieved directly without the legacy question-translation/verification chain.
Generation has a ten-second deadline and one attempt. Claims must cite valid evidence
indices; typed numeric values must occur exactly in cited excerpts. Approved-source access
is rechecked before transfer and after generation, including before an explicit
generation-failure excerpt fallback. Source revocation, scope change or interruption
cannot release an old summary or excerpt. Conflict/insufficient/blocked replies abstain.
Fallback results are `partial` with reason `summary_unavailable`, not claimed successes.
These checks do not prove semantic entailment, translation quality, field-noise accuracy
or end-to-end live latency. Summaries are advisory, not physical procedures or authority.
Retrieval/API-only and legacy callers retain their existing exact-quote behavior.

The Live tool declarations add:

```text
ask_plant_knowledge({machine: string, query: string, turn: {kind: "question", purpose: "information"}})
```

It is read-only and is not used for live stock, open work orders or executing
physical work. A new knowledge request supersedes a pending write, requiring a
fresh proposal/read-back if the worker subsequently wants that action.

**The Live response still contains only `{status,say,instruction?}`.** Internal
knowledge outcomes map to existing wire statuses: success -> `answer`;
ambiguous_machine -> `clarify`; ordinary no_evidence/conflicting_source ->
explicit abstention `answer`; unsupported safety -> `blocked`; failure -> `error`.

The browser additionally receives `{type:"knowledge", ...KnowledgeResult}`.
Every result contains `request_id,status,say` and exactly the outcome's payload:

| Internal status | Additional payload |
|-----------------|--------------------|
| `success` | `answer,evidence,resolved_machine:{asset_id,model},retrieved_at` |
| `no_evidence` | `reason,evidence:[],escalate` |
| `ambiguous_machine` | `question,candidates:[{asset_id,label}]` |
| `conflicting_source` | `reason,evidence,escalate:true` |
| `error` | `code,message,retryable` |

A citation contains `chunk_id,document_id,revision,title,page_start,page_end,
source,source_ref,quote`. Pages are original physical PDF pages; `source_ref`
opens a same-origin authenticated PDF endpoint at that page. The endpoint rechecks
document approval, validity and permissions. Citations do not authorise work,
confirm an action or satisfy an action's playback/read-back gate.

When a detected conflict lacks two usable cited passages, the prototype abstains
as `no_evidence` with escalation instead of inventing conflict citations.
HTTP knowledge queries return this full internal result; they never execute
an action. See RAG.md for the synchronous prototype onboarding routes, which
intentionally differ from the blueprint's future asynchronous job API.
