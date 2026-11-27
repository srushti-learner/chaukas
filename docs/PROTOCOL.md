# The Chaukas contract

Everything a client needs: the worker's app, the engineer's screens, and the eval harness.

**This file is the agreement between the two streams.** Nothing outside `src/` reaches inside it; clients go
through the interfaces below. Changing any of them takes one commit that updates this file and both sides
together, agreed by both people first. See `PLAN.md`.

## See it before you read it

```bash
npm run fake-worker
```

Four complete sessions, no Gemini key and no microphone: an ordinary order, a disagreement between
listeners, an unverified write, and a lockout. It prints every message shape described below, produced by
the real pipeline. Read its output alongside this file.

---

## 1. The gateway WebSocket

`ws://<host>/ws?user=<worker id>`

One socket per worker. Binary frames are audio; text frames are JSON.

### The client sends

| Frame | Meaning |
|-------|---------|
| binary | PCM16, mono, 16 kHz, little-endian. Send as it is captured, roughly 20 ms per frame |
| `{"type":"playback_done"}` | The audio queue drained. **Required.** A confirm is ignored until the read-back has actually finished playing |
| `{"type":"client_latency","ms":812}` | Measured end of speech to first audio back. Optional, feeds `/stats` |

`playback_done` is not optional politeness. Chaukas ignores a "haan" that arrives before the read-back
finished, because a worker cannot have agreed to something they have not heard.

### The server sends

| Frame | Meaning |
|-------|---------|
| binary | PCM16, mono, **24 kHz** audio to play. Note the rate differs from the input |
| `{"type":"ready","model":"..."}` | The Live session is open |
| `{"type":"order","card":{...}\|null}` | The pending order, or `null` when nothing is pending. See below |
| `{"type":"user_text","text":"..."}` | Transcript of the worker, as it arrives |
| `{"type":"assistant_text","text":"..."}` | Transcript of what Chaukas is saying |
| `{"type":"interrupted"}` | The worker spoke over the reply. Stop playback and clear the queue |
| `{"type":"turn_complete"}` | The model turn ended. When the queue drains, send `playback_done` |
| `{"type":"trace",...}` | Per-turn timings and the decision, for debugging |
| `{"type":"latency","name":"...","ms":12.3}` | A single measurement |
| `{"type":"error","message":"..."}` | Something failed. Show it; do not fail silently |

### The order card

Sent on every `order` event. This is the full detail; the audio carries only what is being read back now.
Show it in large type: a worker who misses a word in plant noise can still read it.

```json
{
  "title": "Breakdown report",
  "tier": "write_reversible",
  "step": 0,
  "steps": 1,
  "lines": [
    { "label": "Machine", "value": "Hydraulic Press 14", "step": 0 },
    { "label": "Problem", "value": "hydraulic leak",     "step": 0 },
    { "label": "Part",    "value": "Bearing 6205 × 2",   "step": 0 }
  ],
  "confirm": "Say \"haan\" to confirm",
  "check": "agree"
}
```

| Field | Meaning |
|-------|---------|
| `tier` | `read`, `write_reversible` or `safety_critical`. Safety-critical goes to an engineer after the worker confirms |
| `step` / `steps` | Which order line is being read back now, of how many. Bold that line, fade the rest |
| `lines[].step` | Which step each line belongs to |
| `confirm` | What the worker must say. Either the confirm word or an active challenge ("Say the machine number to confirm") |
| `check` | `agree` if a second opinion confirmed the hearing, `unverified` if none did. Worth showing: it is why the challenge is stricter |

---

## 2. What Chaukas returns to Gemini Live

Every tool call is answered with `{status, say, instruction?}`. **Only these three keys cross that wire.**
Live says `say` word for word and follows `instruction` when present. Everything else the pipeline returns
stays in the gateway and reaches the browser as events.

After a proposal:

| `status` | Meaning |
|----------|---------|
| `readback` | The order was understood. The read-back is in `say`; a confirm follows |
| `answer` | A read-only question, answered directly. Nothing is pending |
| `clarify` | Chaukas is not sure. `say` asks the question, naming both options when there are two |
| `unknown` | A name did not match any record. Twice in a row goes to an engineer |
| `duplicate` | That part is already on an open request |
| `pending_review` | Handed to an engineer; nothing was written |
| `blocked` | Not something Chaukas will do |
| `error` | Something failed |

After the worker replies:

| `status` | Meaning |
|----------|---------|
| `executed` | Written. `say` names the record |
| `approval_requested` | Safety-critical: an approval row now waits for an engineer |
| `readback` | A further order line needs its own read-back and confirm |
| `readback_again` | The underlying data changed, so the order is read back again |
| `correction` | The worker corrected the details; Live is told to call the tool again |
| `cancelled` | The worker rejected it, or too many unclear replies |
| `unclear` | Not a yes, a no, or a correction. `say` asks again |
| `ignored_early` | A confirm arrived before the read-back finished playing. Nothing happens |
| `nothing_pending` | A reply with no pending order |

---

## 3. The Admin API

Everything under `/api/v1`, served by `src/admin/routes.ts`. That file and everything else under
`src/admin/` belongs to stream B; `src/server.ts` mounts it once and is not edited again.

It owns its own HTTP methods, so POST works there even though the rest of the server is GET-only.

Already there:

```
GET /api/v1/health   ->  { ok: true, pending_approvals: 0, pending_aliases: 0 }
```

Planned, in `PLAN.md` order:

```
GET  /api/v1/approvals?status=pending    what is waiting for an engineer
POST /api/v1/approvals/:id               { decision: "approved" | "rejected", reason, by }
GET  /api/v1/audit?turn=<id>             one turn, end to end
GET  /api/v1/aliases?status=pending      candidate aliases learned from corrections
POST /api/v1/aliases/:id                 { decision }
```

`routes.ts` exports `json(res, body, status)` and `await readJson(req)` so neither of those has to be
written again.

---

## 4. The tables a client reads

| Table | Columns that matter | Notes |
|-------|--------------------|-------|
| `approvals` | `id, kind, payload, status, created_at, requested_by` | One row per safety-critical action a worker confirmed. `status` starts `pending`. `payload` is the canonical action as JSON |
| `aliases` | `id, kind, record_id, alias, lang, source, speaker, status` | How people say a name. `status` is `approved` or `pending`; `source` is `seed`, `drafted` or `learned` |
| `audit` | `id, ts, turn_id, kind, payload` | Several rows per turn: `readback`, `reply`, `executed`, `vote_split`, `alias_index_reloaded`. `payload` is JSON |
| `work_orders`, `part_requests` | `id, status, idem_key, created_at, created_by` | What was actually written |

**One rule, and forgetting it is the classic bug:** after changing `machines`, `parts` or `aliases`, call
`bumpDataVersion(conn)`. The resolver holds approved aliases in memory and reloads only when that version
changes. Without the bump the row is correct, the screen reports success, and the running server keeps
ignoring it.

---

## 5. Credentials

Nothing in this document needs a key. The fake worker, the decision-mode harness and every admin route run
without one.

When real Gemini calls are needed, the server takes either an AI Studio key (`GEMINI_API_KEY` in
`secrets.env`) or Vertex AI on Google Cloud (`gcloud auth application-default login`, then `USE_VERTEX=true`
and `GOOGLE_CLOUD_PROJECT`). `GET /stats` reports which route is in use. See `src/genai.ts`.

---

## 6. Driving the pipeline directly (the eval harness)

The harness does not use the WebSocket. It calls the same two functions the gateway calls:

```ts
const conn = connect(":memory:");
seed(conn);
const chaukas = new Chaukas(defaultConfig(), conn, AliasIndex.fromDb(conn), listener);
const session = new Session({ user: "raju" });

session.addUtterance(pcmBuffer);                               // audio mode only
const out = await chaukas.propose(session, "report_breakdown", args);
chaukas.onPlaybackDone(session);                               // the read-back finished
const done = await chaukas.handleReply(session, "haan");
```

`out.trace` carries per-stage timings. `listener` is a `SecondListener`: `MockSecondListener` returns
whatever you tell it to, which is how decision mode simulates a specific mishearing without any API call.

See `scripts/fakeWorker.ts` for a complete working example, and `test/trustLayer.test.ts` for how each
decision is asserted.
