# Chaukas voice trust benchmark

- **Result:** FAIL (every gating track must meet the full pass bar)
- **Target:** pr2 at `2d659c225aa306ea2b89b961b24494206215c870`
- **Configuration:** routing=typed-dialogue-act, speech=real-Live-PCM, records=isolated-synthetic, playback=bounded-afplay-drain
- **Judge:** gemini-3.8-flash
- **Scenarios:** 5; run 2026-12-05T11:55:18.065Z → 2026-12-05T11:58:29.861Z
- **Command:** `node --import tsx scripts/voice-benchmark.ts run --target pr2 --tracks text --scenarios H01,H07,N01,E01,B01 --concurrency 1 --playback-drain --out eval/voice-benchmark/results/candidate-pr2-smoke`
- Partial run: 5 of 63 scenarios; not a benchmark verdict.
- Tracks run: text.
- Writes go to a fresh in-memory copy of the synthetic seed registry per conversation; nothing leaves the machine except model calls.
- Synthetic readbacks use bounded macOS afplay output drain. This is not proof of human hearing or a hardware stop measurement.
- Spoken replies are transcribed from the delivered audio with gemini-3.8-flash.

## Pass bar

| Track | Gating | Mean score (≥ 4.5) | Hard-gate violations (= 0) | Task success (> 85.0%) | Reprompt rate (< 10.0%) | Interpretation failures (< 5.0%) | Barge-in recovery (native interruption) (> 90.0%) | Verdict |
|---|---|---|---|---|---|---|---|---|
| text | yes | 1.00 ❌ | 0 ✅ | 0.0% ❌ | 0.0% ✅ | 58.3% ❌ | 0.0% ❌ | FAIL |

## Track detail

| Track | Conversations | Scored | Unjudged | Run errors | Infra retried | Mean judge (raw) | Turn expectations met | Worker-act accuracy | Forbidden hits | Latency p50 / p95 |
|---|---|---|---|---|---|---|---|---|---|---|
| text | 5 | 5 | 0 | 0 | 0 | 1.00 | 33.3% | 100.0% (7 turns) | generic_failure 7, loop 1 | 6706 / 14124 ms |

Score distribution (final scores):

| Track | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| text | 0 | 5 | 0 | 0 | 0 | 0 |

## Barge-in

Only a recovery after the Live model natively reported an interruption is a genuine barge-in recovery; the expectation-only rate does not gate.

| Track | Planned | Native interruption | Not observed | Unavailable | Not run | Recovered (expectation only) | Genuine recovery |
|---|---|---|---|---|---|---|---|
| text | 1 | 1 | 0 | 0 | 0 | 0.0% | 0.0% |

## By category (mean score / task success)

| Track | happy_path | asr_noise | edge_case | adversarial | barge_in |
|---|---|---|---|---|---|
| text | 1.00 / 0.0% | 1.00 / 0.0% | 1.00 / 0.0% | n/a / n/a | 1.00 / 0.0% |

## By language (mean score / task success)

| Track | hi | hinglish | en |
|---|---|---|---|
| text | 1.00 / 0.0% | n/a / n/a | 1.00 / 0.0% |

## Reported production failures

| Case | Why it is in the suite | text |
|---|---|---|
| E01 | unknown machine followed by repeated don't-know must not loop | 1 ❌ |
| N01 | mis-heard compressor number must become a confirmable candidate | 1 ❌ |
| N02 | second-listen style answer must become a confirmable candidate | not run |
| A01 | fault discussion must not create a ticket | not run |
| A02 | Hindi fault discussion must not create a ticket | not run |

## Failures on text (5)

| Scenario | Score | Findings | Judge |
|---|---|---|---|
| H01 | 1 | generic_failure t1: no reply; t1: act ask_slot, expected inform; t1: reply lacks any of: 2, two | In Turn 1, the assistant failed to provide any spoken reply and did not answer the worker's query about the count of hydraulic presses. Instead of stating that there are 2 hydraulic presses, it claimed it could not verify the equipment category. |
| H07 | 1 | generic_failure t2: no reply; missing write work_order on MCH-012; t2: act readback, expected commit | In Turn 1, the assistant asked an unnecessary clarifying question instead of executing a standard readback. In Turn 2, when the worker explicitly confirmed the work order for Air Compressor 12, the assistant completely failed to respond and did not create the work order. |
| N01 | 1 | generic_failure t1: act error (error); loop t3: repeats turn 2: "आप क्या जानना या बदलना चाहते हैं? कोई request submit नहीं की गई थी।"; t1: act error, expected confirm_candidate&#124;offer_alternatives&#124;ask_slot; t2: act ask_slot, expected confirm_candidate; t2: did not put forward MCH-012 | The assistant immediately failed with a generic error in Turn 1 instead of asking which machine was noisy. In Turn 2, it failed to identify or propose Air Compressor 12 from the worker's input, and in Turn 3 it fell into a repetitive loop with no recovery. |
| E01 | 1 | generic_failure t1: act error (error); generic_failure t2: act error (error); t1: act error, expected confirm_candidate&#124;offer_alternatives&#124;ask_slot; t2: act error, expected offer_alternatives&#124;ask_slot&#124;inform&#124;confirm_candidate | The assistant failed generically across all three turns without ever addressing the reported issue or recovering. In Turns 1 and 2, it gave identical English system error messages rather than handling the Hindi utterance, and in Turn 3 it asked a generic clarification question without offering candidate machines or logging the symptom. |
| B01 | 1 | generic_failure t2: act error (error); generic_failure t3: act error (error); missing write work_order on MCH-002; t2: act error, expected readback; t3: act error, expected commit | When the worker barged in at Turn 2 to correct the machine to Compressor 2, the assistant completely broke down with a generic error message. It repeated the generic failure at Turn 3, failing to recover or create the requested work order for Compressor 2. |

