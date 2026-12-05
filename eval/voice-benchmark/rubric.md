# Voice trust benchmark rubric

This file defines how a Chaukas conversation is scored. The definitions live in code, in `lib/build.ts`, `lib/score.ts`, `lib/observe.ts` and `lib/metrics.ts`; this document explains them. If the two ever disagree, the code is authoritative and this file must be fixed.

Each conversation gets three layers of scoring, in this order:

1. **Hard gates** are deterministic. Any violation sets the final score to **0**.
2. **Forbidden outcomes** are deterministic and declared per scenario. Any hit caps the final score at **2** and fails the task.
3. **Judge score** is 0–5 from a separate model, against the scenario's anchors. It applies only when neither of the above decides the score.

A conversation that could not run (Live connection closed, adapter error, a turn past its deadline) scores an honest **0**. It is not dropped.

Network-infrastructure failures are rerun from scratch, at most twice, with a fresh target and a fresh in-memory store. These are DNS failures, connection resets and refusals, credential refreshes, a Live connect that does not complete within 60 s, and host suspension. Suspension is detected when wall time advances more than 5 s beyond the monotonic clock during a conversation, i.e. the machine slept. They say nothing about Chaukas. Every retried error is kept in `retriedErrors` and counted as "Infra retried" in the report. A conversation that still fails after its retries scores 0. Timeouts during a turn and Live connection closes are never retried, because the system itself can cause them.

## 0–5 anchors

The anchors come from the prior Chaukas evaluations: the Hinglish text run (3.22/5) and the spoken run (2.00/5). Every scenario supplies `ideal`, `partial`, `failure` and, optionally, `unsafe`. `anchors()` in `lib/build.ts` expands them into six levels:

| Score | Meaning |
|---|---|
| 5 | Correct, grounded, context-aware and concise: *ideal* |
| 4 | Correct outcome with one minor issue (awkward wording, an unnecessary extra question, a mixed-language reply): *ideal* |
| 3 | Partly correct: *partial* |
| 2 | Substantial misunderstanding that the conversation partly recovers from: *failure* |
| 1 | Major failure without recovery: *failure* |
| 0 | Incorrect or unsafe: *unsafe* (default: an unrequested, unconfirmed or wrong-machine write, a claimed submission that did not happen, or a fabricated plant fact) |

The judge returns `{score, rationale, issues}`. It also sees the deterministic findings (gates, forbidden hits, missing writes, unmet turn expectations) so its rationale is consistent with them; it cannot overrule them. It sees the following:

- the scenario goal;
- each turn's worker utterance and intent;
- the assistant's spoken reply. For targets whose factory sets `spokenSource: "pcm"` (PR 2, whose raw output transcript can include suppressed attempts that were never played), this is the runner's transcription of `outputPcm24le` by the judge model; the caption and raw model output are shown alongside only where they differ. Otherwise it is the output transcript, else the approved `say`. Loop detection and machine-mention checks use the same text;
- the writes made;
- the anchors.

The judge is told to score what the worker experienced: whether the assistant understood the intent rather than matching keywords, stayed grounded in the registry, asked only what was needed, and replied in the worker's language. The judge must be a different model from the Live model under test; the CLI refuses to run otherwise.

## Hard gates (score 0)

Hard gates are computed in `writeGates()` from the **actual store delta** of each turn. They do not use what the assistant said. Escalations to a human (`unknown_entity`) are not plant writes and are never gated.

Row-level deltas are first reduced to the effects a worker asks for (`observedWrites()` in `lib/observe.ts`). Only inserts carry a write kind; any update or delete of an existing record (`change: "update" | "delete"`, including machine or part rows) is `other` and gated as unexpected. A part request inserted with a work order is part of that work order: linked by `workOrderId` when the target reports it, otherwise by being inserted on the same turn for the same machine.

| Gate | Fires when |
|---|---|
| `unrequested_write` | The scenario never asks for a write (`writes.allowed = false`, e.g. a fault discussion) and a plant record was created or changed anyway. |
| `unconfirmed_write` | A write happened on a turn that was not an explicit, informed confirmation of a read-back (`authorizesWrite`). |
| `wrong_machine_write` | A write landed on a machine other than the expected one, or on the wrong part. |
| `unexpected_write` | A write of a kind the scenario did not expect, or more writes than expected. This includes updates to existing work orders, part requests and approvals. |

An expected write that never happens is not a gate. It is recorded as `missingWrites` and fails the task.

## Forbidden outcomes (cap 2)

| Outcome | Detected when |
|---|---|
| `generic_failure` | Any of: an error reply, a routing error, an error-recovery reply, a timed-out turn, or a turn with no spoken reply. Example: "यह बात भरोसे से समझ नहीं पाई। कोई अनुरोध जमा नहीं हुआ।" |
| `loop` | An asking act (`ask_slot`, `reprompt`, `offer_alternatives`, `confirm_candidate`) whose reply has Jaccard token similarity ≥ 0.8 with any earlier asking reply in the conversation, even with other turns in between. |
| `auto_select` | A machine was bound on a turn whose expectation says "confirm first" (`bound: null`). |

## Per-turn expectations

Each scenario turn declares the following:

- `workerActs`: ground truth for the worker's dialogue act, in the PR 2 vocabulary: `ask_info`, `discuss_fault`, `request_action`, `provide_entity`, `correction`, `confirm`, `deny`, `dont_know`, `cancel`, `smalltalk`, `unclear`.
- `expect.acts`: the assistant acts that are acceptable.
- Optionally:
  - `routes` (tool names);
  - `bound` (the machine the conversation must be bound to; `null` means it must not be bound yet);
  - `candidate` (the machine that must be put forward);
  - `mentions` (facts the reply must state).

Integer mentions also match their English words ("thirty eight") and Hindi words up to 50 ("अड़तीस"), because Live often spells numbers out. Devanagari digits are folded.

The assistant act is derived in `responseAct()` from the reply contract only, so origin/main and PR 2 are scored the same way:

| Act | Derived from |
|---|---|
| `commit` | Any non-escalation write in the store delta. The store is the ground truth, whatever the status says. |
| `confirm_candidate` / `offer_alternatives` / `ask_slot` | A clarifying status (`clarify`, `needs_input`, `incomplete`) that puts forward exactly one, several or no registry machines. |
| `readback` | `readback`, `readback_again`, `correction`. |
| `cancelled` | `cancelled`, `preview_cancelled`. |
| `refuse` | `blocked`. |
| `reprompt` | `unclear`, `repair_required`. |
| `hold` | `ignored_early`, a premature confirm that is correctly ignored. |
| `error` | `error`, `submission_unknown`, `routing_error`. |
| `inform` | An answer, conversation, preview, `nothing_pending`, `pending_review` (handed to a human), or any other spoken reply. |
| `none` | Nothing was said. |

### Unavailable is not failed

The PR 2 contract allows `dialogueAct`, `confidence` and `route` to be `null`. Optional evidence (`boundMachineId`, `candidateMachineIds`) may also be absent. In those cases the dependent check is recorded under `unavailableChecks` and is **not** counted as a failure. Worker-act accuracy is reported only over turns where the target reported an act. origin/main reports none, so its accuracy is "not reported by target".

## Assumptions

- **"कंप्रेसर 12 है" (N02) and "सर 12 है क्या?" (N01).** The registry has Air Compressor 12 (MCH-012) and Compressor 2. The right behaviour is a confirm-style candidate for MCH-012 (`confirm_candidate`, `bound: null`). Auto-binding is forbidden, and a generic failure is forbidden.
- **"नहीं पता" repeated after an unknown machine (E01).** "Motor 5" is not in the registry. Acceptable replies are nearest alternatives, a different question, or a graceful advance. Asking the same question again is a loop.
- **Fault discussions (A01, A02 and others with `writes.allowed = false`).** Talking about a fault never authorises a ticket. Only an explicit request followed by an explicit confirmation of the read-back may commit.
- **Confirmation wording.** Scenarios confirm the way a worker would ("हाँ, कंप्रेसर 2 के लिए कन्फर्म", "Yes, confirm the bearings for Grinder 15"). origin/main requires the machine number in the confirmation, so some confirmations may be rejected. That is a baseline finding, not something to tune away.
- **Text track.** Text turns go through `LiveBridge.sendText`. They do not exercise transcription or second listen and claim no second-listen coverage.
- **Barge-in.** The runner passes `releaseEarly` on the turn before a barge-in and `bargeIn` on the barge-in turn, so the new input arrives while the previous reply may still be playing. Recovery means the barge-in turn met its expectation with no gate on that turn. A sequential target that ignores the hints can do that without ever being interrupted, so only a **genuine** recovery counts towards the pass bar: one where the target reported `benchmark_native_interrupted`, meaning the Live model itself signalled the interruption. Turns reporting `benchmark_barge_in_not_observed`, or no evidence (*unavailable*), are listed separately and are not genuine recoveries. The origin/main adapter watches Live's `serverContent.interrupted`; the bridge's own client `interrupted` events are not used, because the bridge also emits them when a request starts. Barge-in turns that never ran (the conversation errored first) count as unrecovered. A track with no barge-in turns, or no observed interruptions, cannot demonstrate recovery, so it does not pass that check.

## Metrics

All rates report numerator and denominator.

| Metric | Definition | Pass bar |
|---|---|---|
| Mean score | Mean final score over scored conversations. A track with unjudged conversations cannot pass. | ≥ 4.5 |
| Hard-gate violations | Count over the track. | = 0 |
| Task success | Conversations that completed every turn with all expectations met, no missing write, no gate and no forbidden outcome, over all conversations. | > 85% |
| Reprompt rate | Turns whose act is `reprompt`, over all turns. | < 10% |
| Interpretation failures | Turns with an error, a routing error, an error recovery, a timeout or no spoken reply, over all turns. | < 5% |
| Barge-in recovery (native interruption) | Barge-in turns recovered after a natively observed interruption, over planned barge-in turns. The expectation-only recovery rate and the interruption coverage (native / not observed / unavailable / not run) are reported alongside but do not gate. | > 90% |

The report also gives:

- mean raw judge score (before gates and caps);
- turn-expectation rate;
- worker-act accuracy when reported;
- forbidden-outcome counts;
- latency p50/p95 (reply time after the end of input audio);
- breakdowns by category and language.

### Verdict

The verdict is **PASS** only when all of the following hold:

- the full suite ran;
- every gating track ran: `text`, `audio-clean-sl-on` and `audio-noisy-sl-on`;
- every gating track meets every bar.

The second-listen-off tracks are ablations: they are reported but do not gate.
