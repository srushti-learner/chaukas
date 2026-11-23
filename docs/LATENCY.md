# Latency: where time goes and how we keep it low

What the worker feels is **speech end -> first audio from Chaukas**. The browser client shows this number live and
reports it to `GET /stats` as `client_speech_end_to_first_audio`.

## Where the time goes

| # | Stage | What controls it | How we see it | Status |
|---|-------|------------------|---------------|--------|
| 1 | Speech ends -> Live decides the turn is over | Live VAD: `VAD_SILENCE_MS`, `VAD_END_SENSITIVITY` | part of `since_last_audio_to_tool_call` | **Biggest knob we control.** A third-party SDK's docs say Live's default end-of-speech wait is about 1.5 to 2 s and use 400 ms; we did not verify that. Measure. |
| 2 | Live understands, emits the tool call | model time | `since_last_audio_to_tool_call` (stage 1 + 2 together) | measure Day 1 |
| 3 | Chaukas local stages (match, risk, read-back build, audit) | our code, all in memory | `/stats` stages | **measured**: about 0.2 to 0.3 ms median, about 1 ms at the 99th percentile (see below) |
| 4 | Second listen | Flash model time, prompt size, thinking budget | `second_listen_model_ms` and `second_listen_wait` | measure Day 1. Started early, so we only wait for what is left. |
| 5 | Tool response -> first read-back audio | Live generation time | `tool_response_to_first_audio` | measure Day 1 |
| 6 | Network: browser <-> gateway <-> Google | region, mobile network | client number minus the rest | measure Day 1 |
| 7 | Client playback buffering | small fixed schedule (10 ms) | - | negligible by design |

Reads (stock, open work orders) skip the second listen and the read-back, so they are stages 1, 2, 3, 5 only.

## What the code already does for latency
- One persistent WebSocket per worker. Audio is forwarded as it arrives; the only buffering is a 20 ms VAD frame.
- Reads skip the second listen and the read-back.
- The speaker's utterance end is detected on the gateway, and the second listen **starts then**, in parallel with Live.
  The tool call only waits for the remaining time (tested: a 400 ms second listen started 300 ms before the call adds
  under 250 ms, which a test asserts).
- Matching uses an in-memory index (about 0.013 ms per lookup; the fuzzy score uses a bit-parallel LCS on a query compiled once). The database is touched only for live stock, duplicate
  checks, the audit row and the final write.
- Fewer clarification turns: spelling variants of number words ("chauda" for "chaudah") resolve without asking.
  A clarification costs a whole extra round trip, which is more than any local stage.
- The audio path never blocks on a slow backend: audio that arrives before Live connects is queued up to a limit, then dropped instead of building delay.
- A second listen that times out does not block the worker: the read-back still happens and the audit marks it `timeout`.

## Local benchmark (our own code only)
`npm run bench` on the build container (Node 22, x86_64, 2 vCPU), 225 write requests:

- propose (all local stages): median 0.23 to 0.32 ms, 99th percentile about 1 to 1.2 ms, worst about 5.7 ms
- confirm -> executed: median about 0.2 ms; on a file database the 99th percentile was about 0.9 ms
  and the worst single write about 10.7 ms (disk sync). Fine for now, but note it.

The earlier Python version measured about half of these medians. Both are far below one model round trip.

This excludes every model and network stage. It says our code is not the bottleneck. It says nothing about the total.

## Starting targets (our choice, not measured)
- Read answers start within about 1.5 s of speech end.
- Write read-backs start within about 2.5 s of speech end.
Revise after the first measurements. If the second listen costs too much, make it the thing we trade first, after
measuring what it buys in wrong actions avoided.

## Day 1 measurement plan (about 2 hours)
1. Confirm model names (`LIVE_MODEL`, `SECOND_LISTEN_MODEL`) against the current Google docs and a quick test call.
2. Run the server, open the client on a phone with a headset, and speak 20 requests (10 reads, 10 writes).
3. Read `/stats`. Record median and 95th percentile for `client_speech_end_to_first_audio`,
   `since_last_audio_to_tool_call`, `second_listen_model_ms` (in the trace notes), `tool_response_to_first_audio`.
4. A/B, one change at a time, 20 requests each:
   - `VAD_SILENCE_MS` 300 / 400 / 600 (also count cut-off sentences from slower speakers)
   - `SPECULATIVE_SECOND_LISTEN` on / off
   - `SECOND_LISTEN` on / off (then compare wrong actions on the same audio)
   - `SECOND_LISTEN_CANDIDATES` full / shortlist
   - mic processing toggles in the client (echo cancel, noise suppression, auto gain)
5. Move the gateway closer to the workers (a region near India; check which regions serve the Live API) and re-measure.
6. Pick defaults from the table of results and write them down.

## Known gaps (be honest about these)
- `src/liveBridge.ts` has **not** run against the real Live API yet. The first real run will show what differs (message
  shapes, model name, when the tool call arrives relative to the end of speech).
- The browser client loads and reports errors in a headless browser, but has not run with a real microphone. Echo cancellation and gapless playback are untested.
- The gateway VAD threshold (`GW_VAD_THRESHOLD`) is a guess. Plant noise will need a different value, or a different method.
- Whether Live emits `voiceActivity` signals is unknown. The bridge forwards them to the client trace so we can see.
- Function calls are sequential in Live: the model waits for our tool response. That is what we want for writes, but it
  means the read-back cannot start before the second listen has finished.
