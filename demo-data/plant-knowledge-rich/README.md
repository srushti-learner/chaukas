# Richer fictional plant training data

This is **original synthetic material**, not a copy of a DOE publication or a
manufacturer manual. Riverton Demo Works, all component tags, observations and
energy readings are invented. The documents describe training profiles for the
existing fictional Press 4 / DEMO-A and Press 14 / DEMO-B assets; they do not claim
that a real plant has this equipment or performance.

Each eight-page PDF contains an equipment profile, motor and pump associations,
compressed-air demand context, fictional historical energy totals, documentation
quality observations and short explanations of general engineering concepts.
Page 1 labels the fiction; each invented record also says "DEMO-ONLY".
General-background pages explain concepts, not machine-specific specifications.
No operating settings, installation instructions or physical-work procedures
are included.

## Upload and ask

Open **http://127.0.0.1:8083**, choose **Use synthetic engineer**, select this
entire folder and click **Upload and index**. The existing folder flow registers
the same asset/model mappings and pairs the two PDFs with their manifests.
These use new document IDs, so the earlier folder/binder examples are preserved.
The supplied CSV does not create new CMMS machines.

The folder is not automatically approved, indexed or sent to Gemini by its
creation. Your upload/index click approves publication; subsequent Ask Gemini
questions share selected excerpts under the already-enabled sharing setting.
Do not repeat the upload after the same immutable revisions are indexed.

Try these questions from `dataset.json`:

- Press 4: "Which motor is associated with pump unit PUMP-04?"
- Press 14: "What does PUMP-14 do in the demonstration circuit?"
- Press 4: "What is the air demand profile for AIR-ZONE-A?"
- Press 4 or Press 14: "What does ENERGY-04/ENERGY-14 record for training week T46?"
- Press 4: "What documentation issue does DQ-04 record?"
- Press 4: "What does motor loading describe?"
- Press 14: "What does a system curve represent?"

Use the actual meter tag for the chosen press, not the slash-separated example.
The same question against two assets must not substitute the other asset's facts.
Energy totals are fictional historical observations, not live CMMS stock, work
orders or current measurements.

The existing safety filter is unchanged. It also blocks some descriptive
questions containing words such as "pressure" or "voltage"; not every concept
in the background references is currently answerable. Do not use these documents
to infer physical settings or bypass engineer approvals.

## Rebuild or check offline

```bash
npm run rag-data-build -- plant-knowledge-rich
npm run rag-data-demo -- plant-knowledge-rich
```

Blank lines in the original `.txt` sources separate PDF pages; ordinary newlines
wrap text within a page. The demo checks real PDF extraction and BGE-M3 retrieval
using an isolated in-memory database, with network calls blocked. It does not
modify either running demo's documents.

## Background references and provenance

The following publicly accessible DOE guides informed the choice of concepts,
not the invented plant records:

- [Determining Electric Motor Load and Efficiency](https://www1.eere.energy.gov/manufacturing/tech_assistance/pdfs/10097517.pdf):
  distinction between motor loading, electrical consumption and efficiency.
- [Analyzing Your Compressed Air System](https://www1.eere.energy.gov/manufacturing/tech_assistance/pdfs/compressed_air4.pdf):
  demand variation and plant-wide utility context.
- [Pump Selection Considerations](https://www.energy.gov/sites/default/files/2014/05/f16/pump_selection.pdf):
  distinction between a pumping circuit's requirements and a pump's performance.

These are older general references, not endorsements, current model-specific
manuals or evidence for the fictional numbers. Their PDFs, figures and passages
are not redistributed in this dataset. The synthetic prose is newly written;
public download availability was not treated as a redistribution licence.
