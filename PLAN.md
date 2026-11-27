# Plan: 27 Nov to 19 Dec 2026

Two people build in parallel.

- **Stream A — voice trust layer and backend.** Srushti.
- **Stream B — Android app and engineer approvals.** Partner.

The reasoning behind every item is in the blueprint. This file is the working copy
we both tick off. Dates are the day work starts and the day it should be done.

## Fixed dates

| Date | What |
|------|------|
| 3 Dec | Idea submission closes |
| 6 Dec | **Prototype due** |
| 7 to 13 Dec | Organisers evaluate |
| 18 to 19 Dec | Demo day |

## How the two streams stay apart

### The contract

The apps never touch the trust layer's internals. They talk to two things:

- the gateway WebSocket at `/ws`
- the Admin API under `/api/v1`

Both are written down in `docs/PROTOCOL.md` on **28 Nov**, together with
`scripts/fakeWorker.ts`, which replays a recorded session. With those two, stream B
can build and test the whole app without a Gemini key and without waiting for
stream A.

After 28 Nov the contract changes only when both of us agree, in one commit that
updates the doc, the server and the apps together.

### Who owns which files

| Area | Files | Owner |
|------|-------|-------|
| Trust layer, gateway, executor | `src/`, except `src/admin/` | A |
| Tests, eval harness, benchmark | `test/`, `eval/`, `scripts/` | A |
| Android app | `android/` | B |
| Engineer approvals app | `src/admin/`, `admin-web/` | B |
| Browser client (fallback demo) | `client/` | B |
| The contract | `docs/PROTOCOL.md` | both, by agreement |

`src/server.ts` is the one shared file. A mounts `src/admin/routes.ts` there once on
28 Nov. After that nobody edits it.

### Git

- Branch per piece of work: `a/third-voter`, `b/order-card`.
- Small pull requests into `main`. `main` always passes `npm test`.
- Never edit a file you do not own. If you need a change there, ask; it is a
  one-line message, not a merge conflict.
- Pull `main` before you start each day.

### Where the streams meet

| Date | What |
|------|------|
| 1 Dec | The app makes its first call to A's local server |
| 5 Dec | Both run against Cloud Run |
| 6 Dec | Prototype goes in |

## Stream A — voice trust layer (Srushti)

### 27 to 29 Nov: first real run

- [x] Trust layer step 1: real IDs only, slot vote, digit-by-digit read-backs,
      active confirmation, order card (done 27 Nov, 88 tests)
- [ ] Freeze the protocol in `docs/PROTOCOL.md`; add `scripts/fakeWorker.ts` (28 Nov)
- [ ] Gemini key in `secrets.env`, then a real breakdown report end to end
- [ ] Vertex AI switch: sign-in instead of a key, plus project and region settings,
      so one Google Cloud project and its credit cover Gemini, Chirp 3 and Cloud Run

### 30 Nov to 1 Dec: third voter

- [ ] Voter interface, a fake voter for tests, Chirp 3 adapter, off by default
- [ ] Chirp 3 stream opened only on speech, with the line's machine and part names
      as phrase hints
- [ ] Google Cloud project with billing, then a real Chirp 3 run

### 30 Nov to 4 Dec: measurement

- [ ] Latency harness for modes A to D, plus a mode with the third voter on
- [ ] Noise lab with each layer switched off in turn. The number that decides the
      third voter's worth: how often the two Gemini listeners agree on a wrong value
- [ ] Cost meter: measured token counts per verified write, replacing the estimates

### 2 to 3 Dec: the features the demo needs

- [ ] Voice undo: "undo that" reverses the last write inside a short window, as a
      new audited record, never a silent delete
- [ ] Offline queue: when the plant system is down, writes wait in the outbox and
      replay in order under the same idempotency key
- [ ] Dialect memory, capture half: a confirmed correction becomes a candidate alias
      for the engineer to approve

### 4 to 5 Dec: deploy

- [ ] Cloud Run in Mumbai, secrets in Secret Manager, session affinity on
- [ ] Both streams tested against the deployed service

## Stream B — Android app and approvals (partner)

Start here: read `docs/PROTOCOL.md`, then run `npm run fake-worker` to see a full
session replayed. You do not need a Gemini key for any of week one.

### 27 to 28 Nov: skeleton

- [ ] Android project (Kotlin, Jetpack Compose), microphone permission, Start button
- [ ] WebSocket client built against `docs/PROTOCOL.md` and the fake worker
- [ ] 16 kHz PCM mono capture out, 24 kHz PCM playback in: hear your own voice
      come back

### 29 Nov to 2 Dec: the worker's app

- [ ] The order card: machine, problem and part lines in large text, the line being
      read back in bold. Same shape as `client/index.html`
- [ ] Hands-free loop: speak, hear the read-back, answer. Screen stays awake and
      readable in gloves and glare
- [ ] Connection state and automatic reconnect, including what the worker sees when
      the network drops mid-order
- [ ] **Decision gate 1 Dec** (see below)

### 3 to 4 Dec: engineer approvals

- [ ] Approvals list: pending lockouts and large orders, with who asked, when, and
      the audio clip
- [ ] Approve or reject with a reason; the worker hears the outcome in their next
      session
- [ ] Served from the Admin API under `/api/v1`, so the same screens work for a
      plant engineer on a laptop

### 5 Dec: dialect memory

- [ ] Candidate aliases from confirmed corrections, each with approve or reject
- [ ] An approved alias is live for every worker at the next data version

## Both, 7 to 13 Dec

- [ ] Demo video and posts
- [ ] Floor test with real noise

## Decision gates

**1 Dec, Android go / no-go.** If voice in and out is not working on a real phone by
the end of 1 Dec, the browser client becomes the demo and stream B moves to
approvals early. The browser client already works, so the demo is never at risk.
Judge it on one question: can you speak into the phone and hear Chaukas answer?

**4 Dec, third voter in or out.** If the noise lab shows the two Gemini listeners
rarely agree on a wrong value, the third voter is adding cost without catching much.
Keep it behind its switch, report the number, and do not turn it on for the demo.

## The prototype is done when

- [ ] A real Gemini Live session completes a breakdown report end to end:
      read-back, "haan", work order
- [ ] The same works from the Android app on a real phone, over mobile data
- [ ] The latency table for modes A to D exists, with p50 and p95 (Feedback 1)
- [ ] Wrong actions per 100 are measured at three noise levels, with and without
      each layer (Feedback 2)
- [ ] Cost per verified write comes from measured token counts, not estimates
      (Feedback 3)
- [ ] The service runs on Cloud Run in Mumbai; an engineer approves a lockout from
      their own app and the worker hears the outcome

## Right now

- **A:** get a Gemini key into `secrets.env` and do the first real run. Then write
  `docs/PROTOCOL.md` so B is unblocked.
- **B:** install Android Studio, create the project, and read `docs/PROTOCOL.md` as
  soon as it lands.
