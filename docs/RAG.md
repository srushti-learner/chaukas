# Plant knowledge: implementation and setup

**Implemented, opt-in, with real CPU local embeddings and a persistent SQLite
vector index.** Four local models were measured on synthetic Hindi/English/
Romanised-Hindi retrieval examples; BGE-M3 q8 is the selected default.
The Google/cloud RAG adapter has been removed. Real Vertex Gemini Live tool calls,
grounded transcripts and generated PCM audio have been verified with the synthetic
Press 4 and Press 14 references. A user also confirmed a basic microphone question
and spoken reply in the normal browser. Noisy-plant
microphone performance remain unverified. Only selected synthetic excerpts were shared for this check;
no real plant documents or full PDFs were transferred or deployment resources provisioned.
Normal startup defaults to the account-free local MVP with `RAG_ENABLED=true`
and a separate persistent `chaukas-mvp.db` without sample seeding.
`RAG_ENABLED=false` is available only for explicit development mode. Local RAG
does not require a Google Cloud corpus, ADC or Google embedding API.

## Plant document onboarding

Run `npm start` and open **http://localhost:8080/?console** for actual local ingestion
(the role-switching sample workspace simulates its API). Select **Upload documents**
in the header or use the visible **Plant documents** section below voice.
Set `PLANT_TENANT` and `PLANT_SITE` for the authorised plant
before first startup; their values are displayed in that section.
The [synthetic dataset guide](../demo-data/plant-knowledge/README.md) provides
fixture PDFs and manifests for isolated developer validation, not plant onboarding.
The trusted local operator can upload and index documents. There are no
employee accounts or separate role workspaces in this local MVP.
The [richer training dataset](../demo-data/plant-knowledge-rich/README.md) adds
original fictional motor/pump profiles, air-demand context and historical energy
observations, informed by general DOE concepts without copying its publications.

The developer-only `rag-browser-demo` command uses a disposable in-memory database,
real BGE-M3 indexing, a synthetic plant context and blocked outbound fetches.
It does not load private environment files or change normal plant storage.
Voice is disabled, uploads disappear when the demo stops, and it must not be
exposed through a tunnel or proxy. Normal `npm start` never imports fixture data.

The ordinary flow is **choose PDF -> Upload -> Index -> Ready for answers**.
Choose the applicable equipment when more than one asset is assigned; a sole
assigned asset can be resolved on the server. No manifest, model entry, manual
checksum, reason or extracted-text acknowledgement is required. Equipment must
already exist with its verified model registration; missing scope produces an
actionable error, never a guessed model or all-equipment assignment.

The server derives title/source from the filename, an exact equipment/audience-bound
document ID, revision, effective timestamp, registered model and authenticated
plant/site/groups. Language is `und` (not inferred). A repeated filename in the
same equipment/audience creates a new revision. Unfinished uploads must be indexed,
retried or revoked before a replacement upload. A currently ready revision stays
available until the replacing index succeeds. Index is the engineer's explicit
publication approval, not a claim that someone read extracted text. Upload alone
never publishes. Failed/partial extraction or embeddings never become ready.
Use **Retry index** after failure; successful partial index handles are retained.
**Details / advanced** retains extracted text, checksum, reindex and revocation.
Revoked/superseded documents cannot be reactivated with Index.

Local PDFs may be up to 10 MB; the cloud browser deliberately limits files to
4 MiB. Both use the same text-only extraction limits of 100 pages and 100
page-aware chunks. Scanned/empty pages, malformed PDFs and unsupported formats
are rejected; there is no OCR. Queries retain the existing small-corpus limit
of 100 authorised chunk IDs.

The local **Advanced folder import** still supports PDF/manifest pairs.
Its **Upload and index** button explicitly approves publication, not access
to arbitrary machines. Folder selection pairs same-directory `NAME.pdf` /
`NAME.manifest.json` files, excludes expired/future revisions and reports invalid
pairs or model mismatches. An optional `assets.csv`
in the synthetic dataset's seven-column, unquoted format can register existing
asset/model mappings after plant-scope checks. For a fresh MVP database, the same
CSV supplies explicit real machine IDs, display names and lines.
Existing machine names/lines are not changed by this
flow. Machine types, parts, stock and specifications are never fabricated; these
require separate authorised plant-data onboarding. Each PDF is sent separately through
the existing local ingestion endpoint. The client checks the uploaded
record's checksum and submits the operator's approval through the existing
decision endpoint, then reports Indexed only when the backend reaches `ready`.
Registration, extraction, approval and embedding run sequentially without manual
checksum/reason prompts. **Advanced document controls** retains individual
legacy manifest/review controls, reindex and revocation. Batch ingestion is not
atomic and does not infer permissions. It is not required for ordinary PDF uploads.

For a fully offline UI preview without cached model weights:
`DEMO_PORT=8082 npm run rag-browser-demo -- --synthetic-index`.
This opt-in uses a **synthetic test-double index, not BGE-M3**, and answers only
synthetic label questions. The two fictional equipment/model registrations are
preloaded; upload a synthetic label-reference PDF for the selected equipment,
click Upload, then Index. Storage is disposable and outbound fetches are blocked.
Open `http://127.0.0.1:8082/?console#knowledge-admin` for this backend-connected
preview, not `/?preview=engineer` (the separate UI-only simulation). For an offline
answer, expand the keyboard alternative, enter `press 4` as Equipment and ask
`Where is the inventory label?` after indexing the matching synthetic PDF.
It cannot be combined with `--live`. Without the flag the demo uses real cached
BGE-M3. Neither mode imports actual plant data.

## Ask Gemini using local plant knowledge

Run `npm start` with Gemini configured and excerpt sharing approved.
Open **Plant documents**, then
use **Upload -> Index** (the folder importer remains advanced). If the references are
already indexed, ask immediately; do not upload the same immutable revisions again.

**Enable voice** requests microphone access and opens the real
Gemini Live connection for continuous spoken questions. Alternatively, expand
**Accessibility: keyboard alternative** and use **Send** to submit a typed
question and optional machine context without requesting microphone access. For plant
questions, Gemini calls
`ask_plant_knowledge`; Chaukas retrieves locally with BGE-M3 and returns a verified
quote/source cue, or the semantic grounded explanation described below. Gemini speaks that result. The panel separately
shows its transcript and the original document/page citation. **Pause voice** closes
the connection and microphone, not the stored document index. Errors are visible;
a failed Gemini connection does not silently fall back to a local answer.

### Automatically routed, separate answer sources

Workers do not choose a workflow. Gemini routes the actual question:

| Request | Source and boundaries |
|---|---|
| Plant-specific facts | `ask_plant_knowledge` retrieves approved local documents and retains citations. Missing evidence abstains; it never invokes general knowledge as a fallback. |
| Stable, benign general knowledge | `ask_general_question` uses Gemini, without document retrieval. Answers adapt to the actual question and requested detail rather than using fixed response templates; the panel identifies general knowledge, not verified plant facts. Explicit follow-ups retain only the previous validated general turn within the active voice channel. |
| Current outdoor temperature | `get_weather` uses live Open-Meteo data. An explicitly requested city uses GeoNames geocoding; otherwise it uses an optional browser-consented fix or asks for city/country. Ambiguous city matches clarify; location is never inferred from the worker's IP or plant identity. |
| Current public information | `answer_with_sources` uses a separate Google Search-grounded backend request. Only supported returned claims, citations and Google Search Suggestions are accepted; private CMMS/document outputs never enter that search request. |
| Mixed questions | The same read-only source tool keeps fresh scoped CMMS records, approved documents, stable explanations and public background separate. Missing/failed plant evidence stays explicit, never filled from the web. |

An otherwise valid general answer that leaves numeric phrases in prose without typed slots gets one
format-only repair. The gateway verifies unchanged classification, words and exact
numeric values before speaking; an invalid or changed repair still fails explicitly.
The plant-identity guard distinguishes typed identifiers from quantities and indefinite
articles, so a conceptual definition such as "बेयरिंग एक पुर्जा है" is not mistaken
for a claim about a numbered plant asset. Actual registered-name checks still apply.

Stock, work orders and physical actions continue through their existing
structured tools, readbacks and engineer approvals. General/current questions
supersede a pending action rather than confirming it. Late or cancelled
provider results cannot answer a replacement request. Local checks reject
known plant identities, time-sensitive claims and unsafe content from the
general path, alongside Gemini's structured classification. These checks are
conservative, not a complete semantic or safety proof; general factual accuracy
is not independently verified.

Recorded weekly energy/running-hour questions remain document questions, even
after a live-weather turn. If Live bypasses the required tool entirely, the
gateway suppresses its unverified voice reply and retries tool routing once.
If that fails, it reports a source error rather than presenting unverified audio
as document evidence or general knowledge. This does not relax action confirmations.

`GENERAL_ANSWER_MODEL=gemini-3.5-flash` uses the configured Google account and
the same text endpoint as reply translation (`REPLY_TRANSLATION_LOCATION`).
It adds a billed text call, generates directly in the worker's inferred
language, and does not translate that answer a second time. It sends only
the general question and optional previous validated general turn, not the plant corpus. A provider timeout, capacity error
or malformed response produces an explicit error, never a success-shaped fallback.

The weather path sends only the supplied city query or consented, rounded
coordinates to fixed HTTPS Open-Meteo endpoints, not the full question or plant documents. Weather is
**modeled current outdoor temperature**, not an indoor plant measurement or
sensor reading. The panel shows the provider, location, Celsius value and
UTC data time. Data older than 45 minutes or more than five minutes in the
future is rejected. Each request has a ten-second timeout; redirects are rejected.
Forecasts, daily maximum/minimum, humidity and wind are not supplied by this
weather adapter and are never inferred from its current-temperature value.
Other public questions require the separate grounded-web path, not model memory.

Current weekday/date/time uses `get_current_datetime` and the server clock,
formatted directly in English, Hindi, Marathi, Bengali, Tamil or Telugu. The browser automatically
supplies its configured timezone on connection; the server validates it using
Intl. Legacy clients without it use explicitly labelled UTC. This is a timezone
setting, not inferred physical location, and needs no GPS, web search or text
translation. It does not answer plant schedules, holidays or equipment-log dates.

Broad internet search is not connected. Stable general knowledge and logical
reasoning use Gemini, not a claimed web search. A future public-search route must
provide source links and keep private plant questions, document excerpts and
action authority out of search requests. Closed Live sessions stop stale client
audio; a new typed question reconnects, or the worker can press Start for voice.

The public weather endpoint is for this non-commercial local prototype.
Commercial deployment must review the provider's terms and appropriate service
plan. Attribution: [Open-Meteo](https://open-meteo.com/) weather models and
[GeoNames](https://www.geonames.org/) geocoding. No API key or new embedding model
is needed for this prototype.

### Automatic browser location for weather

With voice enabled, ask "What is the temperature here?" Location is
requested automatically for supported weather questions without an explicit city;
the same pending question resumes after the fix arrives. Allow the browser's
native permission if prompted; Chaukas cannot bypass it. There is no extra
location setup button. No location is requested on page load, microphone start,
plant/general questions or unsupported weather requests. The device may use GPS, Wi-Fi or network
positioning; Chaukas does not claim that a laptop has GPS hardware.

This obtains one fix, not a tracking subscription. Coordinates are rounded to
three decimal places (approximately 100-metre latitude precision) before
leaving the browser and validated again on the backend. They live only in
page/connection memory, expire after five minutes, and clear on Stop, reload,
disconnect or local-context refresh. **Stop sharing location** clears the fix and
cancels pending acquisition and in-flight coordinate-based weather lookup/translation,
and disables automatic acquisition until the page is reloaded. Denial also
prevents repeated automatic permission attempts on that page. Data already
sent to a provider cannot be withdrawn.

A city explicitly requested in the question takes precedence. Fresh fixes are
reused; an expired fix is reacquired only when weather needs it. Without consent,
after acquisition fails or after revocation, the assistant asks for a city
instead of guessing. Acquisition waits at most twenty seconds, with a fifteen-second
device-fix timeout. A new question, disconnect or local-context refresh cancels the
pending request; late callbacks and mismatched response IDs cannot restore it.
Denied permissions, unavailable positioning, timeouts, stale fixes and estimates
worse than 10 km are reported explicitly. Try a normal browser using HTTPS or
localhost if an embedded preview cannot provide location.

Only the weather API receives the rounded coordinates. Gemini receives the
weather result labelled "browser-shared location", not GPS coordinates. Fixes
are not written to the plant database, documents or traces, used for plant/site
authorisation, or supplied to general answers. This does not add reverse
geocoding, address identification, maps, indoor positioning or location tracking.

### English documents, multilingual Indian-language conversations

There is no language dropdown. Speak or type in English, Hindi, Marathi, Bengali,
Tamil or Telugu:
Gemini infers the language of each worker turn and the reply follows it within
the same session. Switching languages does not reconnect or discard a pending
confirmation. Short ambiguous replies such as "okay" retain the previous
language; English is the initial default before a language is established.
An explicit spoken language preference is also supported. The offline demo
does not offer translated voice replies.

The Live tool's `reply_language` metadata is inferred from the actual worker
turn, not from English document text. `en`, `hi`, `mr`, `bn`, `ta` and `te` select the reply
language; `und` preserves the previous one. Detection is probabilistic and can
misidentify short or mixed-language speech. The display reports the detected
reply language, not an accuracy guarantee. Greetings and capabilities use a
canned, non-action `converse` response; it cannot provide plant facts or
acknowledge an action awaiting confirmation.

The question is retrieved locally with the same multilingual BGE-M3 index; no
translated PDF copies or new embedding model are required. Semantic single-document
turns retain the actual original worker question and bypass the optional legacy
question-translation/verification chain. Normal evidence thresholds remain unchanged;
weak cross-language matches may abstain rather than forcing an answer.

With approved document transfer and an existing text client, semantic voice turns
compose a concise native-language answer from up to three approved excerpts using the
configured general-answer model. One call has a ten-second deadline and one attempt;
no extra intent classifier or answer-translation call is added. Every claim cites
supplied evidence; numeric values are checked against the exact cited quotes.
Source access is rechecked before transfer, after composition, and before any fallback.
Conflict, insufficient evidence and requests for physical instructions abstain.
Generation failure is announced before exact cited excerpts and reported as partial;
revocation, changed scope and interruption never permit stale-excerpt fallback.
Original quotes and document/page citations remain in the panel. Legacy/no-composer
paths still speak the original excerpt. Disabled sharing never invokes the composer.
This generated explanation is advisory: structural citations/numeric checks do not
independently verify semantic entailment or translation. Real-model multilingual,
microphone and latency qualification of this new path remains outstanding.

#### Optional question-only retrieval assistance

`RAG_QUERY_ASSISTANCE=google` explicitly enables a **default-off** fallback for
native-script Hindi, Marathi, Bengali, Tamil and Telugu questions against English
reference documents. `off` retains the existing local/offline retrieval behavior,
with no new model requests or result metadata. This is separate from
`RAG_TRANSFER_APPROVED`: enabling assistance permits question transfer, **not**
document/excerpt transfer or voice sharing. Offline demos reject this option.
In practice, Hindi voice questions about English manuals (for example
"Compressor 2 का डेली मेंटेनेंस क्या है?") often return no evidence with `off`;
enable `google` where that question transfer is approved.

The original question first runs through the unchanged local BGE-M3 retrieval.
Only an empty evidence set with applicable approved English sources can invoke
assistance. PDFs uploaded from the page carry no declared language; Chaukas tags
clearly English extracted text as English (`en`) at upload, so earlier uploads need a re-upload to qualify.
Local excerpts are embedded with their section heading and the resolved machine name is dropped from
search wording; near-tied sentences of one passage are returned together instead of as a source conflict.
Native matches, ambiguous machines, safety/access refusals and index
failures do not trigger it. Known concurrent approved revisions decline assistance
without transfers (`source_conflict`) and retain escalation; newly detected
concurrent revisions also fence further assistance. Existing source-conflict and
abstention gates still apply after retrieval. English questions remain on the native path.
Recognised negation, conditional/comparative wording, or uncertain meaning
declines assistance; rephrase or ask the document owner rather than dropping a
qualification. Recognition is conservative and incomplete, not a language parser.

The existing Google text route (`REPLY_TRANSLATION_MODEL` and
`REPLY_TRANSLATION_LOCATION`) receives only the bounded question, with recognised
numeric values, units and identifier tokens masked as exact-count placeholders.
It receives no separate machine argument, identity, registry, PDF, excerpt,
citations, past turns or retrieved text. A second question-only request compares
the original and proposed English wording. Both use the same configured model:
**this is probabilistic screening, not an equivalence or independence guarantee**.
Unrecognised terminology and subtle meaning changes can still escape it.

Strict output/placeholder guards reject fabricated, dropped or reordered protected
values, including recognised signs, decimals and units. Safe grammatical
reordering of multiple values can therefore also be refused conservatively.
Only accepted search wording can rerun local retrieval against the same freshly
checked scope, still at **0.59** and with existing conflict/abstention rules.
The original question remains the selection/safety question. Machine resolution,
model/source eligibility, authorization, exact quote/citation checks and
quote-only answers do not derive authority from generated wording.
Caller authorization and applicable source eligibility are rechecked before
each remote transfer, before assisted local retrieval and before output.

There are at most two generation requests (512 + 128 maximum output tokens),
with SDK HTTP retries disabled (`attempts: 1`), automatic continuation/function
calling disabled, one candidate, no application retries and the same overall
15-second Knowledge deadline/cancellation. Missing/non-STOP finish reasons,
continuation tokens and non-text outputs are rejected, never automatically resumed.
Client cancellation does not guarantee cancellation of provider-side work or
applicable billing; these controls are not a hard dollar cap. Google usage is separately
labelled `rag_query_translation` / `rag_query_verification`. Provider failures,
invalid outputs and timeouts are sanitized structured errors, not a successful
answer or silent fallback. No query cache or raw-question/model-output logging is
added. The authenticated response/client panel exposes additive `retrieval`
metadata: native/assisted mode, original question, accepted search wording when
used, and an explicit not-used/failure reason. This metadata never supplies
factual evidence.
Non-success Live document components retain status and assistance metadata only,
not conflict excerpts or private error diagnostics; voice-sharing approval is unchanged.

With assistance enabled, single-source Live document requests use the actual
worker question rather than Live's proposed English rewrite; the typed UI's
separate machine-context envelope is removed. Mixed-source model-selected
subquestions keep native retrieval but cannot invoke the new remote fallback
(`unverified_question`); ask the document question separately. Original-question
provenance is retained across connection-local source refreshes.

The historical 0.59 calibration did not include Tamil and rejected some correctly
ranked held-out queries. `qualify:model` remains an **unchanged raw-embedding
diagnostic**; assistance neither fixes nor waives that diagnostic's Tamil failure.
The separate `qualify:rag` runner exercises actual `Knowledge.ask` and actual BGE
against independently supplied synthetic cases (see [Cloud Run](CLOUD_RUN.md)).
Offline mock tests establish guards/control flow only. Real-provider, Linux,
held-out qualification is still required; no new six-language accuracy or
plant-domain answerability claim follows from mocks or translation alone.

### Existing voice reply translation

`REPLY_TRANSLATION_MODEL=gemini-3.5-flash` and
`REPLY_TRANSLATION_LOCATION=global` configure the text call. The global Vertex
text route was verified on the configured project; the Live voice route stays
in `us-central1`. This is an additional billed translation call for non-English
dynamic operational, weather and canned replies; general answers are generated directly
in the requested language. Extra translation latency is reported as
`reply_translation`, with a 30-second
request timeout. It is not Gemini Enterprise integration or Google-managed RAG.
When excerpt sharing is disabled, a local-language sharing-limit template is
spoken, never the private excerpt. PDFs and embeddings still stay local.

Malformed translations, changed protected values, newly introduced recognised
number words and unsupported safety content produce an explicit error rather
than an English success fallback. Failed readbacks are invalidated; cancelled
or superseded translations cannot authorize a replacement action. An action
already committed is not rolled back by a later reply-translation failure:
inspect the panel's actual operation result before retrying.

Native equipment terms, Devanagari/Bengali/Tamil/Telugu numerals and common native number and
confirmation words are supported without weakening numeric mismatch thresholds,
readback playback, action fingerprints or engineer approvals. The vocabulary is
not exhaustive. Structural translation checks do not prove semantic accuracy
or distinguish Hindi from Marathi reliably; English `one` and recognised native
one-words are exempt from the introduced-number word check because they can be
indefinite articles. Safety
keyword screening is conservative, not a complete multilingual safety model.
Real Hindi and Marathi typed questions retrieved the correct English energy
dossier's page 5, produced localized Gemini Live transcripts and generated
non-silent PCM audio while preserving the source values and citations.
Automatic English -> Hindi -> Marathi -> English switching was also verified
in one continuous Live session, including greetings and document questions.
This does not validate physical Hindi/Marathi microphone comprehension,
pronunciation or noisy-plant performance; those still need worker trials.
Bengali, Tamil and Telugu are enabled across tool routing, script-aware reply
validation, native identifier/number normalization, confirmation/cancellation,
clock formatting and the browser language label. These are the additional Indian
languages on the configured Gemini Live model's [published voice support list](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/configure-language-voice#languages-supported).
Actual typed Bengali -> Tamil -> Telugu -> English switching was verified in one
Gemini Live session. All three plant questions retrieved the synthetic English
reference's page 2 through English search wording, produced native-script
transcripts and generated non-silent PCM, with original citations retained.
The corresponding direct native-language BGE-M3 queries abstained on insufficient
matches, so this check does not establish native-only cross-language retrieval
quality or physical microphone/audible playback quality. No permanent plant data
was changed.
Gujarati, Kannada, Malayalam and Punjabi are not advertised as enabled voice
languages here. Noisy-device trials and language-specific retrieval-quality
benchmarks remain outstanding; multilingual encoder support alone is not a
quality guarantee.
RAG never supplies authority to perform physical work.

If the embedded Copilot browser preview shows a transcript but you cannot hear
the reply, open the running localhost address in your normal browser and select
**Enable voice** or the accessibility keyboard alternative. The preview can receive non-silent PCM
and run Web Audio without audible speaker output; normal-browser playback resolved
this in the local trial. An advancing audio queue alone does not prove a worker
heard the read-back.

The launcher reads `secrets.env`, then `.env`, and requires explicit
`RAG_TRANSFER_APPROVED=true` plus a configured Gemini route. For Vertex, use
`USE_VERTEX=true`, `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION=us-central1`
with usable Application Default Credentials. The actual Live service must be
accessible to that account/project; configuration alone does not prove access.
Gemini questions, selected excerpts and enabled microphone audio leave the
backend, and Gemini usage is billed to the configured account/project. PDFs,
document embeddings and the vector index stay local. No Google-managed RAG is used.

Unlike the offline demo, document bytes, approvals and indexes persist in the
git-ignored **`.cache/rag-live-demo.db`** across restarts. The launcher binds only
to 127.0.0.1 and uses a synthetic plant context. Use only synthetic files and
never expose it through a proxy/tunnel. Normal `npm start` uses the separately
bound real plant database and never imports this fixture database.

There are no account sessions or login gates. Use **Enable voice** once to
activate the microphone; restarting or reloading does not capture audio automatically.
Backend Gemini credentials are still needed for voice. Document uploads remain
available when Gemini is unconfigured. Nonlocal/cross-origin requests are rejected.

## What runs where

- `src/knowledge.ts`: document/model metadata, local PDF extraction, approval
  lifecycle, page-aware chunks, eligibility and citation validation. Runs in the
  same Node.js backend as Chaukas, not a separate Python service.
- SQLite: immutable document revisions, original PDF bytes, extracted chunks,
  local index handles and approval/error state. This is a **single-process
  prototype**, not a distributed production document store.
- `src/localEmbedding.ts`: pinned, checksummed public ONNX models, running on CPU
  inside the Node process using Transformers.js. Model loading/inference permits
  local files only; it never downloads weights or forwards input text at runtime.
- `src/knowledgeLocal.ts`: sentence/bounded-excerpt embeddings stored as Float32
  vectors in `knowledge_local_vectors`, keyed by immutable chunk and encoder/
  excerpt-format fingerprint. Exact cosine search runs over authorised chunks
  only, followed by local quote selection. No LLM or external database is involved.
- Retrieval/API-only answers are exact relevant excerpts, not generated plant specifications.
  Gemini Live receives only a neutral panel notification when document transfer
  is unapproved; source text/citations remain in the local browser panel.
  With explicit transfer approval, excerpts can be sent for Gemini voice playback
  and the bounded semantic summary described above.
- `src/localPlant.ts`: loopback/Host/Origin checks, persistent single-plant binding
  and a trusted local-operator context. Caller-supplied `?user=` is ignored.
- `client/index.html`: visible document onboarding/review, a text knowledge-query
  panel, and visible citations linked to protected original PDF pages.

Ingestion keeps physical PDF pages and makes bounded overlapping chunks without
crossing pages. The local provider divides each chunk into exact excerpts of at
most 500 characters, embeds them, and retains the original chunk/page provenance.

Before evidence reaches the local selector, the backend verifies its source,
scope and exact text. It rechecks authority again after selection. No empty or
unrecognised provider response becomes an uncited success. Revoked, restricted,
wrong-model, expired and superseded sources cannot answer or open through a
citation link.

## RAG flow, from documents to a Chaukas answer

**Onboarding happens before the technician asks questions:**

1. The local operator registers the real asset ID and model once, then uploads an
   authorised PDF for the selected equipment. The server derives ordinary metadata
   from the authenticated scope, existing registration and filename; advanced
   manifest ingestion remains available for explicit validity/language metadata.
2. Chaukas extracts text locally while preserving physical page numbers, stores
   the original PDF and checksum, and creates page-aware chunks. Scanned/no-text
   pages fail explicitly; this prototype does not perform OCR.
3. The engineer selects **Index**, explicitly authorising publication without
   asserting extracted-text review.
   BGE-M3 converts bounded excerpts into 1024-dimensional vectors on the backend CPU.
   SQLite stores those vectors with excerpt/chunk references and the encoder
   fingerprint. The document becomes `ready` only after indexing succeeds.

**Question-time retrieval reuses that index:**

1. With sharing and Gemini configured, **Ask Gemini** sends a typed question to
   Gemini Live, which calls `ask_plant_knowledge`, just as it does for spoken
   questions. Without sharing, the browser's **Ask** queries Chaukas directly.
2. Chaukas checks the verified worker's plant/equipment permissions and resolves
   the spoken machine to an existing asset ID/model. Ambiguous machines require
   clarification, not a guessed document search.
3. It selects applicable, approved, currently effective document revisions and
   excludes obsolete, revoked, wrong-model, cross-plant and restricted material.
4. The same local BGE-M3 encoder creates a vector for the question. Chaukas runs
   cosine search only over the authorised excerpt vectors, applies the calibrated
   relevance cutoff and checks near-equal alternatives. Semantic summary mode may retain
   up to three distinct above-threshold excerpts for explicit answer/conflict evaluation.
5. The local selector returns a short exact quote with document revision/page
   citations, or abstains/escalates. BGE-M3 is an embedding model, **not a chat
   model**, and does not write answers. The backend formats verified excerpts;
   it does not invent specifications or generate maintenance procedures.
6. The browser displays the knowledge result and protected source link. With
   `RAG_TRANSFER_APPROVED=false`, Gemini Live receives only a panel notification,
   not the source quote. If sharing is explicitly approved, voice can speak that selected
   quote or the bounded grounded summary; neither can authorise work.

For example, "Where is press 4's inventory label?" resolves to `MCH-004`, filters
its approved model-specific reference, retrieves the relevant page-2 excerpt,
and displays that quote plus revision/page citation. A request to issue a part
or perform physical work instead uses Chaukas's existing verified-action flow.
Live stock/work orders are read from the structured CMMS, not document vectors.
Knowledge requests never bypass read-back, confirmation or engineer approval.

There is no Google-managed corpus, remote embedding service, cloud vector
database or cloud fallback in this flow. The browser panel is simply a client
of the local backend; it does not introduce Google RAG API charges. Hosting
compute/storage and the existing Gemini voice calls are separate cost choices.

## Try local retrieval without cloud setup

```bash
npm install
npm run rag-demo
npm run embedding-setup -- bge-m3
npm run rag-demo -- --local
npm test
npm run typecheck
```

`rag-demo` uses an in-memory database, two synthetic presses (fictional models
DEMO-A and DEMO-B), real generated text PDFs and an explicitly simulated local provider.
It calls the real Chaukas proposal path and prints a cited answer, ambiguous
machine clarification, missing-evidence abstention and a blocked safety question.
It does not start a public server, authenticate a real user or make cloud calls.
`--local` replaces the simulated provider with the real BGE-M3 CPU model and SQLite
index, reopens the on-disk database before querying, asserts cited/absent/ambiguous/
safety outcomes, and forbids network fetches during the demo. Its temporary
synthetic database is removed on exit. Setup downloads only public
model files at pinned revisions, with no plant text. Weights stay in git-ignored
`.cache/embeddings`; rerunning the setup reuses checksum-verified files.

## Local model comparison

See [measured results](embedding-benchmark.json). This is a practical four-model
shortlist, **not a ranking of every local model** or a production plant benchmark.
It uses 12 fictional document excerpts, 16 calibration questions and 42 held-out
questions (36 with evidence, six without). All models use CPU/q8, four threads,
512-token maximum, their appropriate pooling/prefix, and three warm-query repeats.
English, Hindi and Romanised Hindi each have 12 held-out positive questions.
The benchmark runs each model in an isolated process with network fetches forbidden.

| Model | Held-out Recall@1 | Query p95 (ms) | Model files (MiB) |
|-------|-------------------|----------------|-------------------|
| Multilingual E5-small | 72.2% | 3.146 | 129.120 |
| Multilingual E5-base | 77.8% | 6.124 | 282.032 |
| Multilingual MiniLM-L12 | 75.0% | 2.422 | 129.120 |
| BGE-M3 | **91.7%** | 18.109 | 559.597 |

**Selected BGE-M3:** highest Recall@1/MRR; warm query latency was still small
on this Apple M5 Pro/24-GiB machine. It uses 1024-dimensional dense vectors;
sparse/multi-vector search and BGE-M3's long-context capability are not used.
Peak benchmark-process RSS was about 2.43 GiB, and cold load about 1.15 seconds.
These are local measurements, not Cloud Run or voice end-to-end latency estimates.

The BGE score threshold (0.59) uses **only the calibration split**. At this score gate alone, it accepted
correct top-ranked evidence on 26/36 held-out positive questions and rejected
all six held-out absent-evidence questions. Raw Recall@1 is not answer accuracy.
Default exact-quote selection also escalates near-equal distinct excerpts (score gap <0.02);
that is conservative ambiguity detection, not semantic proof of contradiction.
Only semantic summary mode retains multiple such excerpts for the composer's conflict
decision; concurrent current document revisions still fail closed in retrieval.
Actual manuals, larger corpora, noise and domain vocabulary require new evaluation.
No embedding score proves that an excerpt answers a question.

To reproduce:

```bash
npm run embedding-setup -- all
npm run embedding-bench
```

The benchmark writes its actual results but does not silently change app defaults.
Models are pinned by repository commit and q8 weight SHA-256; upstream licences
are MIT for E5/BGE-M3 and Apache-2.0 for multilingual MiniLM.

Focused regressions:

```bash
npx vitest run test/knowledge.test.ts test/localPlantServer.test.ts test/liveBridgeFake.test.ts
```

Tests exercise actual PDF extraction and approved-page serving, scoped retrieval,
revision exclusion, source conflicts, injected commands, failures/timeouts,
revocation, account-free HTTP onboarding/local-access boundaries, the Live tool wire, current
stock and existing confirmation/engineer gates. Passing these tests does not
establish real provider access, multilingual retrieval quality or production
security.

## Setup choices, explained

These are separate requirements, not a report that existing Chaukas is broken.
The server reads `secrets.env` and `.env`; it does **not** automatically read a file
named `source.env`. Do not copy or commit tokens or keys.

For local retrieval:

```dotenv
RAG_LOCAL_MODEL=bge-m3
RAG_LOCAL_MODEL_DIR=.cache/embeddings
CHAUKAS_ENV=preproduction
CHAUKAS_DB=chaukas-mvp.db
RAG_ENABLED=true
RAG_TRANSFER_APPROVED=false
PLANT_TENANT=local-plant
PLANT_SITE=local-site
```

Run `npm run embedding-setup -- bge-m3` once, then restart. No employee OAuth client,
roster, login cookie or account setup is required. `RAG_TRANSFER_APPROVED` may stay
false: local approval/indexing and text answers work without it. Existing Gemini
service credentials are separate; only voice/general model answers need them.

`RAG_LOCAL_MODEL` also accepts `e5-small`, `e5-base` and `multilingual-minilm`,
using each model's calibration threshold. Changing model or index
format makes old handles fail with `index_mismatch`, never silent re-embedding or
cloud fallback. An engineer must review the original checksum and explicitly
choose **Re-index reviewed revision** (`decision: "reindex"`). This rebuilds the
index without inventing a new manual revision, temporarily excludes the document,
and restores ready state only on success. Revoked/rejected/superseded documents
cannot be reactivated through re-indexing.

| Setting | Why it is required |
|---------|--------------------|
| `RAG_LOCAL_MODEL` | Local encoder, `bge-m3` by default. Document and question vectors must use the same model. |
| `RAG_LOCAL_MODEL_DIR` | Directory containing pinned, verified public model files; runtime never downloads missing files. |
| `RAG_TIMEOUT_MS` | Indexing and embedding time limit in milliseconds (default `15000`; queries get twice this). Raise it only for laptop runs against remote Cloud SQL. |
| `RAG_TRANSFER_APPROVED` | Permission to forward selected source excerpts for Gemini voice and bounded semantic composition. Keep false until approved. Local embedding/search/selection still work. Existing voice audio/questions still go to Gemini; this is not an offline voice assistant. |
| `PLANT_TENANT`, `PLANT_SITE` | Local plant namespace matching document manifests/assets CSV. The database is permanently bound on first startup; use a separate database for another plant. Existing foreign metadata fails startup. |
| `HOST` | Loopback only: `127.0.0.1`, `localhost` or `::1`. Remote hosting is refused. |
| `RAG_ENABLED` | Enables local document upload/retrieval; required in normal MVP startup. |

`RAG_PROVIDER`, `RAG_PROJECT`, `RAG_LOCATION`, `RAG_CORPUS_ID` and
`RAG_EMBEDDING_MODEL` are no longer needed. Enabling RAG with the obsolete
`RAG_PROVIDER=google` setting fails explicitly; remove that setting rather than
silently assuming cloud data was migrated. Existing `USE_VERTEX`/ADC settings,
if used, belong to the Gemini voice/second-listen route, not retrieval.

The account-free application trusts the operator of this computer, not remote
users. Requests require a loopback peer and Host; cross-site reads and mismatched
Origin headers are denied. HTTP mutations require the exact localhost-page
Origin. Browser WebSockets must match it; local Node WebSocket clients may omit
Origin. No forwarded-IP headers grant access. Do not expose the server through
a tunnel or reverse proxy. `CHAUKAS_ENV=production` is refused in this local mode.
The distinct [restricted Cloud Run pilot](CLOUD_RUN.md) has signed IAP, shared
role revocation, PostgreSQL and private object storage; its onboarding/writes
remain disabled. Local access checks are not weakened to support that mode.

Local document permissions use `technicians` and `engineers` groups in one plant.
The operator can manage registered assets and approve/revoke documents. Tenant,
site, group, model, equipment, effective-date and revision filters remain enforced.
Physical-action confirmations and safety-critical approval queues are unchanged;
this local access mode does not establish independently authenticated approvers.

### Hands-free voice interface

Select **Enable voice** once to start microphone setup. Microphone permission is
controlled by the browser; startup and page reload do not automatically capture
audio. The offline fixture server never requests a microphone.

Once enabled, the microphone continuously sends speech **and silence** to
Gemini Live, whose existing automatic activity detection determines turn
boundaries. There is no per-question Send button, machine field or language
selection in the main voice view: name the machine aloud, and ambiguity still
requires spoken clarification. The local energy meter only animates the orb;
it does not determine authorisation or commit a request.

The orb displays listening/hearing/thinking/speaking states, with read-only
captions, source/page citations and prominent action readbacks. Keyboard input
and full transcripts are closed accessibility alternatives; technical tuning is
under **Advanced / Developer tools**. Reduced-motion preferences disable the animations.
Playback completion is still acknowledged only after authorised audio drains.

**Pause voice**, rejected access and hiding the page stop microphone tracks,
cancel pending activation and clear the old audio connection. A late permission
result cannot restart capture. An unexpected Live disconnection retries up to
three times, opening fresh sessions without replaying previous audio or pending
actions; a stable connection resets that budget. Permission denial, missing
devices and exhausted retries remain visible instead of silently substituting
a typed/local reply. Factory-noise and physical-device speech quality remain
unverified; frontend audio-flow checks use synthetic input.

Local retrieval or Vertex SDK use alone is not proof of Gemini Enterprise app
integration or rubric eligibility.

## Onboarding in the browser

Start the backend and open **Plant documents**. Use a separate fixture server for
a synthetic trial, which registers `MCH-004 -> DEMO-A` and `MCH-014 -> DEMO-B`.
Choose a text PDF and supply a manifest such as:

```json
{
  "documentId": "manual-MCH-004",
  "revision": "2",
  "title": "Synthetic press A reference",
  "tenant": "demo-plant",
  "site": "demo-site",
  "assets": ["MCH-004"],
  "model": "DEMO-A",
  "groups": ["technicians"],
  "effectiveAt": 1,
  "language": "en",
  "source": "synthetic-demo"
}
```

Validity dates are epoch milliseconds. `expiresAt` and an explicitly superseded
`revision` via `supersedes` are optional. Review the extracted pages and checksum,
then approve with a reason. Local approval indexes on the backend without transfer
permission.
The document-upload API accepts JSON bodies up to 14 MB for a PDF of at most
10 MB plus Base64 overhead. The ordinary local chooser permits 10 MB; the cloud
chooser permits 4 MiB. Legacy manifest/folder controls retain their 600 KB browser
limit. Text extraction supports up to 100 pages/100 chunks,
but keep the complete prototype corpus small enough for at most 100 authorised
chunk IDs per query.

State: `awaiting_approval -> indexing -> ready`; failure is `failed` with an error,
and rejection/revocation/supersession are excluded states. Original bytes and
revision metadata are immutable. Retry retains successful local index handles. A restart
marks interrupted indexing failed for explicit retry. Replacing a revision
atomically supersedes the prior one only after successful indexing.

## Implemented API and Live contract

All routes require local access as described above. Mutating routes also require
the exact localhost-page Origin. There are no account cookies or login routes.

| Route | Behaviour |
|-------|-----------|
| `GET /config` | Local capabilities and plant context; contains no keys |
| `GET /api/v1/knowledge/context` | Configured local `{tenant,site,groups,assets}` plus engineer-only `assetModels` |
| `POST /api/v1/knowledge/assets` | Operator registers `{asset,model}`; new machines also require `{displayName,line}` |
| `POST /api/v1/knowledge/documents` | `{filename,pdfBase64,asset?}` (or advanced `{manifest,pdfBase64}`); HTTP 201 with immutable record ID/checksum/status, no publication implied |
| `GET /api/v1/knowledge/documents` | Scoped engineer document list with actual status/error |
| `POST /api/v1/knowledge/documents/:id/index` | Explicit engineer publication approval; server resolves stored checksum/reason, waits for indexing, returns actual ready/failed result; failed/interrupted indexing is retryable |
| `GET /api/v1/knowledge/documents/:id` | Operator reviews extracted chunks and state |
| `POST /api/v1/knowledge/documents/:id/decision` | `{checksum,decision,reason}`; approved/rejected/revoked/reindex |
| `POST /api/v1/knowledge/query` | `{machine,query}`; full discriminated knowledge result |
| `GET /api/v1/knowledge/sources/:chunkId` | Eligible authorised citation/excerpt |
| `GET /api/v1/knowledge/pdfs/:chunkId` | Eligible authorised original PDF; no public storage URL |

Live gains `ask_plant_knowledge({machine,query})` only when enabled. The Gemini
wire still carries **only** `{status,say,instruction?}`. The browser receives
`{type:"knowledge", ...KnowledgeResult}` with actual citations. A new knowledge
request invalidates a pending write; it cannot confirm it, mark its read-back
played or execute a CMMS operation. Interrupted/cancelled results stay silent.

## Explicit remaining limitations

- Local search is an exact flat-vector scan, not an ANN service, and is bounded
  by the existing 100-authorised-chunk prototype limit. Sentence splitting is
  simple and not a table-aware or fully multilingual document parser.
- Retrieval thresholds and ambiguity handling are measured on a tiny synthetic
  set, not calibrated to plant risk or general factual answerability.

- Real Google login and Gemini Live audio remain untested. Their gateway handling
  is mock-verified, not claimed as live success. Local embeddings/indexing were
  exercised with actual model weights and network fetches forbidden.
- Retrieval answers are exact short quotes; semantic voice summaries are advisory
  generated explanations, never repair procedures. Conservative checks are not a certified safety
  classifier. No physical work is authorised by a knowledge answer.
- OCR, complex/table-aware semantic chunking, production malware scanning,
  production retention/deletion and a rich admin dashboard are not implemented.
  Scanned/no-text pages fail with `ocr_required`; nothing is guessed.
- Overlapping current revisions fail closed; broader semantic conflicts depend
  on the selector and require testing. No numeric relevance threshold is guessed
  from provider scores with unknown metric semantics.
- Sessions and email bindings persist in local SQLite and expire within an hour.
  Local SQLite/index recovery assumes one backend process and persistent disk.
  A user-management dashboard, production identity/session infrastructure, comprehensive CMMS tenant isolation,
  quotas/rate limits and distributed approval jobs remain future work.
- The existing CMMS is still synthetic. The prototype does not make the existing
  action database a production multi-tenant plant system.

## Hosting is a separate choice

The default backend runs on the machine executing `npm start`; repository preparation
does not deploy it. The restricted pilot targets Cloud Run in `us-central1`, but
local embeddings do not require that deployment. An on-premises server or a
single VM with a persistent disk can run the same Node/ONNX/SQLite code.

If hosted on Google Cloud, embedding inference is still local to that backend,
but the original documents/index are **on Google infrastructure** and compute/
storage can consume credit. This is not equivalent to keeping data on-premises.
Cloud Run's ephemeral disk and multiple instances cannot safely host this
SQLite local mode. The [Cloud Run pilot](CLOUD_RUN.md) uses managed PostgreSQL
and private objects instead, with no existing-data migration. Production,
Linux inference and concurrent-cloud capacity qualification remain separate gates.

Model reference: [BGE-M3](https://huggingface.co/BAAI/bge-m3).
