# Latency: where time goes and how we keep it low

**Status: 9 Dec 2026.** The bridge has run against the real Gemini Live API,
and the full prototype is deployed on Cloud Run. That establishes integration,
not a current end-to-end latency result or industrial-noise qualification.

The browser reports **speech end -> first audio from Chaukas** to gateway
`/stats` as `client_speech_end_to_first_audio`. First audio is not necessarily a
useful grounded answer, complete readback or verified write receipt. Report those
milestones separately; an acknowledgement cannot stand in for task completion.
The current application uses visible stages/elapsed time during slow operations,
not a separate spoken-progress session.

## Where the time goes

| # | Stage | What controls it | How we see it | Status |
|---|-------|------------------|---------------|--------|
| 1 | Speech ends -> Live decides the turn is over | Live VAD: `VAD_SILENCE_MS`, `VAD_END_SENSITIVITY` | part of `since_last_audio_to_tool_call` | **Biggest knob we control.** A third-party SDK's docs say Live's default end-of-speech wait is about 1.5 to 2 s and use 400 ms; we did not verify that. Measure. |
| 2 | Live understands, emits the tool call | model time | `since_last_audio_to_tool_call` (stage 1 + 2 together) | Real calls observed; no current-build distribution established here |
| 3 | Chaukas stages (match, risk, read-back build, persistence/audit) | local code plus configured SQL/vendor paths | `/stats` stages | Historical local microbenchmark below; not Cloud Run/SQL/vendor timing |
| 4 | Second listen | Flash model time, prompt size, thinking budget | trace `second_listen_model_ms` and `second_listen_wait` | Real synthesized-audio checks exist; speculation overlaps work, not a measured final-build gain |
| 5 | Tool response -> first authorised audio | Live generation time | `tool_response_to_first_audio` | Not equivalent to a complete useful answer or playback drain |
| 6 | Network: browser <-> gateway <-> Google | region, mobile network | correlated client/server traces | Current mobile/plant-network distribution unqualified; overlapping stages cannot simply be subtracted |
| 7 | Client playback buffering | scheduling, device and browser | playback/drain observations | Hardware/echo/gapless behavior still needs qualification |

Stock/open-order reads skip write verification and confirmation readback. Unresolved
discussion/read turns can still consume a speculative second-listen hint; document
answers can add retrieval/composition. Do not equate every read with the same path.

## What the code already does for latency
- One persistent WebSocket per worker. Audio is forwarded as it arrives; the only buffering is a 20 ms VAD frame.
- Structured reads skip write verification/readback, subject to the hint distinction above.
- The speaker's utterance end is detected on the gateway, and the second listen **starts then**, in parallel with Live.
  The tool call only waits for the remaining time (tested: a 400 ms second listen started 300 ms before the call adds
  under 250 ms, which a test asserts).
- Matching uses an in-memory index (about 0.013 ms per lookup; the fuzzy score uses a bit-parallel LCS on a query compiled once). The database is touched only for live stock, duplicate
  checks, the audit row and the final write.
- Fewer clarification turns: spelling variants of number words ("chauda" for "chaudah") resolve without asking.
  A clarification costs a whole extra round trip, which is more than any local stage.
- The audio path never blocks on a slow backend: audio that arrives before Live connects is queued up to a limit, then dropped instead of building delay.
- A proposal second-listen timeout can produce an unverified readback, not agreement;
  some operations require independent verification and block instead. Confirmation
  has its own hearing checks and [bounded outage/demo exception](VOICE_INTENT.md#confirmation-policy-and-demo-exception).

## Historical local benchmark (our own code only)
`npm run bench` on the build container (Node 22, x86_64, 2 vCPU), 225 write requests:

- propose (all local stages): median 0.23 to 0.32 ms, 99th percentile about 1 to 1.2 ms, worst about 5.7 ms
- confirm -> executed: median about 0.2 ms; on a file database the 99th percentile was about 0.9 ms
  and the worst single write about 10.7 ms (disk sync). Fine for now, but note it.

The earlier Python version measured about half of these medians. Both are far below one model round trip.

This excludes every model and network stage and is not a measurement of the
current deployed build, PostgreSQL, vendor calls or grounded-answer composition.
It cannot establish the present bottleneck or total.

## Recorded real-model evidence and limits

The saved [5 Dec baseline report](../eval/voice-benchmark/results/baseline-origin-main/report.md)
records real Live/model calls on source `27bc2d1e93a39338b17e16d15341b59626608b07`;
its gating tracks failed the quality/pass bar. The
[candidate smoke report](../eval/voice-benchmark/results/candidate-pr2-smoke/report.md)
is five of 63 scenarios on `2d659c225aa306ea2b89b961b24494206215c870`, with typed
input, real Live PCM and bounded output drain; it is partial and its observed
cases failed. Those historical harness latency columns are not a current
browser speech-end-to-useful-answer result or a controlled before/after comparison.

Earlier [MaintainX voice checkpoints](MAINTAINX.md#clarification-and-native-voice-checkpoint)
also record bounded real-model/synthetic-audio checks, not factory-microphone
qualification. The [current deployment snapshot](CLOUD_RUN.md#current-deployment-9-dec-2026)
does not supply a new latency distribution. No benchmark or paid model probe
was rerun for this documentation update; current final-build p50/p95 and
measured superiority remain unestablished.

## Historical starting targets (our choice, not measured acceptance)
- Read answers start within about 1.5 s of speech end.
- Write read-backs start within about 2.5 s of speech end.
These are initial planning targets, not achieved results. Any future verifier
tradeoff requires separately approved paired latency/error measurements; reducing
verification cost is not evidence that safety is preserved.

## Future qualification plan (requires separate approval and usage budget)

This is not an instruction to restart the stopped benchmark/model campaigns.
Pin source, image, model/configuration, authentication/confirmation mode, device,
network and dataset before comparing results.

1. Confirm model names (`LIVE_MODEL`, `SECOND_LISTEN_MODEL`) against current provider documentation; any test call requires separate approval.
2. Run the server, open the client on a phone with a headset, and speak 20 requests (10 reads, 10 writes).
3. Read `/stats`. Record median and 95th percentile for `client_speech_end_to_first_audio`,
   `since_last_audio_to_tool_call`, `second_listen_model_ms` (in the trace notes), `tool_response_to_first_audio`.
   Separately label first useful grounded answer, complete readback/playback,
   confirmation and verified receipt; retain failures, timeouts and exclusions.
4. A/B, one change at a time, 20 requests each:
   - `VAD_SILENCE_MS` 300 / 400 / 600 (also count cut-off sentences from slower speakers)
   - `SPECULATIVE_SECOND_LISTEN` on / off
   - `SECOND_LISTEN` on / off (then compare wrong actions on the same audio)
   - `SECOND_LISTEN_CANDIDATES` full / shortlist
   - mic processing toggles in the client (echo cancel, noise suppression, auto gain)
5. Move the gateway closer to the workers (a region near India; check which regions serve the Live API) and re-measure.
6. Pick defaults from the table of results and write them down.

## Known gaps (be honest about these)
- Real API/tool/audio checks and a user-reported basic browser microphone exchange
  exist. They do not prove current-build end-to-end success, echo cancellation,
  gapless playback, physical interruption latency or noisy-floor reliability.
- The gateway VAD threshold (`GW_VAD_THRESHOLD`) is a guess. Plant noise will need a different value, or a different method.
- Provider activity/interruption observations are not a validated plant-noise VAD
  or hardware playback-stop measurement.
- Function calls are sequential in Live: the model waits for our tool response. That is what we want for writes, but it
  means the read-back cannot start before the second listen has finished.
