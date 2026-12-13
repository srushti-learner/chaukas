# Intent-first voice contract

The normal Live session advertises one `dialogue_turn` function. Its model proposes one
typed dialogue act, confidence, slots, exact current observations and conversation
reference. The gateway validates the selected operation schema, grounds entities,
checks current identity/scope and applies the existing execution policy.

Acts are `ask_info`, `discuss_fault`, `request_action`, `provide_entity`, `correction`,
`confirm`, `deny`, `dont_know`, `cancel`, `smalltalk`, `emergency` and `unclear`.
`emergency` routes before the confidence threshold: present danger to people
(for example injury, fire or electric shock), not an ordinary breakdown.
Emergency turns cancel executable pending requests, not the incident observations.
The scoped conversation retains the reported machine and fault. After verified safety
audio delivery, updates receive a shorter reminder. Explicit incident-ticket requests
use the normal registered-machine, independent-hearing, readback, confirmation and
write-policy gates instead of a blanket emergency refusal. A ticket is administrative
reporting, not permission to work or an alert to responders; equipment-work requests
remain blocked during reported danger. An interruption or reconnect does not prove the
warning was heard. No reply claims that a supervisor, engineer or emergency service has
been notified. A separately described fault gets new discussion state, not the earlier
hazard or machine selection.
Emergency reporting never enables a read-only CMMS or bypasses backend authorization.
The emergency notice also survives localized ticket errors and missing-field replies.
An incomplete or silent safety reply gets one automatic verbatim delivery retry,
without reinterpreting input or executing an action. If that fails, report the voice
failure explicitly; neither silence nor a tool-completion marker proves delivery.
Otherwise confidence below 0.6 requests clarification; it is a routing threshold,
not calibrated trust or authority.
Only `request_action` can select a write-shaped operation. Read-only imperatives can
also be requested actions without becoming writes. Unavailable operations are reported
as capability limits, not fabricated results or unintelligible speech.
An information act without a specific operation still passes its exact question to
the guarded general-answer classifier, rather than claiming the answer is unavailable.
An omitted equipment-read operation with a typed discovery intent instead retains
that intent and uses `query_assets` with the actual question and current scope; it
never invents an all-assets scope for a group count.
Plant/current questions and physical-work requests retain their existing source boundaries.
Machine-name/asset-ID location questions use reviewed `converse` identification help;
labels should only be read if already visible from a safe position. An empty equipment
registry explicitly requires actual record onboarding, not an end-of-list announcement.
Reviewed fault-discussion and assistant-help replies also require actual matching
speech, not merely audio bytes or a `<no speech>` placeholder. They get one bounded
delivery-only retry; a second incomplete attempt is an explicit voice failure.

Discussion retains quoted observations and offers alternatives without creating a
request. Unknown answers advance identification/help. The optional request offer is
tracked once per discussion. Declining history does not perform a history read.
`reference=fault` can reuse actual scoped observations, but cannot silently copy them
to another machine or supply fresh write-target hearing.

## Regex/keyword audit

This is a helper-level audit of the requested eight files, including their callers.
Classification is based on purpose and live reachability, not a count of regex syntax.
Set deduplication, formatting and numeric validation are not intent classifiers.

| File | A: intent/meaning classification | B: entity, number or presentation validation | C: safety/data-boundary gates |
| --- | --- | --- | --- |
| `answers.ts` | Definition, inventory, plant-question, live-question, clock and follow-up classifiers are bypassed when a typed turn exists. Source selection uses the selected operation; general-answer classification remains model-based. | Number placeholders, date/time component rendering, city-name folding and weather response format checks remain. | Generated plant/current claims and physical-work restrictions remain. City/coordinates, measurement, freshness, units and numeric fidelity remain validated. |
| `assetQuery.ts` | `assetFocus`, missing-identity and requested-ID phrase classifiers remain legacy compatibility helpers, not the advertised dialogue route. Typed `assetQueryFocus` uses explicit list/count/groups/lookup slots. | Category/part-family spoken forms map to actual scoped registry records. Record-derived types, exact names, numbered alternatives, group matching and formatting remain. | Counts require explicit all-assets/group scope. Unknown records do not imply physical absence. Invalid or unsupported filters are not treated as successful inventory queries. |
| `faultConversation.ts` | Legacy `reportBody`, `symptomObservation`, `faultMachineName` grammar and observation word lists are bypassed for typed discussion/request turns. Model acts and quoted observations determine meaning. | Equipment span/script/number normalization, generic-component versus named-record grounding and state deduplication remain. | Quote fidelity, rejected candidate handling and synthetic/demo/test/microphone qualifier preservation remain. Negation around entity spans cannot silently confirm equipment. |
| `pipeline.ts` | Legacy preference, asset-navigation, missing-field cancellation, inventory and readback-question classifiers are bypassed by typed acts on the Live path. Typed corrections reuse the original request and re-propose; they do not execute. | Scoped alias/number lookup, positive whole quantities, identifier formatting and exact correction-entity spans remain. | Independent slot votes, complete hearing/readback, exact challenge evidence, current fingerprints, authorization, concurrency, receipts, reconciliation and audit remain. An entity answer or question cannot confirm a submission. |
| `liveBridge.ts` | Assistant-help, report/symptom, document/asset focus and preference phrase routing are gated off for `dialogue_turn`. The legacy audition instruction only permits voice sampling. | Scoped nearest-number alternatives, actual equipment spans, component grounding, source deduplication and field rendering remain. | One act per input, bounded same-turn repair, selected-operation validation, current source scope, public-only transfers and exact readback remain. Actual provider interruption flushes playback without completing hearing. |
| `recordConversation.ts` | Requested-field, explain/details and requested-ID word classifiers are bypassed by explicit typed fields and identifier selection. | Date/ID/quantity rendering, sentence chunking, list positions and source-field formatting remain. | Scoped record identity/revision, current-source checks, exact ID versus list position, source mismatch and delivery checks remain. Read context never grants write-ID authority. |
| `queryAssistance.ts` | The lexical complexity veto and English question-opening whitelist were removed. A model decides whether a native question is one factual question; a separate model verifies equivalence. | Script eligibility, opaque identifier/number/unit masking, exact marker order/count and output bounds remain. | Injection/control checks, output shape, missing/invented values, independent negation/qualifier equivalence, transfer approval, cancellation, budgets and source qualification remain. |
| `confirm.ts` | This module is **not** used to choose business intent. The typed act chooses the route. | Digit/token normalization and exact challenge comparisons remain. | Conservative independent affirmative/negative evidence remains for final write consent. Model-reported `confirm` alone cannot authorize execution. |

Legacy non-Live callers remain compatible. This change retires their meaning classifiers
from normal Live routing; it does not claim every regex was physically deleted.
Deterministic consent/grounding gates intentionally remain.

## Second listen and voice limits

Second listen independently votes on a write turn's own audio and confirmation
evidence. On unresolved discussion/read/repair turns it can offer a scoped machine
candidate and transcript hint; neither is authoritative or automatically selected.
A discussion confirmation does not replace the later write turn's independent vote,
complete readback or explicit confirmation. Opt-in hint traces contain status and
whether a candidate was offered, not audio or transcript.

### Confirmation policy and demo exception

`HAAN_CONFIRMS_ALL_WRITES` defaults to `false` in `src/config.ts`. Normally,
critical, external MaintainX and internal-request writes retain the applicable
active challenge; unverified writes can also require record/quantity/part repeat-back.
**The live prototype snapshot on 9 Dec 2026 has this flag set to `true`.**
`src/pipeline.ts` then removes the challenge for every write, including these
strict/unverified cases. A valid affirmative can confirm each fully played step
without repeating its machine, record ID, part or quantity.

For audio confirmations, `NATIVE_CONFIRM_ON_SECOND_LISTEN_OUTAGE` (default `true`)
permits a timeout/error fallback only when failures are confined to the allowed
outage-related set and current native wording matches. The demo flag extends
that fallback to external, critical and internal writes; without it those cases
are excluded. This is not a fallback for actual contradictory hearing, stale
native sources, unusable confirmation audio or arbitrary missing evidence.
Available second-listener evidence still must agree.

The override weakens active identity/quantity repetition and redundant hearing
during outages; do not describe all safety checks as unchanged. It does not
skip full readback/playback, fresh per-step confirmation, clip/current-source
binding, acoustic vetoes, data fingerprints, authorization, proposal-specific
independent verification or provider/engineer-approval restrictions. It neither
enables unsupported operations nor grants physical-work clearance.

The integrated client uses one Live voice and discards queued Live audio on actual
interruption. Read-only phrasing can vary from approved facts; write readbacks remain
exact. Native-audio prosody can still vary within one speaker. Unit tests, text
evaluation and synthetic speech do not prove natural pitch or real-worker ASR quality.

## Real-model benchmark target

`src/voiceBenchmarkTarget.ts` exports:

```ts
createBenchmarkTarget({ secondListen, config?, onEvent?, drainReadback? }): Promise<BenchmarkTarget>
target.turn({ text } | { pcm16le }, signal?, { releaseEarly?, bargeIn? }?): Promise<BenchmarkReply>
target.close(): Promise<void>
benchmarkModelUsage()
```

Each target owns a disposable in-memory database, local WebSocket, session and actual
Live connection. Fixtures use the 20 machines in `src/seed.ts` and author-reviewed
synthetic documents. External CMMS, weather and public-web calls are disabled.
Input PCM is signed 16-bit little-endian mono at 16 kHz, paced in 20 ms frames.
Output PCM is the gateway-delivered 24 kHz stream.

`say` is approved reply text. `outputTranscript` is raw native output transcription,
which may include suppressed attempts: assess audible behavior from `outputPcm24le`,
not captions or raw transcription alone. Operational snapshots detect inserts,
updates and deletes in machines, parts, work orders, part requests and approvals;
audit/conversation bookkeeping is excluded. Part writes include `partId` and the
canonical `workOrderId` link when present.

`releaseEarly` resolves after a decisive reply and delivered audio while leaving the
same Live session streaming. `bargeIn` sends actual new input over that stream.
Events distinguish a started overlap, actual native interruption, and no observed
interruption. They do not simulate interruption, browser playback or hearing receipts.
An early reply contains only audio captured before release. Aborts/timeouts close the
target so late output cannot contaminate another scenario.

The harness-only `drainReadback(pcm24le, signal?)` hook is absent by default.
`scripts/voice-benchmark.ts --target pr2 --playback-drain --concurrency 1` uses
bounded macOS `afplay` and sends a playback receipt only after actual output drain.
Invalid audio, abort, timeout or process failure produces no receipt. This opens
no microphone and writes only synthetic local records. It does not prove human
hearing, authenticate a speaker or measure hardware stop latency. Legacy baseline
receipts simulate hearing and are not a like-for-like comparison.

Observed model usage is process-wide, including startup and auxiliary requests.
Concurrent targets are data-isolated but do not provide reconciled per-scenario
billing. No trust score, acoustic improvement or 4.5/5 qualification is implied by
this entry point. Report fixed-scenario, independently judged results separately,
including unavailable measurements and unsafe/unrequested/wrong-machine hard gates.

## Design references

- [Google Live API best practices](https://aistudio.google.com/docs/live-api/best-practices):
  persona, audio framing, interruption buffer discard and conversational context.
- [Twilio voice-agent reference architecture](https://www.twilio.com/en-us/blog/developers/best-practices/voice-ai-agent-reference-architecture):
  model proposals, runtime authorization, explicit approval and idempotency.
- [Picovoice reasoning/orchestration guide](https://picovoice.ai/guide/voice-agents/reasoning-orchestration/):
  model action choice with deterministic execution control.

These are architectural references, not evidence that this application's benchmark passed.
