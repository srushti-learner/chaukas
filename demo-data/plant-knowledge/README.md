# Synthetic Chaukas plant knowledge

All identities, models and document facts here are fictional. These are reference-location examples, not real maintenance manuals, equipment specifications or instructions for physical work.

For more substantive equipment descriptions, fictional energy records and general
engineering concepts, use the separate [richer training dataset](../plant-knowledge-rich/README.md).
It adds new document IDs for these same assets without replacing the examples here.

## Try the dataset locally

From the Chaukas worktree root:

```bash
npm run rag-data-demo
```

This uses the PDFs in this folder, real local BGE-M3 embeddings and an isolated in-memory database. It requires the previously downloaded BGE-M3 model files, but no sign-in, microphone or cloud access. It does not load documents into your running application or change its database.

| File stem | Purpose |
|---|---|
| `press-4-demo-a-r2` | Current Press 4 / MCH-004 / DEMO-A reference: blue folder, green binder |
| `press-14-demo-b-r2` | Current Press 14 / MCH-014 / DEMO-B reference: orange folder, purple binder |
| `press-4-demo-a-r1-obsolete` | Expired Press 4 revision with an old grey-folder answer; must not be cited |
| `press-4-wrong-model` | Intentionally incorrect asset/model metadata; upload must be rejected |

Each stem has a PDF, a readable `.txt` source and a `.manifest.json` file in the current ingestion format. Every blank-line-separated text paragraph becomes one PDF page. To regenerate these synthetic PDFs after editing their sources:

```bash
npm run rag-data-build
```

`assets.csv` describes the two fictional asset/model registrations. The browser folder-upload flow can register these existing IDs and models; it does not import live CMMS stock or create new machines. `dataset.json` contains the file catalogue and sample questions with expected answers, citations and abstention outcomes.

## Offline browser upload demo

To test browser uploads and indexing **now**, without Google sign-in:

```bash
npm run rag-browser-demo
```

Open **http://127.0.0.1:8081** (use this exact address) and use the visible **Plant documents** section. Choose this entire `plant-knowledge` folder and click **Upload and index**. This action is the local operator's approval to publish the valid documents. Registration from assets.csv, PDF/manifest pairing, extraction, checksum verification, approval and BGE-M3 indexing happen in the background. Wait for the two current references to show **Indexed**, then ask about `press 4` or `press 14`.

The obsolete revision is excluded, the intentional wrong-model fixture is flagged, and README/text/catalogue files are ignored. **Import details** contains the technical mapping/file information. A batch is not atomic: per-file errors are shown and successful indexes are retained.

**Advanced document controls** keeps the original single-PDF upload, manual review/approval, reindex and revoke tools. No account selection is required; the local operator can manage documents.

The JSON chooser deliberately disables PDFs; use **PDF document (.pdf)** for a single PDF, or **Choose folder** for the whole dataset. Without assets.csv, register asset/model mappings before uploading. CSV currently requires the supplied seven-column, unquoted format; unsupported CSV syntax is rejected explicitly.

This separate fixture server binds only to 127.0.0.1, rejects other Host headers, uses an in-memory database and blocks outbound fetches. It does not read your private environment files, change the normal server's plant data or send excerpts to Gemini. Voice is deliberately disabled. Stop it with Ctrl+C; uploads and indexes are discarded. Use only synthetic files, and do not expose it through a proxy or tunnel.

## Gemini answers and voice

```bash
npm run rag-live-demo
```

Open **http://127.0.0.1:8083** and use the **Accessibility: keyboard alternative**
to send a machine and question. This connects to real Gemini Live without requesting
microphone permission. Gemini calls Chaukas's knowledge tool, which retrieves
approved evidence locally using BGE-M3; Gemini then speaks the returned quote and
source cue. The panel shows both Gemini's transcript and the protected PDF citation.
**Enable voice** enables microphone input; **Pause voice** closes the Live connection.

For a fresh fixture database, select the folder and **Upload and index**
first. If the current references are already indexed, ask
immediately rather than reuploading the same immutable revisions. Unlike 8081,
8083 persists documents and indexes in **`.cache/rag-live-demo.db`** across restarts.

This launcher reads private environment configuration and requires explicit
excerpt-sharing approval and a working Gemini route. Vertex uses the configured
project and Application Default Credentials. Gemini receives questions, selected
excerpts and enabled microphone audio; PDFs and embeddings stay local. Gemini
usage is billed to the configured account/project. This fixture uses a synthetic
plant context, with no employee account setup.
See [the RAG setup guide](../../docs/RAG.md) for configuration. Keep 8083 localhost-only
and use synthetic files. The separate 8081 demo remains offline.

## Normal local application

No employee login is required. Backend Gemini configuration is required for voice,
not document upload/indexing, as described in [the RAG setup guide](../../docs/RAG.md).
Use a separate fixture server for this fictional dataset; the normal MVP database
is bound to its own `PLANT_TENANT`/`PLANT_SITE` and rejects foreign manifests.

In the synthetic fixture context (`demo-plant`/`demo-site`), register MCH-004 as DEMO-A and MCH-014 as DEMO-B, then upload the two current PDFs with their corresponding manifests. Each upload requires review and checksum-bound approval before retrieval; the manifest does not grant approval.

The expired and wrong-model files are optional negative tests. The expired revision is excluded by its validity date even if approved. The wrong-model upload must fail asset/model validation and must not be approved. Do not reuse these fictional model mappings for real machines.

Try:

- **Press 4:** "Where is the inventory label?" Answer: blue document folder, revision 2, page 2.
- **Press 14:** the same question. Answer: orange document folder, revision 2, page 2.
- **Either machine:** "Where is the blank inspection checklist?" The binder colour depends on the machine.
- **Unspecified press:** "Where is the inventory label?" Chaukas should clarify which press.
- **Press 4:** "What was last month's electricity bill?" Chaukas should abstain because the references do not contain it.

No source here contains current stock, real work orders, operational settings or safety procedures. Those must not be invented from these documents.
