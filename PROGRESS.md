# Chaukas progress log

Newest first. One entry per working session: what changed, what was measured, what is still unproven.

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
