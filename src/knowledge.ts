import { randomUUID, createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { bumpDataVersion, type Db } from "./db.js";
import { Audit } from "./audit.js";
import type { AliasIndex } from "./resolve.js";
import { normalize } from "./normalize.js";
import { unsafeKnowledgeText } from "./language.js";

export interface PlantIdentity {
  subject: string;
  user: string;
  tenant: string;
  site: string;
  groups: string[];
  assets: string[];
  role: "reader" | "engineer";
}

export class KnowledgeError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus = 400) {
    super(message);
    this.name = "KnowledgeError";
  }
}

export interface Manifest {
  documentId: string;
  revision: string;
  title: string;
  tenant: string;
  site: string;
  assets: string[];
  model: string;
  groups: string[];
  effectiveAt: number;
  expiresAt?: number;
  supersedes?: string;
  language: string;
  source: string;
}

export interface Chunk {
  id: string;
  page: number;
  text: string;
}

interface StoredDocument {
  id: string;
  manifest: Manifest;
  checksum: string;
  status: "awaiting_approval" | "indexing" | "ready" | "failed" | "rejected" | "revoked" | "superseded";
  chunks: Chunk[];
  files: Record<string, string>;
  error: string | null;
}

export interface Evidence {
  chunkId: string;
  quote: string;
  score?: number;
}

export interface Citation {
  chunk_id: string;
  document_id: string;
  revision: string;
  title: string;
  page_start: number;
  page_end: number;
  source_ref: string;
  quote: string;
  source: string;
}

type Base = { request_id: string; say: string };
export type KnowledgeResult = Base & (
  | { status: "success"; answer: string; evidence: Citation[]; resolved_machine: { asset_id: string; model: string }; retrieved_at: string }
  | { status: "no_evidence"; reason: "missing" | "insufficient" | "unsupported_safety" | "unknown_machine"; evidence: []; escalate: boolean }
  | { status: "ambiguous_machine"; question: string; candidates: { asset_id: string; label: string }[] }
  | { status: "conflicting_source"; evidence: Citation[]; escalate: true; reason: string }
  | { status: "error"; code: string; message: string; retryable: boolean }
);

export interface KnowledgeProvider {
  close?(): Promise<void>;
  upload(chunk: Chunk, signal: AbortSignal, reindex?: boolean): Promise<string>;
  retrieve(query: string, files: Record<string, string>, signal: AbortSignal): Promise<Evidence[]>;
  select(query: string, evidence: Evidence[], signal: AbortSignal): Promise<{
    status: "success" | "no_evidence" | "conflicting_source";
    evidence: Evidence[];
  }>;
}

export function initKnowledge(conn: Db): void {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_assets(
      tenant TEXT NOT NULL, site TEXT NOT NULL, asset TEXT NOT NULL, model TEXT NOT NULL,
      PRIMARY KEY(tenant,site,asset));
    CREATE TABLE IF NOT EXISTS knowledge_documents(
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, site TEXT NOT NULL,
      document_id TEXT NOT NULL, revision TEXT NOT NULL, manifest TEXT NOT NULL,
      checksum TEXT NOT NULL, status TEXT NOT NULL, chunks TEXT NOT NULL, original BLOB NOT NULL,
      files TEXT NOT NULL DEFAULT '{}', error TEXT, approved_by TEXT,
      UNIQUE(tenant,site,document_id,revision));
  `);
}

const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new KnowledgeError("invalid_request", "Expected an object.");
  return v as Record<string, unknown>;
};
const text = (v: unknown, field: string): string => {
  if (typeof v !== "string" || !v.trim() || v.length > 500) throw new KnowledgeError("invalid_request", `Invalid ${field}.`);
  return v.trim();
};
const strings = (v: unknown, field: string): string[] => {
  if (!Array.isArray(v) || !v.length || v.length > 100) throw new KnowledgeError("invalid_request", `Invalid ${field}.`);
  return [...new Set(v.map((x) => text(x, field)))];
};
export function parseManifest(input: unknown): Manifest {
  const v = object(input);
  if (typeof v.effectiveAt !== "number" || !Number.isFinite(v.effectiveAt)
      || (v.expiresAt !== undefined && (typeof v.expiresAt !== "number" || !Number.isFinite(v.expiresAt) || v.expiresAt <= v.effectiveAt))) {
    throw new KnowledgeError("invalid_request", "Validity dates must be epoch milliseconds; expiry must follow effective date.");
  }
  return {
    documentId: text(v.documentId, "documentId"), revision: text(v.revision, "revision"), title: text(v.title, "title"),
    tenant: text(v.tenant, "tenant"), site: text(v.site, "site"), assets: strings(v.assets, "assets"),
    model: text(v.model, "model"), groups: strings(v.groups, "groups"), effectiveAt: v.effectiveAt,
    ...(typeof v.expiresAt === "number" ? { expiresAt: v.expiresAt } : {}),
    ...(v.supersedes !== undefined ? { supersedes: text(v.supersedes, "supersedes") } : {}),
    language: text(v.language, "language"), source: text(v.source, "source"),
  };
}

export async function extractPdf(bytes: Buffer): Promise<{ page: number; text: string }[]> {
  if (!bytes.length || bytes.length > 10_000_000 || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new KnowledgeError("invalid_pdf", "Upload a text PDF of at most 10 MB.");
  }
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const fonts = path.join(path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")), "standard_fonts") + path.sep;
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, standardFontDataUrl: fonts });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 100) throw new KnowledgeError("invalid_pdf", "Prototype limit: 100 pages.");
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const value = content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
      if (!value) throw new KnowledgeError("ocr_required", `Page ${i} has no extractable text. OCR and review are required before onboarding.`);
      pages.push({ page: i, text: value });
      page.cleanup();
    }
    return pages;
  } catch (e) {
    if (e instanceof KnowledgeError) throw e;
    throw new KnowledgeError("invalid_pdf", `PDF extraction failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await task.destroy();
  }
}

const normal = (s: string) => s.replace(/\s+/g, " ").trim();
const dangerous = unsafeKnowledgeText;
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(new KnowledgeError("timeout", "Knowledge request timed out or was cancelled.", 503)); };
    if (signal.aborted) { work.catch(() => {}); abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    work.then((value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error) => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

export class Knowledge {
  private audit: Audit;
  constructor(private conn: Db, private index: AliasIndex, private provider: KnowledgeProvider, private timeoutMs = 15_000) {
    initKnowledge(conn);
    this.audit = new Audit(conn);
    const interrupted = conn.prepare("UPDATE knowledge_documents SET status='failed',error='Indexing interrupted by server restart; review and retry.' WHERE status='indexing'").run();
    if (interrupted.changes) this.audit.log(randomUUID(), "knowledge_index_interrupted", { count: Number(interrupted.changes) });
  }

  async close(): Promise<void> { await this.provider.close?.(); }

  private engineer(identity: PlantIdentity): void {
    if (identity.role !== "engineer") throw new KnowledgeError("forbidden", "Document administration requires an engineer.", 403);
  }

  registerAsset(identity: PlantIdentity, asset: string, model: string, definition?: { displayName: string; line: string }): void {
    this.engineer(identity);
    asset = text(asset, "asset");
    if (!identity.assets.includes(asset)) {
      throw new KnowledgeError("forbidden", "Asset is not in the engineer's assigned scope.", 403);
    }
    const known = !!this.conn.prepare("SELECT id FROM machines WHERE id=?").get(asset);
    const record = definition ? { name: text(definition.displayName, "displayName"), line: text(definition.line, "line") } : undefined;
    if (!known && !record) throw new KnowledgeError("invalid_request", "New assets require displayName and line from an authorised asset CSV.");
    model = text(model, "model");
    const existing = this.conn.prepare("SELECT model FROM knowledge_assets WHERE tenant=? AND site=? AND asset=?")
      .get(identity.tenant, identity.site, asset) as { model: string } | undefined;
    if (existing && existing.model !== model) throw new KnowledgeError("conflict", "Asset model cannot change while documents may refer to it.", 409);
    this.conn.exec("BEGIN");
    try {
      if (!known && record) {
        this.conn.prepare("INSERT INTO machines(id,name,line) VALUES(?,?,?)").run(asset, record.name, record.line);
        bumpDataVersion(this.conn);
      }
      this.conn.prepare("INSERT OR IGNORE INTO knowledge_assets VALUES(?,?,?,?)").run(identity.tenant, identity.site, asset, model);
      this.conn.exec("COMMIT");
    } catch (error) { this.conn.exec("ROLLBACK"); throw error; }
    this.index.refreshIfStale(this.conn);
    this.audit.log(randomUUID(), "knowledge_asset_registered", { asset, model, subject: identity.subject, tenant: identity.tenant });
  }

  async ingest(identity: PlantIdentity, input: unknown, bytes: Buffer): Promise<StoredDocument> {
    this.engineer(identity);
    const manifest = parseManifest(input);
    if (manifest.tenant !== identity.tenant || manifest.site !== identity.site || !manifest.assets.every((a) => identity.assets.includes(a))
        || !manifest.groups.every((g) => identity.groups.includes(g))) {
      throw new KnowledgeError("forbidden", "Manifest exceeds the engineer's assigned plant, equipment or groups.", 403);
    }
    for (const asset of manifest.assets) {
      const row = this.conn.prepare("SELECT model FROM knowledge_assets WHERE tenant=? AND site=? AND asset=?")
        .get(identity.tenant, identity.site, asset) as { model: string } | undefined;
      if (!row || row.model !== manifest.model) throw new KnowledgeError("invalid_request", "Register the applicable asset/model before uploading.");
    }
    if (this.conn.prepare("SELECT id FROM knowledge_documents WHERE tenant=? AND site=? AND document_id=? AND revision=?")
      .get(identity.tenant, identity.site, manifest.documentId, manifest.revision)) {
      throw new KnowledgeError("conflict", "This immutable document revision already exists.", 409);
    }
    const pages = await extractPdf(bytes);
    const chunks: Chunk[] = [];
    for (const page of pages) {
      // Bound each upload without crossing physical source pages.
      for (let offset = 0; offset < page.text.length; offset += 1400) {
        chunks.push({ id: randomUUID(), page: page.page, text: page.text.slice(offset, offset + 1600) });
      }
      if (chunks.length > 100) throw new KnowledgeError("invalid_pdf", "Prototype limit: 100 page-aware chunks per document.");
    }
    const document: StoredDocument = {
      id: randomUUID(), manifest, checksum: createHash("sha256").update(bytes).digest("hex"),
      status: "awaiting_approval", chunks, files: {}, error: null,
    };
    const inserted = this.conn.prepare("INSERT OR IGNORE INTO knowledge_documents(id,tenant,site,document_id,revision,manifest,checksum,status,chunks,original) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(document.id, manifest.tenant, manifest.site, manifest.documentId, manifest.revision, JSON.stringify(manifest),
        document.checksum, document.status, JSON.stringify(chunks), bytes);
    if (!inserted.changes) throw new KnowledgeError("conflict", "This immutable document revision was concurrently uploaded.", 409);
    this.audit.log(document.id, "knowledge_ingested", { subject: identity.subject, checksum: document.checksum, pages: pages.length });
    return document;
  }

  private documents(identity: PlantIdentity): StoredDocument[] {
    const rows = this.conn.prepare("SELECT id,manifest,checksum,status,chunks,files,error FROM knowledge_documents WHERE tenant=? AND site=?")
      .all(identity.tenant, identity.site);
    return rows.map((r) => ({
      id: String(r.id), manifest: JSON.parse(String(r.manifest)) as Manifest, checksum: String(r.checksum),
      status: String(r.status) as StoredDocument["status"], chunks: JSON.parse(String(r.chunks)) as Chunk[],
      files: JSON.parse(String(r.files)) as Record<string, string>, error: r.error === null ? null : String(r.error),
    }));
  }

  private authorised(doc: StoredDocument, identity: PlantIdentity): boolean {
    return doc.manifest.assets.every((a) => identity.assets.includes(a)) && doc.manifest.groups.some((g) => identity.groups.includes(g));
  }

  get(identity: PlantIdentity, id: string): StoredDocument {
    const doc = this.documents(identity).find((d) => d.id === id && this.authorised(d, identity));
    if (!doc) throw new KnowledgeError("not_found", "Document not found.", 404);
    return doc;
  }

  private eligible(doc: StoredDocument, identity: PlantIdentity, asset?: string): boolean {
    const now = Date.now();
    return doc.status === "ready" && this.authorised(doc, identity) && doc.manifest.effectiveAt <= now
      && (doc.manifest.expiresAt === undefined || doc.manifest.expiresAt > now) && (!asset || doc.manifest.assets.includes(asset));
  }

  async decide(identity: PlantIdentity, id: string, checksum: string, decision: string, reason: string): Promise<StoredDocument> {
    this.engineer(identity);
    if (!reason.trim()) throw new KnowledgeError("invalid_request", "A decision reason is required.");
    const doc = this.get(identity, id);
    if (checksum !== doc.checksum) throw new KnowledgeError("conflict", "Checksum changed; review the exact extracted revision.", 409);
    if (decision === "rejected" || decision === "revoked") {
      if (doc.status === "indexing") throw new KnowledgeError("conflict", "Indexing is in progress; retry the decision after it finishes.", 409);
      this.conn.prepare("UPDATE knowledge_documents SET status=? WHERE id=?").run(decision, id);
    } else if (decision === "approved" || decision === "reindex") {
      if (decision === "reindex" ? doc.status !== "ready" && doc.status !== "failed"
        : doc.status !== "awaiting_approval" && doc.status !== "failed") {
        throw new KnowledgeError("conflict", "Revision is not eligible for this indexing decision.", 409);
      }
      if (doc.manifest.supersedes && doc.manifest.effectiveAt > Date.now()) {
        throw new KnowledgeError("conflict", "Approve a replacing revision when its effective date is reached.", 409);
      }
      const files = decision === "reindex" ? {} : { ...doc.files };
      const changed = this.conn.prepare("UPDATE knowledge_documents SET status='indexing',error=NULL,files=? WHERE id=? AND status=?")
        .run(JSON.stringify(files), id, doc.status);
      if (!changed.changes) throw new KnowledgeError("conflict", "Concurrent document decision.", 409);
      const signal = AbortSignal.timeout(this.timeoutMs);
      try {
        for (const chunk of doc.chunks) {
          if (!files[chunk.id]) {
            files[chunk.id] = await bounded(this.provider.upload(chunk, signal, decision === "reindex"), signal);
            if (!files[chunk.id]) throw new KnowledgeError("retrieval_unavailable", "Provider omitted the indexed file ID.", 503);
            this.conn.prepare("UPDATE knowledge_documents SET files=? WHERE id=?").run(JSON.stringify(files), id);
          }
        }
        this.conn.exec("BEGIN");
        try {
          if (doc.manifest.supersedes) {
            const prior = this.documents(identity).find((d) => d.manifest.documentId === doc.manifest.documentId
              && d.manifest.revision === doc.manifest.supersedes);
            if (!prior || !this.authorised(prior, identity)) throw new KnowledgeError("conflict", "Superseded revision not found in your scope.", 409);
            this.conn.prepare("UPDATE knowledge_documents SET status='superseded' WHERE id=?").run(prior.id);
          }
          this.conn.prepare("UPDATE knowledge_documents SET status='ready',approved_by=? WHERE id=?").run(identity.subject, id);
          this.conn.exec("COMMIT");
        } catch (e) {
          this.conn.exec("ROLLBACK");
          throw e;
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this.conn.prepare("UPDATE knowledge_documents SET status='failed',error=? WHERE id=?").run(message, id);
        this.audit.log(id, "knowledge_index_failed", { message });
        throw e instanceof KnowledgeError ? e : new KnowledgeError("retrieval_unavailable", message, 503);
      }
    } else throw new KnowledgeError("invalid_request", "Unknown document decision.");
    this.audit.log(id, "knowledge_decision", { decision, reason, subject: identity.subject });
    return this.get(identity, id);
  }

  source(identity: PlantIdentity, chunkId: string): Citation {
    const doc = this.documents(identity).find((d) => this.eligible(d, identity) && d.chunks.some((c) => c.id === chunkId));
    const chunk = doc?.chunks.find((c) => c.id === chunkId);
    if (!doc || !chunk) throw new KnowledgeError("not_found", "Source not found.", 404);
    return this.citation(doc, chunk, chunk.text);
  }

  pdf(identity: PlantIdentity, chunkId: string): Buffer {
    const citation = this.source(identity, chunkId);
    const row = this.conn.prepare("SELECT original FROM knowledge_documents WHERE tenant=? AND site=? AND document_id=? AND revision=?")
      .get(identity.tenant, identity.site, citation.document_id, citation.revision) as { original: Uint8Array } | undefined;
    if (!row) throw new KnowledgeError("not_found", "Source not found.", 404);
    return Buffer.from(row.original);
  }

  private citation(doc: StoredDocument, chunk: Chunk, quote: string): Citation {
    return { chunk_id: chunk.id, document_id: doc.manifest.documentId, revision: doc.manifest.revision, title: doc.manifest.title,
      page_start: chunk.page, page_end: chunk.page, source: doc.manifest.source,
      source_ref: `/api/v1/knowledge/pdfs/${chunk.id}#page=${chunk.page}`, quote };
  }

  async ask(identity: PlantIdentity | undefined, machine: string, query: string, signal?: AbortSignal): Promise<KnowledgeResult> {
    const request_id = randomUUID();
    const absent = (reason: "missing" | "insufficient" | "unsupported_safety" | "unknown_machine", say: string): Extract<KnowledgeResult, { status: "no_evidence" }> =>
      ({ request_id, status: "no_evidence", reason, say, evidence: [], escalate: reason === "unsupported_safety" });
    let result: KnowledgeResult;
    try {
      if (!identity) throw new KnowledgeError("missing_context", "A local plant context is required for document questions.", 403);
      if (!query.trim() || query.length > 2000 || !machine.trim() || machine.length > 500) throw new KnowledgeError("invalid_request", "Provide a machine and a question.");
      this.index.refreshIfStale(this.conn);
      const scoped = this.index.options("machine").filter(([id]) => identity.assets.includes(id));
      const resolution = this.index.resolve("machine", machine);
      const candidates = resolution.candidates.filter((c) => scoped.some(([id]) => id === c.id));
      const words = normalize(machine).split(" ").filter(Boolean);
      const named = /\d/.test(normalize(machine)) ? [] : scoped.filter(([, label]) =>
        words.length && words.every((word) => normalize(label).split(" ").includes(word))).map(([id, label]) => ({ id, label }));
      const alternatives = resolution.status === "ambiguous" ? candidates : named;
      if (resolution.status !== "resolved" && alternatives.length > 1) {
        const question = alternatives.map((c) => c.label).join(" or ") + "?";
        result = { request_id, status: "ambiguous_machine", say: question, question, candidates: alternatives.map((c) => ({ asset_id: c.id, label: c.label })) };
      } else if (resolution.status !== "resolved" || !candidates.length) {
        result = absent("unknown_machine", "I could not identify an authorised machine. Please specify the machine.");
      } else if (dangerous(query)) {
        result = absent("unsupported_safety", "I cannot provide operational safety or repair instructions. Consult your authorised engineer.");
      } else {
        const asset = candidates[0].id;
        const row = this.conn.prepare("SELECT model FROM knowledge_assets WHERE tenant=? AND site=? AND asset=?")
          .get(identity.tenant, identity.site, asset) as { model: string } | undefined;
        const docs = this.documents(identity).filter((d) => this.eligible(d, identity, asset) && d.manifest.model === row?.model);
        if (!docs.length) result = absent("missing", "I have no applicable approved source for that machine.");
        else {
          const files = Object.assign({}, ...docs.map((d) => d.files)) as Record<string, string>;
          const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs);
          const evidence = await bounded(this.provider.retrieve(query, files, abort), abort);
          const stillEligible = this.documents(identity).filter((d) => this.eligible(d, identity, asset) && d.manifest.model === row?.model);
          for (const e of evidence) {
            const doc = stillEligible.find((d) => d.chunks.some((c) => c.id === e.chunkId));
            const chunk = doc?.chunks.find((c) => c.id === e.chunkId);
            if (!chunk || !normal(e.quote) || !normal(chunk.text).includes(normal(e.quote))) {
              throw new KnowledgeError("invalid_citation", "Retrieval returned unsupported or no longer eligible context.", 503);
            }
          }
          const selected = evidence.length ? await bounded(this.provider.select(query, evidence, abort), abort) : { status: "no_evidence" as const, evidence: [] };
          abort.throwIfAborted();
          // Re-read authority after retrieval/selection, so revocation or expiry fails closed.
          const current = this.documents(identity).filter((d) => this.eligible(d, identity, asset) && d.manifest.model === row?.model);
          const citations: Citation[] = [];
          for (const e of selected.evidence) {
            const doc = current.find((d) => d.chunks.some((c) => c.id === e.chunkId));
            const chunk = doc?.chunks.find((c) => c.id === e.chunkId);
            if (!doc || !chunk || !normal(e.quote) || !normal(chunk.text).includes(normal(e.quote))
                || !evidence.some((candidate) => candidate.chunkId === e.chunkId && normal(candidate.quote).includes(normal(e.quote)))) {
              throw new KnowledgeError("invalid_citation", "Retrieved evidence is no longer eligible or the quote is unsupported.", 503);
            }
            if (dangerous(e.quote)) continue;
            citations.push(this.citation(doc, chunk, normal(e.quote)));
          }
          const concurrentVersions = docs.some((d) => docs.some((other) => other.manifest.documentId === d.manifest.documentId && other.id !== d.id));
          if ((selected.status === "conflicting_source" || concurrentVersions) && citations.length >= 2) {
            result = { request_id, status: "conflicting_source", say: "Approved sources conflict. Ask the document owner or engineer to resolve them.",
              reason: "Conflicting or unresolved concurrent sources.", evidence: citations, escalate: true };
          } else if (concurrentVersions || selected.status === "conflicting_source" || selected.status === "no_evidence" || !citations.length) {
            result = { ...absent("insufficient", "I do not have sufficient consistent approved evidence. Ask the document owner or engineer."),
              escalate: concurrentVersions || selected.status === "conflicting_source" };
          } else {
            // Quote-only answers avoid unsupported generated plant specifications.
            const answer = citations.map((c, i) => `[${i + 1}] ${c.quote}`).join("\n");
            result = { request_id, status: "success", answer, say: `The approved document says: ${citations[0].quote} Source: ${citations[0].title}, page ${citations[0].page_start}.`,
              evidence: citations, resolved_machine: { asset_id: asset, model: row!.model }, retrieved_at: new Date().toISOString() };
          }
        }
      }
    } catch (e) {
      if (signal?.aborted) {
        this.audit.log(request_id, "knowledge_cancelled", { subject: identity?.subject, tenant: identity?.tenant });
        throw e;
      }
      const code = e instanceof KnowledgeError ? e.code : "retrieval_unavailable";
      const message = e instanceof Error ? e.message : String(e);
      result = { request_id, status: "error", say: "Plant knowledge is unavailable. No document answer was produced.", code, message, retryable: !(e instanceof KnowledgeError && e.httpStatus < 500) };
    }
    this.audit.log(request_id, "knowledge_result", { status: result.status, subject: identity?.subject, tenant: identity?.tenant,
      ...(result.status === "error" ? { code: result.code, message: result.message } : {}) });
    return result;
  }
}
