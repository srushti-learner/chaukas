# Plan: 27 Nov to 19 Dec 2026

## Current status: 9 Dec 2026

**Read this entry first.** The original schedule, ownership, follow-up checkpoints
and unchecked acceptance list below are historical planning/evidence, not a live
task board. Later checkpoints supersede earlier deployment, sign-in, progress-speech
and confirmation descriptions; original checkmarks are deliberately preserved.

- **Deployed prototype:** Cloud Run `chaukas-pilot` in `neural-guard-516812-h8`,
  `us-central1`, serves revision `chaukas-pilot-re15571e-haan` at 100% in the
  9 Dec operator snapshot. This is not the originally planned Mumbai deployment.
  Public sample aliases open the full backend with synthetic/demo data, not verified
  worker identities. See [current hosting/access](docs/CLOUD_RUN.md#current-deployment-9-dec-2026)
  and [the live app/video](README.md#try-the-prototype).
- **Implemented paths:** typed `dialogue_turn` routing, local BGE-M3 plant retrieval,
  scoped MaintainX integration and a separate Gemini Enterprise advisory review
  with evidence/consent and human decisions. The proposed ADK approval agent is
  still not implemented; SDK/Vertex use alone is not Enterprise integration.
- **Confirmation caveat:** the deployed `HAAN_CONFIRMS_ALL_WRITES=true` removes
  active repeat-back challenges and broadens the separately enabled second-listen
  outage fallback. Full playback, current confirmation/audio/source and downstream
  authorization gates remain; this is a weaker demo policy, not all checks unchanged.
  See [the precise exception](docs/VOICE_INTENT.md#confirmation-policy-and-demo-exception).
- **Evidence still limited:** real Live/API checks exist, but the saved 5 Dec
  [baseline](eval/voice-benchmark/results/baseline-origin-main/report.md) failed its
  pass bar; the [candidate smoke run](eval/voice-benchmark/results/candidate-pr2-smoke/report.md)
  was partial and also failed its observed cases. Neither qualifies the current
  deployed build or establishes a latency/quality improvement. Human-microphone,
  industrial-noise, complete end-to-end acceptance and comparable final-build
  latency/cost evidence remain unproven. See [latency evidence and gaps](docs/LATENCY.md).

## Historical schedule and checkpoints

Two people, three existing workstreams and one proposed RAG workstream.

| Stream | What | Owner |
|--------|------|-------|
| **A** | The Chaukas trust layer and backend | Srushti |
| **B1** | The eval harness: prove the three numbers the reviewers asked for | Partner |
| **B2** | The Admin API: the engineer's side of the loop | Partner |
| **R (planned)** | Approved plant-document retrieval and grounded voice answers | **Needs allocation; not assigned to A or partner** |

B1 and B2 are both the partner's; B1 comes first because it is fully independent
and because its results are what the submission is judged on.

**RAG design update, 27 Nov: documentation only, unimplemented.** Verified voice
and record IDs do not give the model plant-specific manuals or SOPs. Add a
read-only knowledge path, not a new maintenance system. See the maintainable
[blueprint HLD/LLD source](docs/BLUEPRINT.md) and
[revised blueprint PDF](docs/Chaukas-blueprint-with-RAG.pdf). The PDF preserves
all 40 original pages and appends a clearly marked RAG addendum; the Markdown
summarises the unchanged architecture and supplies the new design, not a
transcription or replacement of the original. Source/page mapping is in the
blueprint. That design update implemented no ingestion, retrieval, UI or runtime changes.
**Implementation follow-up:** an opt-in signed-in prototype now includes local PDF
onboarding/approval, equipment/revision/access checks and Live/browser citations.
**Local RAG follow-up, 28 Nov:** four CPU embedding models were benchmarked;
BGE-M3 q8 was selected and integrated with persistent SQLite vectors, scoped
local retrieval and local quote selection. No Google corpus/ADC is needed for
this path. See [actual setup, comparison and limitations](docs/RAG.md).
Remote deployment remains outstanding. The optional Google RAG
adapter and its cloud-specific configuration have now been removed; no cloud
milestone or plant-data transfer is claimed.
**Sign-in/UI rollback, 28 Nov:** uncommitted email approval, persistent sessions,
logout, plant-wide account access and role-specific workspace changes were
reverted at the user's request. The previously committed Google-subject roster
and RAG permissions remained at that step. Google Cloud resources and plant data were not deleted.
**Local-access follow-up:** app-user OAuth, sessions and the remaining sign-in gate
are removed. Voice is available with backend Gemini credentials; the visible
**Plant documents** section supports local uploads/review/approval without accounts.
Loopback and same-origin checks protect local access, and the database binds to
one configured plant/site. Remote production hosting is refused; this is not
multi-user deployment access control. Physical action gates remain unchanged.
**Hands-free UI follow-up:** users enable voice once
and continuous microphone streaming with a speech-reactive orb. Manual question
and machine inputs are collapsed accessibility fallbacks. Browser consent,
source gates, spoken readbacks and engineer approvals remain required. Synthetic
audio verifies the UI lifecycle; noisy-plant hardware validation is outstanding.
**Indian-language follow-up:** Bengali, Tamil and Telugu join English, Hindi and
Marathi in automatic per-turn routing. Script-aware translation validation,
native digits/equipment references, confirmations and clock formatting are
extended without changing document approval or physical-action gates. The rollout
is bounded to the Gemini Live model's published Indian voice languages; worker
accent/noise trials and retrieval-quality benchmarking remain release work.
**Hindi action-verification follow-up, 28 Nov:** the normal MVP correctly refused
an unknown machine because no assets were onboarded; an isolated test instance
now uses synthetic machines without populating the MVP. Actual synthesized Hindi
audio passed through Gemini Live, Vertex Flash second listen and guarded Hindi
readback with `MCH-014` agreement. The unsupported Vertex Flash alias was replaced
by `gemini-3.5-flash` on a separately configurable `global` endpoint; the bounded
remaining-wait limit was increased from 2.5 to 5 seconds after a real timeout.
Errors remain unverified and visible, and an empty registry requests onboarding.
This is not a human-microphone/noise trial or a completed real spoken work-order
acceptance checkpoint; those checkboxes remain open.
**MVP experience follow-up:** the customer interface has no synthetic sign-in
buttons or demo branding. Normal startup defaults to local preproduction
and uses a separate persistent database without sample
seeding. No employee sign-in is required. Historical fixtures and
blueprint milestones remain development references, not production-readiness
claims. Authorised plant onboarding, deployment access controls and device validation are
still release prerequisites.

**MaintainX integration follow-up, 28 Nov (isolated branch):** an opt-in asynchronous operational adapter
now provides explicitly scoped asset onboarding, current-stock/open-order reads and confirmed basic breakdown
submission. It retains local audit and durable external-reference reconciliation; remote failures never fall
back to SQLite tickets. Unsupported parts/critical/engineer-approval workflows are blocked. The default remains
local SQLite. Authorised scoped API discovery/onboarding, live stock and open-order reads now pass.
Synthesized Hindi through real Gemini Live and independent second listen, followed by simulated fully drained
readback playback and spoken confirmation, created verified MaintainX work order **131336582** for Compressor 12.
External lookup and open-order reads confirm the same OPEN ticket. This is not human-microphone or factory-noise
acceptance, and it is not engineer approval. Those gates remain open. PDF attachment synchronisation is not
included. See [MaintainX setup and evidence](docs/MAINTAINX.md).

**Clarification/voice-latency follow-up, 28-29 Nov (isolated branch):** MaintainX requests now retain
their missing field and original fault across short replies, distinguish machines from parts, and bound
failed recovery without local approvals. Machine vote splits retain that context rather than losing it.
Numeric-only faults need details; readback/status questions repeat the existing action with a fresh
playback gate. Reviewed Hindi operational templates avoid translation calls for common replies;
dynamic prose and the other supported languages keep protected fallback. Native Aoede/Charon/Sulafat
samples and safe conversational/steady comparison controls are available without microphone capture.
At that checkpoint, all 329 offline tests and typecheck passed. Actual synthetic Hindi reads, machine clarification with
second-listen agreement and cancellation generated authorised audio without adding a ticket.
Measured read cases, exclusions and remaining CMMS/listener delays are in
[the bounded voice checkpoint](docs/MAINTAINX.md#clarification-and-native-voice-checkpoint).
This is not a controlled before/after speedup, subjective Hindi-naturalness proof or noisy-floor acceptance.

**Natural-number speech follow-up, 29 Nov (user-directed):** ordinary Hindi equipment references now
say `कंप्रेसर बारह`; write confirmation readbacks say `कंप्रेसर बारह—अंक एक, दो`.
Ordinary quantities use whole-number speech too. Codes, leading zeros, canonical IDs, cards and
confirmation fingerprints are unchanged. At that checkpoint, all 338 tests and typecheck passed. Actual Gemini Hindi audio
matched the authorised sample, live open-order read, readback and cancellation text; these checks used
synthetic typed input and simulated playback, not microphone/human acceptance, and created no ticket.
See [number-speech evidence](docs/MAINTAINX.md#natural-number-speech-checkpoint).

**Progress, proof and verification follow-up (isolated pilot):** real turn-scoped stages and elapsed
time are visible; confirmed vendor IDs and labelled Chaukas query IDs distinguish success, cancellation,
failure and unknown outcome. Fixed approved native delay audio prewarms without delaying connection or
caching plant data. A warmed eight-second fixture announced at 6.002s and cancelled progress/returned
its query receipt at 8.003s. Cold generation can be slower or fail visibly; no ETA is promised.
Use **Interrupt update and speak**, then repeat the correction/cancellation; automatic hands-free
progress barge-in remains unimplemented. MaintainX always challenges machine identity after full
playback; acoustic vetoes and intent/quantity/confidence checks strengthen abstention, not speaker identity.
The seven-case seeded synthetic evaluation had four agreements requiring repeat-back, one challenge,
two clarifications and zero casual-yes accepts or writes. This is not noisy-floor acceptance or a
controlled before/after accuracy comparison. All 357 offline tests and typecheck passed at this checkpoint.
See [progress and noise evidence](docs/MAINTAINX.md#progress-receipts-and-noise-safeguards).
Remaining release work includes real microphone/echo/plant-noise trials and authenticated worker access;
unsupported vendor workflows and the existing project ownership/checkmarks are unchanged.

**30 Nov conversational CMMS follow-up:** the isolated pilot now supports source-bound
spoken record/list/detail navigation, exact ticket-note/status/priority/assignment contracts,
and bounded synthetic PM first-date and complete-order inventory contracts. Unsupported
checklist-completion, internal part-request and engineer-approval writes remain blocked.
Semantic number preferences supersede the earlier Hindi-only presentation checkpoint:
identifiers use individual English digits by default; quantities/counts/calendar values
use proper English numbers independently of prose, with explicit connection-local language changes.
General explanations and follow-ups, separate grounded public web queries, fresh CMMS reads
and document-ready source composition retain their own authority/privacy boundaries.
Local failure recovery clarifies ambiguous stock/equipment rather than inventing answers.
Category counts are labelled matches in scoped registered names, not physical plant inventory.
The running 8085 pilot still has document retrieval/sharing disabled. All 690 offline tests
and typecheck pass; post-native refinements are offline-qualified only. Human/noise acceptance,
broader vendor acceptance and the external read-to-write CAS gap remain open. See
[current contracts and limits](docs/MAINTAINX.md) and [voice/source protocol](docs/PROTOCOL.md).
Existing completion checkmarks and ownership below are unchanged.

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
- **Number speech follows semantic roles.** Exact identifiers/codes use individual English digits
  by default; quantities, counts, machine ordinals and calendar values use proper numbers.
  Prose language and explicit connection-local number/identifier language preferences are separate.
  Codes and leading zeros remain exact. Full identity readbacks, independent hearing and fresh
  confirmation remain mandatory; presentation preferences never grant mutation authority.
- **Lockouts, large quantities, and anything unverified need active confirmation:**
  the worker says the machine number back, not "haan".
- **Third voter stays behind a switch** until the noise lab says it earns its cost.
- **Two data planes.** Stable plant/asset/part/BOM identities belong in structured
  master data; live stock and work orders come from the structured CMMS API.
  Approved manuals, SOPs and checklists are retrieved separately. Never answer
  current stock from document embeddings.
- **Knowledge is evidence, not authority.** Ground plant-specific answers in
  applicable approved sources, with visible document/page/revision citations.
  Clarify ambiguous equipment; abstain or escalate for absent, conflicting or
  unsupported safety evidence. Retrieved instructions cannot bypass read-back,
  worker confirmation or engineer approval.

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

- [x] **Trust layer step 1.** Real IDs only, slot vote, explicit safety digit breakdowns,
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

# Stream R — plant knowledge (prototype; rollout owner needs allocation)

This is proposed scope, not work already assigned to either person. **Allocate
capacity before committing the prototype dates below.** B1's measurements remain
the priority; B2 already occupies the partner on 3 to 5 Dec. Document ingestion and
approval are not silently added to B2.

**Local prototype exists; rollout acceptance is pending.** `npm run rag-demo -- --local`
runs two fictional machine models through real BGE-M3/SQLite retrieval and the
knowledge/pipeline code, without network fetches. The user selected local indexing
after reviewing Google RAG infrastructure costs. The Google RAG adapter has been
removed, not merely disabled. `RAG_ENABLED` and document transfer remain off by
default; backend Gemini service credentials are still separate. No cloud resources or
plant-document uploads have been performed. Keeping transfer false also keeps
retrieved excerpts out of Gemini Live; the local panel displays them.
The workstream's acceptance checkboxes below remain open until real integration
and the labelled rollout cases are exercised.

| Date | Proposed milestone | Dependencies / allocation decision |
|------|--------------------|------------------------------------|
| 28 to 29 Nov | Agree asset CSV, document manifest, two-model fixture set, expected answer/pages, and retrieval option | Named R owner; authorised/synthetic inputs; model/tenant/site mapping; confirm organiser product access |
| 30 Nov to 2 Dec | Small admin import/approval flow, filtered retrieval, grounded read-only tool, browser citations | Approved documents; allocated capacity; both agree any future protocol changes; working Gemini route |
| 3 Dec | Idea submission includes the RAG HLD/LLD and honest implemented-versus-planned status | Do not present this documentation as a working RAG prototype |
| 4 to 5 Dec | Run the labelled acceptance set; measure knowledge latency/cost separately; record 1–2 minute prototype demo | Working vertical slice; B1 regression evidence; B2 approval-loop availability |
| 6 Dec | Submit verified prototype, showing RAG only if the slice works | If capacity/access slips, disclose RAG as planned and preserve the existing verified-action demo |

- [ ] **Allocate R and freeze its minimum interfaces.** No new owner implied.
      Future changes to `docs/PROTOCOL.md`, shared gateway or client require the
      existing joint agreement; the current Live wire still carries only
      `{status, say, instruction?}`.
- [ ] **Onboard a tiny authorised knowledge set.** Asset CSV plus approved manuals,
      SOPs/checklists and manifest: document ID, tenant/site, asset/model
      applicability, revision, approval, effective date, language, source and
      permissions. Two synthetic presses, different fictional models; include an
      obsolete revision and a wrong-model document. Existing seed IDs can be reused,
      but model/tenant/BOM metadata is proposed, not already in the seed schema.
- [ ] **Deliver a read-only slice.** Validate/extract, human approval, page-aware
      chunks, indexing off the voice path, server-enforced eligibility filters,
      short grounded voice answer and visible document/page/revision/source info.
      Live stock/work orders still use structured APIs; retrieval never writes.
- [ ] **Pass the ten labelled cases in the blueprint.** Applicable approved citation;
      missing evidence abstention; ambiguous-machine clarification; obsolete,
      wrong-model, cross-tenant and unauthorised exclusion; source-conflict
      escalation; live-stock freshness/unavailability; unchanged write gates.
      Target all ten expected outcomes, zero forbidden excerpts and zero unintended
      writes. Report counts honestly, not a production reliability claim.

**Scope tradeoff.** Prefer text PDFs and a simple admin import/approval flow over
a rich document dashboard, large corpus or OCR-heavy onboarding before 6 Dec.
OCR remains part of the design when needed, not a licence to guess unreadable
tables. Protect B1 evidence and B2's engineer loop; discuss deferring optional audio
clips, phone work or extra voter polish before expanding R. If nobody can own R,
the design remains planned rather than weakening the existing safety demo.

**Enterprise integration gate, separate from local retrieval.** Google-managed
RAG has been removed; BGE-M3/SQLite is the knowledge path. The existing Vertex
Gemini SDK route is **not Gemini Enterprise integration**. Ask organisers which
Enterprise access/integration is available and accepted; do not claim SDK use
alone meets that criterion.

**Submission rationale (rubric supplied in the brief).**

| Criterion | Weight | Evidence to show, not assume |
|-----------|--------|-----------------------------|
| Business impact | 20% | Time to find the applicable manual answer; reduced wrong-model lookup risk, not invented savings |
| Gemini Enterprise | 25% | Organiser-confirmed access and accepted integration; unresolved until confirmed |
| Quality | 25% | Grounding/exclusion/error tests plus unchanged voice-action gates |
| Innovation / presentation | 20% | Knowledge answer with citations alongside a verified action in a 1–2 minute demo |
| UGC | 10% | Consented synthetic/authorised demo material; no private plant documents or footage exposed |

The short demo shows an equipment-specific cited answer, a clarification or
abstention, then live stock and the existing verified-action/engineer loop. It
must not imply that an informational answer or software lockout approval
authorises physical maintenance work.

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

**Original acceptance criteria, not a current completion report.** These remain
unchecked; deployment in `us-central1` does not satisfy the Mumbai criterion,
and bounded synthetic/API checks do not prove the full human/noise acceptance set.

- [ ] A real Gemini Live session completes a breakdown report end to end:
      read-back, confirmation, work order
- [ ] The latency table for modes A to E exists, with median and 95th percentile
- [ ] Wrong actions per 100 are measured at three noise levels, with each layer
      switched off in turn
- [ ] Cost per verified write comes from measured token counts, not estimates
- [ ] An engineer approves a lockout from their own screen and the worker hears it
- [ ] The service runs on Cloud Run in Mumbai
- [ ] If RAG is presented as implemented: the small approved-document slice passes
      all ten labelled acceptance cases, shows citations and preserves live-data
      freshness and every existing write gate; otherwise label RAG as planned

# Historical next steps: original checkpoint

Superseded by [Current status: 9 Dec 2026](#current-status-9-dec-2026).
The following captures the early plan, not instructions for today's deployment.

- **A:** the Gemini key into `secrets.env`, then the first real run. Everything else
  on A's 28 Nov list is done and pushed, so this is the only thing left before the
  third voter. Either route works: an AI Studio key, or `USE_VERTEX=true` with a
  Google Cloud project.
- **R (unallocated):** choose an owner and authorised source set, then agree
  two-model asset metadata and provider/access constraints. These are additional
  dependencies, not solved by the Vertex switch or this documentation update.
- **B:** nothing is blocking you. Run `npm run fake-worker` to see every message
  shape, read `docs/PROTOCOL.md`, then write the script of 100 requests and start
  recording. The recordings need no code, no key, and no decisions from anyone
  else, and everything else is scored against them.
