# Plan: 27 Nov to 19 Dec 2026

Two people, three workstreams.

| Stream | What | Owner |
|--------|------|-------|
| **A** | The Chaukas trust layer and backend | Srushti |
| **B1** | The eval harness: prove the three numbers the reviewers asked for | Partner |
| **B2** | The Admin API: the engineer's side of the loop | Partner |

B1 and B2 are both the partner's; B1 comes first because it is fully independent
and because its results are what the submission is judged on.

## Decisions already taken

Settled, so we do not re-argue them mid-week:

- **No phone app before 6 Dec.** The browser client is the demo. Android is out (no
  device). iOS native needs a Mac and expires every 7 days on a free Apple account.
  When someone picks it up later, a PWA built from `client/index.html` is the route,
  tested with echo cancellation **off** because of the iOS 27 crackling bug where
  AudioWorklet playback clicks while a mic stream is open.
- **Chaukas never picks the majority.** A 2-to-1 split between listeners is a
  question to the worker, not a decision. Asking costs seconds; a wrong write costs
  far more.
- **A listener that heard nothing is "unverified", never "disagrees".**
- **Numbers are read digit by digit** ("Press one four"), one order line per
  read-back.
- **Lockouts, large quantities, and anything unverified need active confirmation:**
  the worker says the machine number back, not "haan".
- **Third voter stays behind a switch** until the noise lab says it earns its cost.

## Fixed dates

| Date | What |
|------|------|
| 3 Dec | Idea submission closes |
| 6 Dec | **Prototype due** |
| 7 to 13 Dec | Organisers evaluate |
| 18 to 19 Dec | Demo day |

## Handoffs: what B needs from A, and when

This is the part to watch. Everything else runs in parallel.

| # | Handoff | Needed by | Date | What breaks without it |
|---|---------|-----------|------|------------------------|
| 1 | `docs/PROTOCOL.md` + fake-worker script | B1, B2 | 28 Nov | Nothing stable to build against |
| 2 | `/api/v1` mounted in `src/server.ts` | B2 | 28 Nov | Admin routes 404 |
| 3 | Alias index reloads on data-version change | B2 | 28 Nov | Approved aliases are silently ignored by the running server |
| 4 | Gemini key working, first real run | B1 | 29 Nov | Latency and cost numbers are meaningless |
| 5 | Third-voter switch | B1 | 1 Dec | Cannot measure mode E |
| 6 | Corrections captured as candidate aliases | B2 | 2 Dec | Nothing for the engineer to approve |
| 7 | Worker hears the approval outcome | B2 | 2 Dec | The approval loop stays open |
| 8 | Audio clips saved (optional) | B2 | 2 Dec | Approvals screen shows the transcript instead |

Handoff 3 is the non-obvious one. `AliasIndex.fromDb()` runs once at server start.
Approve an alias and the database is right, the screen says it worked, and the
running server keeps ignoring it. It looks like B2's bug and it is not.

## Working rules

**The contract.** B never reaches inside `src/`. B1 goes in through
`chaukas.propose()` and `chaukas.handleReply()`, the same functions the server
calls. B2 goes in through the database and its own routes. Both are written down in
`docs/PROTOCOL.md` on 28 Nov. After that the contract changes only when both agree,
in one commit that updates the doc and both sides together.

**Files.**

| Area | Files | Owner |
|------|-------|-------|
| Trust layer, gateway, executor | `src/`, except `src/admin/` | A |
| Unit tests, benchmark | `test/`, `scripts/` | A |
| Eval harness and test set | `eval/` | B1 |
| Admin API and engineer screens | `src/admin/`, `admin-web/` | B2 |
| Browser client | `client/` | A for now |
| The contract | `docs/PROTOCOL.md` | both, by agreement |

`src/server.ts` is the one shared file. A mounts `src/admin/routes.ts` there once on
28 Nov and nobody edits it again.

**Git.** Branch per piece of work (`a/third-voter`, `b/noise-mixer`). Small pull
requests into `main`. `main` always passes `npm test`. Pull `main` before starting
each day.

---

# Stream A — Chaukas core (Srushti)

## 27 to 29 Nov

- [x] **Trust layer step 1.** Real IDs only, slot vote, digit-by-digit read-backs,
      active confirmation, order card. *Done 27 Nov, 88 tests passing.*
- [x] **`docs/PROTOCOL.md` and the fake worker.** Write down the `/ws` message
      shapes, the tool-result statuses, the Admin API endpoints, and the database
      tables B2 will read. Add `scripts/fakeWorker.ts`, which replays a recorded
      session through the pipeline with mock listeners.
      *Done when:* the partner can run one command and watch a full session
      complete without a Gemini key.
- [x] **Mount `/api/v1`.** One line in `src/server.ts` pointing at
      `src/admin/routes.ts`, plus an empty `src/admin/routes.ts` that returns 200 on
      a health path. *Done when:* `GET /api/v1/health` answers.
- [x] **Alias index reload.** `AliasIndex` re-reads from the database when
      `data_version` changes, so an approved alias goes live without a restart.
      *Done when:* a test adds an alias, bumps the version, and the resolver matches
      it on the next request.
- [ ] **First real run.** Gemini key in `secrets.env`, then a breakdown report end
      to end against the real Live API.
      *Done when:* speak, hear the read-back, say the machine number, a work order
      exists in the database.
- [x] **Vertex AI switch.** Sign-in instead of a key, with project and region
      settings, so one Google Cloud project and its credit cover Gemini, Chirp 3 and
      Cloud Run. *Done when:* the same session works with no key in `secrets.env`.

## 30 Nov to 1 Dec: the third voter

Blueprint technique #4: a listener built differently, so a wrong answer has to fool
two kinds of model, not two copies of one.

- [ ] **Voter interface and a fake voter.** Generalise the second listener into a
      list of voters. The fake one lets tests simulate a specific mishearing.
      *Done when:* `vote()` takes N results and the existing tests still pass.
- [ ] **Chirp 3 adapter, off by default.** `thirdVoter: "off" | "chirp3"`. The
      stream opens only when the gateway hears speech, never for the whole session,
      because silence is billed too. Phrase hints carry the line's machine and part
      names, under Chirp 3's 1,000-phrase limit.
      *Done when:* with the switch off, nothing changes; with a fake voter on,
      a three-way split asks the worker to repeat.
- [ ] **Real Chirp 3 run.** Needs the Google Cloud project with billing.
      *Done when:* a real clip returns a transcript that the resolver turns into IDs.

## 2 to 3 Dec: the features the demo needs

- [ ] **Capture corrections as candidate aliases.** When the worker corrects
      Chaukas, write what they said into `aliases` with `status='pending'` and
      `source='learned'`. *Done when:* a corrected request leaves a pending row.
- [ ] **Worker hears the approval outcome.** When an approval is decided, the next
      session tells the worker. *Done when:* approve a lockout from the API, start a
      session, hear the result.
- [ ] **Voice undo.** "Undo that" reverses the last write inside a short window, as
      a new audited record, never a silent delete.
      *Done when:* a work order is created, undone, and both records exist with the
      reversal pointing at the original.
- [ ] **Offline queue.** When the plant system is down, writes wait in the outbox
      and replay in order under the same idempotency key.
      *Done when:* with the adapter forced to fail, the worker still gets a
      confirmation, and the write lands once when it recovers.
- [ ] **Save audio clips** (optional, for the approvals screen).

## 4 to 5 Dec: deploy

- [ ] **Cloud Run, Mumbai.** Secrets in Secret Manager, session affinity on,
      WebSocket timeout set. *Done when:* the public URL runs a full session.
- [ ] **Both streams against the deployed service.**

---

# Stream B1 — the eval harness (partner)

This answers all three pieces of reviewer feedback. It is a test rig around Chaukas:
it feeds requests in through the front door, reads the decision out, and compares it
to the right answer. It never reaches inside `src/`.

## 27 to 29 Nov: the test set (no code dependency at all)

- [ ] **Write the script of 100 requests.** This is the most important hour of the
      whole stream, because everything is scored against it. It must include:
      - The confusable pairs from the seed data, which is where wrong writes come
        from: Press 4 / Press 14, Lathe 3 / Lathe 13, CNC 7 / CNC 17,
        Compressor 2 / 12, Grinder 5 / 15, Drill 9 / 19, bearing 6205 / 6305.
      - A mix of Hinglish, Hindi and English, including Hindi number words
        ("press chaudah", "chhe do shunya paanch").
      - All five request types: report a breakdown, request a part, check stock,
        list work orders, request a lockout.
      - Some quantities above 20, which make a request safety-critical.
      - A few deliberately ambiguous ones ("press"), and a few corrections
        ("nahi, press 4 hai").
- [ ] **Record them.** A phone in a quiet room, ideally more than one speaker.
      Save as 16 kHz mono WAV.
- [ ] **Label them.** One JSON file: for each clip, the correct machine ID, part
      IDs, quantities, and request type. *Done when:* every clip has a label and the
      labels use real IDs from the seed data.

## 28 to 29 Nov: the noise mixer

- [ ] **`eval/mix.ts`.** Takes the NOISEX-92 factory-floor recording and layers it
      over each clean clip at three signal-to-noise levels (suggest +10, +5 and 0 dB).
      *Done when:* 100 clips become 300 noisy clips plus the originals, and you can
      hear the difference between levels.

## 29 to 30 Nov: the decision-mode runner (works with no key)

- [ ] **`eval/run.ts`, decision mode.** Instead of audio, feed in what Live
      proposed plus a simulated second hearing, and record Chaukas's decision.
      Simulate the mishearings you care about: 14 heard as 40, 6205 as 6305.
      *Done when:* you can run 1,000 simulated cases in seconds and get a table of
      what Chaukas did.
- [ ] **The scoring code.** Compare a decision to a label and classify it. This is
      shared by both modes.

## 30 Nov to 2 Dec: audio mode (needs handoff 4)

- [ ] **`eval/run.ts`, audio mode.** Same scoring, real clips, real Gemini.
- [ ] **The eight metrics from the blueprint**, per noise level:

      | Metric | What it is |
      |--------|-----------|
      | Wrong proposals per 100 | Live's raw tool call names a wrong machine, part or quantity. The "without Chaukas" baseline |
      | Wrong read-backs per 100 | A wrong action survives resolving and the second listen and reaches the read-back |
      | Wrong writes per 100 | A wrong action is actually written. The safety number |
      | Caught by | Which layer stopped each wrong proposal: resolver, second listen, or the worker |
      | Clarifications per task | Extra questions asked. The usability cost of caution |
      | Task success | Share of requests ending in the correct record |
      | Latency by noise level | Noise may lengthen end-of-speech detection |
      | False starts per minute | Speech detected in noise-only audio. Tunes the gateway threshold, which is currently a guess |

      Wrong writes are measured twice: once with a harness that always says "haan"
      (the worst case), once with a person who actually listens to the read-back.

## 1 to 2 Dec: latency (Feedback 1)

- [ ] **Run the same clips in each mode**, from the blueprint's table:

      | Mode | Second listen | Candidates sent |
      |------|---------------|-----------------|
      | A, baseline | Off | None |
      | B | Started at the tool call | Full list |
      | C, current design | Started at end of speech, in parallel | Full list |
      | D | Started at end of speech, in parallel | Top 8 per spoken name |
      | E | As C, plus the third voter | Full list |

- [ ] **Report median and 95th percentile** for each, end of speech to first audio
      back. *Done when:* the table exists with real numbers and C minus A is the
      honest cost of verification.

## 2 to 3 Dec: cost and the report

- [ ] **Cost meter.** Read actual token counts from the API responses and compute
      cost per verified write and per read, replacing the blueprint's estimates.
- [ ] **The report.** The tables and charts that go into the submission.
- [ ] **State the limits honestly.** 100 clips at 3 noise levels is 300 runs. Zero
      wrong writes in 300 runs supports "below roughly 1 in 100" at 95% confidence,
      not 1 in 1,000. Claiming 1 in 1,000 would need about 3,000 clean runs. Say
      what the evidence supports and no more.

---

# Stream B2 — Admin API and back-office (partner)

The worker speaks; the engineer needs a screen. Today a lockout request is written
to the `approvals` table and **nobody ever sees it**, so the loop is open.

The database already has what this needs: `approvals` with a `status` column
defaulting to `pending`, `aliases` with `approved | pending` and a `source` of
`seed | drafted | learned`, and `audit` written on every turn.

**B1 comes first.** One person cannot run both streams before 6 Dec, and the
evidence is what the submission is judged on. B2 takes the three days after the
measurements are in, and the parts that are polish rather than proof wait until
after the prototype.

## 3 to 5 Dec: approvals and closing the loop (needs handoffs 2 and 7)

- [ ] **List pending approvals.** `GET /api/v1/approvals?status=pending`, showing
      kind, payload, who asked, when.
- [ ] **Approve or reject.** `POST /api/v1/approvals/:id` with a decision and a
      reason. *Done when:* a lockout created by a voice session appears on the list
      and can be decided.
- [ ] **The engineer page.** A plain page in `admin-web/` listing pending items with
      two buttons. Plain HTML is fine; the demo is about the loop, not the styling.
- [ ] **The worker hears the outcome.** Approve a lockout on the screen, start a
      voice session, and Chaukas says it was approved.
      *Done when:* the full round trip works end to end. This is the demo.

## After the prototype, 7 to 13 Dec: polish for demo day

- [ ] **The audit view.** `GET /api/v1/audit` with filters, plus a page showing one
      turn end to end: what the worker said, what each listener heard, what the vote
      decided, what was read back, what was written.
      *Done when:* you can take any work order and show how it was created.
- [ ] **Dialect memory.** `GET /api/v1/aliases?status=pending`, an approve and
      reject endpoint, and a screen showing the candidate alias and which record it
      would point at. Needs handoffs 3 and 6.
      *Done when:* a worker corrects Chaukas, the engineer approves the alias, and
      the next session understands the new phrasing **without a restart.**

**Note on the blueprint.** It describes the approvals agent as a Python ADK agent on
Agent Engine, registered with Gemini Enterprise. Whether hackathon teams can use
Gemini Enterprise is still an open question with the organisers. Plain endpoints are
the fallback and are what this plan builds; the agent is a stretch, not a
dependency.

---

# Deferred: the phone app

Not before 6 Dec. When someone picks it up:

- **PWA from `client/index.html`** is the route: add a manifest and icons, install to
  the home screen. About a day. Test with echo cancellation off.
- **iOS native** needs a Mac with Xcode. A free Apple ID works, but the build expires
  after 7 days, so it would need rebuilding right before demo day.
- **Android** needs someone to own an Android phone.

`docs/PROTOCOL.md` already covers everything an app would need; it is just another
WebSocket client.

---

# The prototype is done when

- [ ] A real Gemini Live session completes a breakdown report end to end:
      read-back, confirmation, work order
- [ ] The latency table for modes A to E exists, with median and 95th percentile
- [ ] Wrong actions per 100 are measured at three noise levels, with each layer
      switched off in turn
- [ ] Cost per verified write comes from measured token counts, not estimates
- [ ] An engineer approves a lockout from their own screen and the worker hears it
- [ ] The service runs on Cloud Run in Mumbai

# Right now

- **A:** the Gemini key into `secrets.env`, then the first real run. Everything else
  on A's 28 Nov list is done and pushed, so this is the only thing left before the
  third voter. Either route works: an AI Studio key, or `USE_VERTEX=true` with a
  Google Cloud project.
- **B:** nothing is blocking you. Run `npm run fake-worker` to see every message
  shape, read `docs/PROTOCOL.md`, then write the script of 100 requests and start
  recording. The recordings need no code, no key, and no decisions from anyone
  else, and everything else is scored against them.
