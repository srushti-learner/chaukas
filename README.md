# Chaukas

A voice trust layer between Gemini Live and enterprise systems. Gemini Live understands the worker and only
**proposes** an action. Chaukas decides: it matches names to real records, checks the audio again with a second
Gemini listen, applies a risk tier, reads the exact action back, and executes only after the worker's confirm.
First proof: plant maintenance (technicians report breakdowns, request parts, check stock by voice).

Who is building what, and by when: **[PLAN.md](PLAN.md)**. Two streams, one contract.

Design rule for this repo: **low latency**. Every stage is timed from day one. See `docs/LATENCY.md`.

Optional document-grounded plant knowledge: **[RAG prototype and setup](docs/RAG.md)**.
`npm run rag-demo` exercises synthetic PDFs with simulated local retrieval, no cloud
setup or uploads. For real local CPU embeddings, run `npm run embedding-setup -- bge-m3`,
then `npm run rag-demo -- --local`. BGE-M3 was selected from four measured local models;
indexing, search and quote selection run in Chaukas with no Google RAG calls.
The optional Google/cloud retrieval adapter has been removed.
RAG remains disabled by default; the signed-in UI still needs its existing account setup.
Source excerpts stay out of Gemini Live unless document transfer is explicitly approved.
For browser testing, `npm run rag-browser-demo` provides offline synthetic
onboarding on port 8081. With sharing approved and Gemini configured,
`npm run rag-live-demo` provides **Ask Gemini** and microphone input on port 8083,
with a persistent local demo index. These synthetic accounts are not production sign-in.
English, Hindi and Marathi reply languages are detected automatically per turn,
including switches within one conversation; there is no language dropdown.
Questions route automatically to approved plant evidence, labelled Gemini
general knowledge/logical reasoning, or live current date/time and outdoor temperature.
Weekday/date/time use the server clock with the automatically supplied browser
timezone; no GPS or language dropdown is needed. General internet search is not yet connected.
Weather without a city
automatically requests one browser-permissioned GPS/Wi-Fi fix; there is no setup
button. Native permission is still required; fixes expire in five minutes.
Chaukas does not persist coordinates or send them to Gemini.
Stock and work-order requests keep their existing structured tools and action gates.
Hindi/Marathi replies to English documents add a guarded Gemini text-translation call;
citations and source evidence stay in their original language. See the
[multilingual flow and limits](docs/RAG.md#english-documents-hindi-or-marathi-conversations).

Stack: **Node.js + TypeScript** (`node:http` + `ws`, `@google/genai`, built-in `node:sqlite`), plain HTML/JS client.

## Quick start
Needs **Node.js 22.13 or newer** (`node -v`). Install from https://nodejs.org or `brew install node`.

```bash
npm install
npm start            # http://localhost:8080
```
Put your Gemini key in `secrets.env` (git-ignored) as `GEMINI_API_KEY=...`. Get a free key at aistudio.google.com.
Without a key the page loads, and pressing Start explains what is missing.

On a Mac you can also double-click `start.command` in Finder: it installs on first run, starts the server and opens
the browser.

If your machine installs packages through a company feed: the lockfile pins every package to a version published
before 16 Oct 2026, because feeds often hold back brand-new releases. When you update packages, keep that in mind
(`npm install --before=YYYY-MM-DD` picks only versions older than a date).

Other commands (need the full `npm install`, which also brings the test tools):
```bash
npm test             # offline regression suite
npm run bench        # latency of our own stages (no model or network time)
npm run typecheck    # TypeScript check
npm run dev          # restart the server when a file changes
```
Never use real plant or patient data on a free-tier key.

## Layout
| Path | What it is |
|------|------------|
| `src/pipeline.ts` | the trust layer: propose, resolve, second listen, risk, read-back, confirm, execute |
| `src/resolve.ts`, `normalize.ts`, `fuzz.ts` | match spoken names to real records (aliases, fuzzy, phonetic, Hindi number words) |
| `src/secondListen.ts` | independent Gemini Flash listen on the saved clip, answers limited to real IDs (plus a mock for tests) |
| `src/vote.ts` | the slot vote: agree, unverified, split (ask which) or repeat, per machine, part and quantity |
| `src/risk.ts`, `readback.ts`, `confirm.ts` | tier policy, read-back steps (digits spoken one by one), challenges, fingerprint, reply classifier |
| `src/executor.ts`, `audit.ts`, `db.ts`, `seed.ts` | idempotent writes, audit trace, SQLite mock CMMS, synthetic plant data |
| `src/liveBridge.ts` | Gemini Live session: tool declarations, VAD settings, audio in and out |
| `src/server.ts`, `src/main.ts`, `client/index.html` | HTTP + WebSocket gateway, entry point, browser client with a live latency readout |
| `src/genai.ts` | which route reaches Google: an AI Studio key, or Vertex AI signed in with ADC |
| `src/admin/routes.ts` | the Admin API under `/api/v1` (the engineer's side; owned by the second stream) |
| `docs/PROTOCOL.md` | the contract every client builds against; `npm run fake-worker` replays it live |
| `test/`, `scripts/bench.ts` | tests (vitest) and the local benchmark |

## Status
| Part | State |
|------|-------|
| Matching, risk, read-back, confirm binding, executor, audit, VAD, timing | built and tested |
| Interruption invalidates a pending action; early "haan" ignored; data change forces re-read | built and tested |
| Trust layer step 1: real IDs only, slot vote, digit-by-digit read-backs, one order line per step, active confirmation, order card | built and tested with mocks |
| Speculative second listen (parallel with Live), on all speech since the last request | built and tested with a mock; real cost and gain unmeasured |
| Third voter (Chirp 3), behind a switch | not started (trust layer step 2) |
| Vertex AI route (no key; ADC, Cloud billing) | actual Gemini Live access verified using ADC and the configured project |
| Contract for other streams: `docs/PROTOCOL.md`, `npm run fake-worker`, `/api/v1` mounted, alias index reloads on a data-version change | built and tested |
| Gemini second listen (`GeminiSecondListener`) | written, **not run** against the real API |
| Live bridge (`src/liveBridge.ts`) | real Gemini Live tool calls, synthetic plant-document answers, transcripts and generated PCM audio verified |
| Browser client | basic normal-browser microphone question and spoken Gemini reply confirmed by the user; noisy-plant performance unverified |
| Back-office approvals agent (ADK, Gemini Enterprise) | not started |
| Plant-document RAG, page citations, approval/equipment/revision/access checks | opt-in local BGE-M3 CPU/SQLite prototype; selected synthetic excerpts grounded actual Gemini Live answers; Google RAG removed; real worker sign-in still pending |
| Dialect memory (learn aliases from confirmed corrections, engineer approval) | index supports adding aliases; the learn-and-approve flow is not built |
| Voice undo, plant-system-down queue | not started (stretch goals) |

## Configuration
Environment variables (or lines in `secrets.env`), defaults in `src/config.ts` (see `.env.example`). Model names change
often across Google's docs: confirm `LIVE_MODEL` and `SECOND_LISTEN_MODEL` on Day 1.
