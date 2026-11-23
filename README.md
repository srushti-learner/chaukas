# Chaukas

A voice trust layer between Gemini Live and enterprise systems. Gemini Live understands the worker and only
**proposes** an action. Chaukas decides: it matches names to real records, checks the audio again with a second
Gemini listen, applies a risk tier, reads the exact action back, and executes only after the worker's confirm.
First proof: plant maintenance (technicians report breakdowns, request parts, check stock by voice).

Design rule for this repo: **low latency**. Every stage is timed from day one. See `docs/LATENCY.md`.

## Quick start
**On a Mac, easiest:** double-click `start.command` in Finder. It sets up on first run, starts the server and opens http://localhost:8080. Put your key in `secrets.env` (git-ignored) as `GEMINI_API_KEY=...`.

Needs Python 3.11 or newer (tests pass on 3.11 and 3.13; 3.10 cannot install FastAPI 0.165).
```bash
bash scripts/setup.sh                     # venv + install + tests in one step
# or by hand:
pip install -r requirements.txt
python -m pytest -q                       # 58 tests, about 1.5 s, no network needed
python scripts/bench_local.py             # latency of our own stages
export GEMINI_API_KEY=...                 # free key is fine for Day 1, synthetic audio only
uvicorn chaukas.server:create_app --factory --port 8080
# open http://localhost:8080 (localhost is allowed to use the mic; a phone needs https)
```
Never use real plant or patient data on a free-tier key.

## Layout
| Path | What it is |
|------|------------|
| `chaukas/pipeline.py` | the trust layer: propose, resolve, second listen, risk, read-back, confirm, execute |
| `chaukas/resolve.py`, `normalize.py` | match spoken names to real records (aliases, fuzzy, phonetic, Hindi number words) |
| `chaukas/second_listen.py` | independent Gemini Flash listen on the saved clip (plus a mock for tests) |
| `chaukas/risk.py`, `readback.py`, `confirm.py` | tier policy, read-back text and fingerprint, reply classifier |
| `chaukas/executor.py`, `audit.py`, `db.py`, `seed.py` | idempotent writes, audit trace, SQLite mock CMMS, synthetic plant data |
| `chaukas/live_bridge.py` | Gemini Live session: tool declarations, VAD settings, audio in and out |
| `chaukas/server.py`, `client/index.html` | FastAPI WebSocket gateway and a small browser client with a live latency readout |
| `tests/`, `scripts/bench_local.py` | tests and the local benchmark |

## Status
| Part | State |
|------|-------|
| Matching, risk, read-back, confirm binding, executor, audit, VAD, timing | built and tested |
| Interruption invalidates a pending action; early "haan" ignored; data change forces re-read | built and tested |
| Speculative second listen (parallel with Live) | built and tested with a mock; real cost and gain unmeasured |
| Gemini second listen (`GeminiSecondListener`) | written, **not run** against the real API |
| Live bridge (`live_bridge.py`) | written from the docs, **not run** against the real API |
| Browser client | syntax-checked, **not run** in a browser |
| Back-office approvals agent (ADK, Gemini Enterprise) | not started |
| Dialect memory (learn aliases from confirmed corrections, engineer approval) | index supports adding aliases; the learn-and-approve flow is not built |
| Voice undo, plant-system-down queue | not started (stretch goals) |

## Configuration
Environment variables, defaults in `chaukas/config.py` (see `.env.example`). Model names change often across Google's
docs: confirm `LIVE_MODEL` and `SECOND_LISTEN_MODEL` on Day 1.
