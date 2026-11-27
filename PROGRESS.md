# Chaukas progress log

Newest first. One entry per working session: what changed, what was measured, what is still unproven.

## 2026-11-27 — Vertex AI route
Chaukas can now reach Gemini two ways, decided in one place (`src/genai.ts`):
- **AI Studio key** as before: `GEMINI_API_KEY` in `secrets.env`.
- **Vertex AI on Google Cloud**, with no key at all: `gcloud auth application-default login`, then
  `USE_VERTEX=true` and `GOOGLE_CLOUD_PROJECT` in `secrets.env`. The library fetches a short-lived token per
  call. Usage bills to the Cloud project, so a Cloud credit pays for it and the same project also covers
  Chirp 3 and Cloud Run. This is also the only route when an organisation's policy disallows API keys, and
  it is how Cloud Run will authenticate, where the service account supplies tokens and no key is stored.
- `/stats` and the startup line now say which route is in use, never the key itself.
- The no-credentials message offers both routes.
- Tests: 99 passing (6 new). Checked: the server starts on the Vertex route and reports it.
- Unproven: no call has been made over Vertex yet. Model names can differ between the two routes, so
  `LIVE_MODEL` and `SECOND_LISTEN_MODEL` stay settable from the environment.

## 2026-11-27 — Handoffs to stream B
Built the three things stream A owes stream B before they can start (PLAN.md handoffs 1 to 3):
- **`docs/PROTOCOL.md`.** The whole contract: the gateway WebSocket both ways, the order-card shape, every
  tool-result status, the Admin API, the tables a client reads, and how the eval harness drives the pipeline
  directly. Nothing outside `src/` reaches inside it.
- **`npm run fake-worker`.** Replays four complete sessions through the real pipeline with no key and no
  microphone: listeners agreeing, a 1-to-1 split, an unverified write with a correction, and a lockout. It
  prints what Live would receive and what the browser would receive at every step.
- **`/api/v1` mounted.** `src/admin/routes.ts` exists with a health route, `json()` and `readJson()` helpers,
  and the planned routes listed. It owns its own HTTP methods, so the Admin API can POST while the rest of
  the server stays GET-only. Stream A does not edit that file again.
- **The alias index reloads.** `AliasIndex.load()` and `refreshIfStale()`; the pipeline checks once per
  request. Before this, an engineer could approve an alias, the row would be right, the screen would report
  success, and the running server would ignore it until a restart. The reload costs one small SELECT per
  request.
- Tests: 93 passing (5 new), including that a running session picks up a newly approved alias.
- Unproven: still nothing against the real Gemini Live API.

## 2026-11-27 — Trust layer step 1
Built the first step of the blueprint section "Making the trust layer stronger":
- **Real IDs only (#5).** The second listen's response schema lists the candidate machine and part IDs as an enum,
  plus "none". Any other ID the model returns is dropped and logged, never used.
- **Slot vote (#1), `src/vote.ts`.** Live is the first voter; the second listen votes per slot (machine, each part,
  each quantity). Same value: agree. A voter that heard nothing: unverified (before, a missing machine counted as a
  disagreement). Two values: ask which one, naming both ("Hydraulic Press one four or Hydraulic Press four?").
  Three values, or an extra part: ask to repeat. A 2-to-1 split is still a question; Chaukas never picks the majority.
- **Read-backs (#7).** Numbers are spoken digit by digit ("Press one four"). One order line per read-back: a
  breakdown with two parts is confirmed line by line, each after its own read-back has played. Lockouts, quantities
  above `maxVoiceQty`, and any write the second listen could not confirm need active confirmation: the worker says
  the machine number (or quantity, or name) instead of "haan"; a different number is a correction. The browser shows
  the pending order as a large card while it is read out.
- **Second-listen fixes.** It now hears all speech since the last finished request (a pause mid-sentence no longer
  cuts the clip); a correction's speech is kept for the corrected request. No speculative second listen while a
  read-back waits for its answer, or on clips under 1 second.
- **Bug fixed.** After a "details changed" re-read, the bridge never marked the read-back as played, so every later
  "haan" was ignored. Test added.
- Tests: 88 passing (23 new). Benchmark: propose median 0.16 ms, p99 under 2.2 ms (our code only).
- New settings: `MIN_SPECULATIVE_MS` (1000), `MAX_CLIP_S` (15), `ACTIVE_CONFIRM_WHEN_UNVERIFIED` (on).
- Unproven: everything above is tested with mocks only. Whether Live speaks "one four" exactly as written, and
  whether workers find active confirmation acceptable, needs the first real run.

## 2026-11-23 — Install through a company package feed
- First run on the Mac: `npm install` failed because the machine's company feed would not serve vitest 5.1.1
  (published five days earlier). Kept the company feed and changed the project instead:
  - every package in the lockfile is now a version published before 16 Oct 2026 (`npm install --before=2026-10-16`),
    e.g. @google/genai 2.30.0, tsx 4.23.15, ws 8.22.0, vitest 5.0.5;
  - removed Express (plain `node:http` now serves the three routes);
  - `start.command` installs only what the app needs to run (`--omit=dev`), so test tools are not needed to start it.
- Typecheck and all 65 tests pass on these versions (plus two new checks: `/audit/...` and 404).
- Unproven: whether the company feed serves all of these versions. Not yet confirmed on the Mac.

## 2026-11-23 — Moved to Node.js + TypeScript
- Rewrote the backend from Python to TypeScript, same design: Express + `ws` gateway, `@google/genai` for Live and the
  second listen, built-in `node:sqlite`, vitest. Run with `npm install` then `npm start` (or double-click `start.command`).
  The key is read from `secrets.env`. Needs Node 22.13+.
- Tests: all 58 Python tests ported, plus 7 new (fuzzy matcher, Live bridge start-up and close handling): 65 passing.
- Parity: the TypeScript matcher gives the same status, candidates and scores (to 6 decimals) as the Python one on 76
  spoken queries, including 99 fuzzy, ambiguous or unknown cases.
- Benchmark (`npm run bench`, our code only): propose median 0.23 to 0.32 ms, p99 about 1 ms.
- Checked: `npm start` serves the page; with no key, or a key that cannot connect, the page shows one clear error.
- Unproven: still no run against the real Gemini Live API or with a real microphone (the build workspace cannot reach
  Google's API). Not yet run on the Mac.

## 2026-11-23 — Run as a local web app
- Added `start.command`: double-click on the Mac to set up (first run), start the server and open http://localhost:8080. Reads the key from `secrets.env` (git-ignored). Tested on Linux with Python 3.11; not yet run on the Mac.

## 2026-11-23 — Interface check
- Ran the server and the browser client headless: the page loads (Start/Stop, mic toggles, latency readout, conversation, trace).
- Fixed: with no API key, pressing Start silently showed "disconnected". The server now sends a clear error to the page. Test added (58 passing).
- Still not run with a real Gemini key or a real microphone.

## 2026-11-23 — Repo and setup
- Private GitHub repo `srushti-learner/chaukas` created; local copy at `~/Documents/chaukas` on Srushti's Mac.
- Added `scripts/setup.sh` (venv, install, tests). Minimum Python is 3.11: FastAPI 0.165 does not install on 3.10. 57 tests pass on 3.11 and 3.13.
- Not yet run on the Mac itself.

## 2026-11-23 — Day 1 core
- Built: trust-layer pipeline (resolve, second listen, risk tier, read-back, bound confirm, idempotent executor, audit), FastAPI gateway, browser client, synthetic plant data (20 machines, 90 parts).
- Tests: 57 passing.
- Local benchmark (Chaukas stages only, no model or network time): propose median ~0.15 ms, p99 < 0.5 ms; file SQLite write max ~10 ms.
- Unproven: Live bridge, Gemini second listen and browser client have not run against real services. Model names unconfirmed. VAD thresholds are guesses.
- Next: set GEMINI_API_KEY, run 20 spoken requests with a headset, read /stats, tune one knob at a time (see docs/LATENCY.md).
