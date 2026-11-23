# Chaukas progress log

Newest first. One entry per working session: what changed, what was measured, what is still unproven.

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
