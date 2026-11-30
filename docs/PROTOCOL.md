# The Chaukas contract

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

For a language mismatch, preserve the browser transcript before reloading. Compare
`user_text`, the `language` event, `localized_reply` (approved wording), and
`assistant_text` (generated output transcription). An English operational `say` in
the database audit is not proof that English was spoken: localization happens later.
Full conversation transcripts are not retained by the backend. An incomplete
breakdown intent must still call `report_breakdown`, using empty strings for
missing machine/fault fields. The gateway retains that action and asks one missing
field at a time in the worker's language; `converse` and free model clarification
are not substitutes. Required tool fields do not require inventing their values.

Reviewed Marathi operational templates cover clarification, fresh reads, complete readback,
confirmation/cancellation, errors and receipts without a translation-provider call. Verified fault
words stay unchanged; different-script faults are labelled as original wording, not guessed translations.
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

### The client sends

The browser connects to `/ws?user=raju&time_zone=Asia%2FKolkata` using its
automatically detected timezone, not GPS. The server validates the timezone;
missing values use UTC, while invalid values produce an explicit error and close.

Optional `voice` selects a supported Gemini Live prebuilt voice (empty means model default);
`voice_style` is `conversational` or `steady`. Invalid settings produce an error and close.
`audition=1` opens a sample-only connection: ordinary text, microphone binary frames and plant tools
are refused. Samples have their own language setting; normal conversation language remains automatic.

| Frame | Meaning |
|-------|---------|
| binary | PCM16, mono, 16 kHz, little-endian. Send as it is captured, roughly 20 ms per frame |
| `{"type":"audio_frame","selected":"<base64 PCM16>","raw":"<base64 PCM16>"}` | Optional RNNoise candidate: selected and original PCM16 mono16kHz, aligned equal lengths. Requires `RNNOISE_CANDIDATE_ENABLED=true`; never accepted by audition sessions. Both forms are bounded to 6400 bytes and require whole samples. Invalid/disabled frames emit an error, never fall back silently |
| `{"type":"text_input","text":"..."}` | A typed user turn to the connected Gemini Live session, without microphone capture. Nonempty text, at most 3000 characters. Uses the same tools and action gates; invalid/unsupported input emits `error` |
| `{"type":"weather_location","request_id":"...","location":{"latitude":0,"longitude":0,"accuracy":100,"observedAt":0}}` | Illustrative shape only: respond to an active location request with a browser-permissioned fix and actual epoch-ms timestamp. Matching request ID is required; late/unknown IDs are rejected. Finite coordinates, accuracy 0-10000 m, age at most five minutes and clock skew at most one minute; rounded to three decimals. Gateway/weather-only context, never a Gemini tool argument |
| `{"type":"weather_location","request_id":"...","location":null}` | Acquisition denied, unavailable, timed out or disabled; resume the same weather call with honest city clarification |
| `{"type":"weather_location","location":null}` | Clear the connection's fix and cancel in-flight coordinate-based weather lookup/translation |
| `{"type":"playback_done"}` | The audio queue drained. **Required.** A confirm is ignored until the read-back has actually finished playing |
| `{"type":"progress_done","request_id":"CH-..."}` | Separate progress audio finished or was interrupted. Releases only its microphone/audio lease; never confirms or completes a readback |
| `{"type":"client_latency","ms":812}` | Measured end of speech to first audio back. Optional, feeds `/stats` |
| `{"type":"voice_sample","language":"hi"}` | Request reviewed sample text in an audition-only connection. No microphone or plant action |
| `{"type":"prepare_voice_change"}` | Request permission to replace the connection. Rejected during dispatch; otherwise clears pending action/clarification and closes the old connection. Never replay its confirmation |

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
| `{"type":"interrupted"}` | The worker spoke over the reply. Stop playback and clear the queue |
| `{"type":"turn_complete"}` | The model turn ended. When the queue drains, send `playback_done` |
| `{"type":"trace",...}` | Per-turn timings and the decision, for debugging |
| `{"type":"latency","name":"...","ms":12.3}` | A single measurement |
| `{"type":"work_status","request_id":"CH-...","turn_id":"...","sequence":1,"stage":"resolving","elapsed_ms":12,"timestamp":"..."}` | Actual backend stage and monotonically increasing connection sequence. Ignore stale events; submitting/reconciling pins the request |
| `{"type":"receipt","request_id":"CH-...","turn_id":"...","kind":"query","state":"answered","provider":"Chaukas","operation":"check_stock","timestamp":"..."}` | Query/request trace proof, not a CMMS ticket. Verified MaintainX work orders instead include `kind:"work_order"`, `state:"confirmed"`, `record_id`, `vendor_status`, `machine` and `correlation_id` |
| `{"type":"cmms_read","provider":"maintainx","turn_id":"...","observed_at":"...","result":{"kind":"stock","label":"Bearing 6205","recordId":"21004210","quantity":0}}` | Verified read-result panel, separate from spoken completion. Stock identifies the found record even when quantity is zero. `kind:"orders"` instead carries machine and every returned order ID/issue/status; concise speech reports the count and first returned order, explicitly referring to this full panel |
| `{"type":"progress_availability","language":"hi","status":"warming"}` | Fixed native audio warmup is `warming`, `ready` or `error`; not plant work or an operation outcome |
| `{"type":"progress_audio","request_id":"CH-...","stage":"fetching_live_data","text":"...","data":"..."}` | Base64 PCM16 mono24kHz approved progress, separate from normal binary/readback audio. Does not contribute to answer latency or playback completion |
| `{"type":"progress_cancel","request_id":"CH-..."}` | Stop only this request's progress playback immediately |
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

Number pronunciation is presentation-only. Ordinary Hindi equipment references use whole numbers
(`कंप्रेसर बारह`); all write confirmation readbacks add explicit multi-digit breakdowns
(`कंप्रेसर बारह—अंक एक, दो`). Ordinary quantities use whole-number speech, with the same
digit cue in write readbacks. Verified operational metadata supplies protected pronunciation overrides
for translation; arbitrary fault/document text is not reinterpreted as equipment or quantity.
Canonical action IDs, order-card values, fingerprints and listener/confirmation checks are unchanged.
The `localized_reply` event contains the final authorised speech text, which can differ from canonical
audit/readback text. Leading-zero identities and alphanumeric part/model codes keep digit-only rendering.
Shared language helpers use reviewed words for 0-20; larger whole numbers remain numeric for native audio.
Ordinary Hindi work-order numbers are the exception: lists and verified work-order outcome replies
compose the complete number with hundred/thousand/lakh/crore units (for example, `131340072` becomes
`तेरह करोड़ तेरह लाख चालीस हज़ार बहत्तर`). This uses only verified work-order IDs, including protected
translation overrides; approval/part-request IDs, codes, readback rules and visible numeric receipts
are unchanged.
This does not expand recognised input number vocabulary or weaken active confirmation.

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
Actual second-listener results include intent and bounded numeric confidence; missing/invalid metadata,
confidence below0.5, errors and unregistered IDs abstain. High confidence never overrides disagreement.
The underlying request has an abort budget of at least15s (or configured remaining-wait duration if longer);
the existing five-second default remaining wait is unchanged. No retry follows request-budget cancellation.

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

`RNNOISE_CANDIDATE_ENABLED` also defaults off. It only exposes an explicit capture checkbox;
the actual synchronous RNNoise 0.2 worklet processes 480 samples at 48 kHz, then the client
resamples both selected/original frames to 16 kHz. Live and second listen receive the same selected
PCM. Acoustic vetoes are computed on original browser-captured PCM before RNNoise (after whichever
AEC/noise-suppression/AGC the browser applied), so the candidate cannot erase clipping/quiet/short
evidence. Actual browser settings and processing observations are visible in Advanced. Unsupported
rates/processor failures stop capture explicitly, without silently reverting to another stream.
Progress still pauses both channels and discards partial buffers; use the explicit interrupt control,
wait for echo-tail suppression, then repeat. Automatic progress interruption remains off.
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
the original fault, offer scoped choices and stop repeated failed recovery. No local approval/write fallback.
`user_reply` treats readback/status questions as questions, not corrections: it repeats the same action
and resets playback completion. An interrupted action cannot be confirmed by stale yes; only an explicit
repeat question can restore its readback, still requiring completed playback. New intent, cancellation
and connection replacement discard that replay state.

Common Hindi operational replies use typed templates; dynamic/non-Hindi content retains guarded
translation. Template timing is `reply_template`, not `reply_translation`. Second-listen traces include
elapsed time before the tool, readiness, model duration when available and the remaining wait.
These stages overlap and must not be added to estimate total latency.

`ask_general_question({question, reply_language})` returns labelled, stable
general knowledge, never a fallback for missing plant evidence.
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
`GET /api/v1/knowledge/context` returns `tenant,site,groups,assets`.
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
the verified excerpt/source cue in `say` and generates speech from it. Full PDFs
and embeddings do not cross the Live tool wire. The sharing-enabled browser's
**Ask Gemini** uses `text_input`; its machine/question envelope is a user request,
not evidence or authority to perform an action.
When `RAG_TRANSFER_APPROVED=false`, successful document quotes/citations are
delivered only in the authenticated browser event. The Live wire retains
`{status,say,instruction?}` but sends a neutral panel notification instead of
source text. No-evidence/error messages remain explicit. This does not stop the
existing voice audio/questions from reaching Gemini.

The Live tool declarations add:

```text
ask_plant_knowledge({machine: string, query: string})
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
