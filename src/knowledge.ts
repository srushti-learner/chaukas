import { randomUUID, createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import type { Db } from "./db.js";
import { asStorage, type Storage } from "./storage.js";
import { KnowledgeRepository, type IndexClaim } from "./knowledgeStorage.js";
import type { OriginalStore, OriginalReference } from "./originalStore.js";
import { Audit } from "./audit.js";
import type { AliasIndex } from "./resolve.js";
import { normalize } from "./normalize.js";
import { unsafeKnowledgeText, physicalWorkInstruction } from "./language.js";
import { QueryAssistanceError, type AssistanceResult, type QueryAssistant, type RetrievalAssistance } from "./queryAssistance.js";
import type { ReviewEvidence, ReviewQualification } from "./enterpriseReview.js";

export interface PlantIdentity {
  subject: string;
  user: string;
  tenant: string;
  site: string;
  groups: string[];
  assets: string[];
  parts?: string[];
  role: "reader" | "engineer";
}

export type RefreshPlantIdentity = () => PlantIdentity | Promise<PlantIdentity>;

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

type Base = { request_id: string; say: string; retrieval?: RetrievalAssistance };
export type KnowledgeResult = Base & (
  | { status: "success"; answer: string; evidence: Citation[]; resolved_machine: { asset_id: string; model: string }; retrieved_at: string }
  | { status: "no_evidence"; reason: "missing" | "insufficient" | "unsupported_safety" | "unknown_machine"; evidence: []; escalate: boolean }
  | { status: "ambiguous_machine"; question: string; candidates: { asset_id: string; label: string }[] }
  | { status: "conflicting_source"; evidence: Citation[]; escalate: true; reason: string }
  | { status: "error"; code: string; message: string; retryable: boolean }
);

export interface KnowledgeProvider {
  close?(): Promise<void>;
  upload(chunk: Chunk, signal: AbortSignal, reindex?: boolean, claim?: IndexClaim): Promise<string>;
  retrieve(query: string, files: Record<string, string>, signal: AbortSignal): Promise<Evidence[]>;
  select(query: string, evidence: Evidence[], signal: AbortSignal, multiple?: boolean): Promise<{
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
  const columns = new Set(conn.prepare("PRAGMA table_info(knowledge_documents)").all().map(row => String(row.name)));
  for (const [name, definition] of [
    ["original_ref", "TEXT"], ["index_owner", "TEXT"], ["index_fence", "INTEGER NOT NULL DEFAULT 0"],
    ["index_lease_until", "REAL NOT NULL DEFAULT 0"],
  ]) {
    if (!columns.has(name)) conn.exec(`ALTER TABLE knowledge_documents ADD COLUMN ${name} ${definition}`);
  }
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
function hasConcurrentVersions(docs: StoredDocument[]): boolean {
  return docs.some(d => docs.some(other => other.manifest.documentId === d.manifest.documentId && other.id !== d.id));
}
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(new KnowledgeError("timeout", "Knowledge request timed out or was cancelled.", 503)); };
    if (signal.aborted) { work.catch(() => {}); abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    work.then((value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error) => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

const PREPARED_ASSISTANCE_TTL_MS = 5 * 60_000;
const PREPARED_ASSISTANCE_LIMIT = 16;
function identityScope(value: PlantIdentity): string {
  return JSON.stringify([value.subject, value.tenant, value.site, value.role,
    [...value.groups].sort(), [...value.assets].sort(), [...(value.parts ?? [])].sort()]);
}

const ENGLISH_FUNCTION_WORDS = new Set(["the", "and", "of", "to", "is", "are", "with", "for", "or", "if", "not", "do", "at", "in", "on", "be", "from", "when", "only"]);
/** Uploaded PDFs carry no language; tag clearly English text so native-script questions can use question assistance. */
export function detectDocumentLanguage(text: string): "en" | "und" {
  const letters = text.match(/\p{L}/gu) ?? [];
  const latin = letters.filter(letter => /[A-Za-z]/.test(letter)).length;
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const functionWords = words.filter(word => ENGLISH_FUNCTION_WORDS.has(word)).length;
  return words.length >= 20 && latin / letters.length >= .95 && functionWords / words.length >= .05 ? "en" : "und";
}

/** The machine is already resolved, so its name only dilutes the semantic search wording. */
export function withoutMachineName(query: string, names: string[]): string {
  let stripped = query;
  for (const name of names.map(n => n.trim()).filter(Boolean).sort((a, b) => b.length - a.length)) {
    stripped = stripped.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "giu"), " ");
  }
  stripped = stripped.replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}][\p{L}\p{M}\p{N}]+/u.test(stripped) ? stripped : query;
}

export class Knowledge {
  private audit: Audit;
  private store: Storage;
  private repository: KnowledgeRepository;
  private indexing = new Map<Promise<void>, AbortController>();
  private decisions = new Set<Promise<StoredDocument>>();
  private closing = false;
  private closePromise?: Promise<void>;
  /** Search translations started ahead of a known lookup, keyed by authority scope and exact question. */
  private preparedAssistance = new Map<string, { at: number; controller: AbortController; result: Promise<AssistanceResult | undefined> }>();
  constructor(conn: Db | Storage, private index: AliasIndex, private provider: KnowledgeProvider, private timeoutMs = 15_000,
    private originals?: OriginalStore, private queryAssistant?: QueryAssistant) {
    if (!("dialect" in conn)) initKnowledge(conn);
    this.store = asStorage(conn);
    this.repository = new KnowledgeRepository(this.store);
    this.audit = new Audit(conn);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      for (const prepared of this.preparedAssistance.values()) prepared.controller.abort();
      this.preparedAssistance.clear();
      for (const controller of this.indexing.values()) controller.abort();
      // Include decisions awaiting a durable claim when shutdown began.
      await Promise.allSettled([...this.decisions]);
      for (const controller of this.indexing.values()) controller.abort();
      await Promise.allSettled([...this.indexing.keys()]);
      await this.provider.close?.();
    })();
    return this.closePromise;
  }

  private engineer(identity: PlantIdentity): void {
    if (identity.role !== "engineer") throw new KnowledgeError("forbidden", "Document administration requires an engineer.", 403);
  }

  private async refresh(identity: PlantIdentity, refreshIdentity?: RefreshPlantIdentity): Promise<PlantIdentity> {
    const current = refreshIdentity ? await refreshIdentity() : identity;
    if (current.subject !== identity.subject || current.tenant !== identity.tenant || current.site !== identity.site
        || (identity.role === "engineer" && current.role !== "engineer")
        || !identity.assets.every(asset => current.assets.includes(asset))
        || !identity.groups.every(group => current.groups.includes(group))) {
      throw new KnowledgeError("forbidden", "Plant authorization changed; reload your assigned scope.", 403);
    }
    return current;
  }

  async registerAsset(identity: PlantIdentity, asset: string, model: string, definition?: { displayName: string; line: string },
    options?: { existingOnly?: boolean; refreshIdentity?: RefreshPlantIdentity }): Promise<void> {
    this.engineer(identity);
    await this.refresh(identity, options?.refreshIdentity);
    asset = text(asset, "asset");
    if (!identity.assets.includes(asset)) {
      throw new KnowledgeError("forbidden", "Asset is not in the engineer's assigned scope.", 403);
    }
    const known = !!await this.repository.asset(asset);
    if (options?.existingOnly && !known) throw new KnowledgeError("forbidden", "Cloud registration requires an existing assigned asset.", 403);
    const record = definition ? { name: text(definition.displayName, "displayName"), line: text(definition.line, "line") } : undefined;
    if (!known && !record) throw new KnowledgeError("invalid_request", "New assets require displayName and line from an authorised asset CSV.");
    model = text(model, "model");
    const existing = await this.repository.model(identity, asset);
    if (existing && existing.model !== model) throw new KnowledgeError("conflict", "Asset model cannot change while documents may refer to it.", 409);
    await this.refresh(identity, options?.refreshIdentity);
    await this.repository.register(identity, asset, model, known ? undefined : record);
    await this.index.refreshFromStorage(this.store);
    await this.audit.log(randomUUID(), "knowledge_asset_registered", { asset, model, subject: identity.subject, tenant: identity.tenant });
    await this.refresh(identity, options?.refreshIdentity);
  }

  async ingestFile(identity: PlantIdentity, filename: unknown, selectedAsset: unknown, bytes: Buffer,
    refreshIdentity?: RefreshPlantIdentity): Promise<StoredDocument> {
    this.engineer(identity);
    await this.refresh(identity, refreshIdentity);
    const name = text(filename, "filename");
    if (!/\.pdf$/i.test(name) || /[/\\\u0000-\u001f]/.test(name)) {
      throw new KnowledgeError("invalid_pdf", "Choose a text PDF filename ending in .pdf.");
    }
    const asset = selectedAsset === undefined && identity.assets.length === 1 ? identity.assets[0]
      : selectedAsset === undefined ? undefined : text(selectedAsset, "asset");
    if (!asset) throw new KnowledgeError("equipment_required", "Choose the equipment this document applies to.");
    if (!identity.assets.includes(asset)) throw new KnowledgeError("forbidden", "Equipment is outside your assigned scope.", 403);
    const model = await this.repository.model(identity, asset);
    if (!model || !await this.repository.asset(asset)) {
      throw new KnowledgeError("equipment_model_required", "Ask a plant administrator to register the verified model for this equipment before uploading.");
    }
    if (!identity.groups.length) throw new KnowledgeError("forbidden", "No document access groups are assigned.", 403);
    const groups = [...new Set(identity.groups)].sort();
    // Filename, exact equipment and audience define a revision series; no document text grants scope.
    const documentId = "upload-" + createHash("sha256").update(JSON.stringify([asset, name.normalize("NFC"), groups])).digest("hex");
    const revisions = (await this.documents(identity)).filter(doc => doc.manifest.documentId === documentId)
      .sort((a, b) => Number(b.manifest.revision) - Number(a.manifest.revision));
    if (revisions.some(doc => ["awaiting_approval", "failed", "indexing"].includes(doc.status))) {
      throw new KnowledgeError("conflict", "This filename already has an unfinished upload for this equipment. Select Index / Retry index, or revoke it in Details before uploading a replacement.", 409);
    }
    const previous = revisions[0];
    const governing = revisions.find(doc => doc.status === "ready");
    return this.ingest(identity, {
      documentId, revision: String(previous ? Number(previous.manifest.revision) + 1 : 1),
      title: name.replace(/\.pdf$/i, ""), tenant: identity.tenant, site: identity.site,
      assets: [asset], model: model.model, groups, effectiveAt: Date.now(),
      ...(governing ? { supersedes: governing.manifest.revision } : {}),
      language: "und", source: name,
    }, bytes, refreshIdentity);
  }

  async indexDocument(identity: PlantIdentity, id: string, refreshIdentity?: RefreshPlantIdentity): Promise<StoredDocument> {
    this.engineer(identity);
    const doc = await this.get(await this.refresh(identity, refreshIdentity), id);
    if (doc.status === "ready") return doc;
    return this.decide(identity, id, doc.checksum, "approved",
      "Engineer explicitly authorized publication with Index; extracted-text review was not asserted.", { refreshIdentity });
  }

  async ingest(identity: PlantIdentity, input: unknown, bytes: Buffer, refreshIdentity?: RefreshPlantIdentity): Promise<StoredDocument> {
    this.engineer(identity);
    await this.refresh(identity, refreshIdentity);
    const manifest = parseManifest(input);
    if (manifest.tenant !== identity.tenant || manifest.site !== identity.site || !manifest.assets.every((a) => identity.assets.includes(a))
        || !manifest.groups.every((g) => identity.groups.includes(g))) {
      throw new KnowledgeError("forbidden", "Manifest exceeds the engineer's assigned plant, equipment or groups.", 403);
    }
    for (const asset of manifest.assets) {
      const row = await this.repository.model(identity, asset);
      if (!row || row.model !== manifest.model) throw new KnowledgeError("invalid_request", "Register the applicable asset/model before uploading.");
    }
    if ((await this.repository.documents(identity)).some(row => {
      const existing = JSON.parse(row.manifest) as Manifest;
      return existing.documentId === manifest.documentId && existing.revision === manifest.revision;
    })) {
      throw new KnowledgeError("conflict", "This immutable document revision already exists.", 409);
    }
    const pages = await extractPdf(bytes);
    if (manifest.language === "und") manifest.language = detectDocumentLanguage(pages.map(page => page.text).join("\n"));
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
    await this.refresh(identity, refreshIdentity);
    const reference = await this.originals?.put(document.id, bytes);
    await this.refresh(identity, refreshIdentity);
    const inserted = await this.repository.insert(document.id, manifest, document.checksum, chunks,
      reference ? Buffer.alloc(0) : bytes, reference ? JSON.stringify(reference) : null);
    if (!inserted.changes) throw new KnowledgeError("conflict", "This immutable document revision was concurrently uploaded.", 409);
    await this.audit.log(document.id, "knowledge_ingested", { subject: identity.subject, checksum: document.checksum, pages: pages.length });
    await this.refresh(identity, refreshIdentity);
    return document;
  }

  private async documents(identity: PlantIdentity): Promise<StoredDocument[]> {
    const rows = await this.repository.documents(identity);
    return rows.map((r) => ({
      id: String(r.id), manifest: JSON.parse(String(r.manifest)) as Manifest, checksum: String(r.checksum),
      status: String(r.status) as StoredDocument["status"], chunks: JSON.parse(String(r.chunks)) as Chunk[],
      files: JSON.parse(String(r.files)) as Record<string, string>, error: r.error === null ? null : String(r.error),
    }));
  }

  private authorised(doc: StoredDocument, identity: PlantIdentity): boolean {
    return doc.manifest.assets.every((a) => identity.assets.includes(a)) && doc.manifest.groups.some((g) => identity.groups.includes(g));
  }

  async get(identity: PlantIdentity, id: string): Promise<StoredDocument> {
    const doc = (await this.documents(identity)).find((d) => d.id === id && this.authorised(d, identity));
    if (!doc) throw new KnowledgeError("not_found", "Document not found.", 404);
    return doc;
  }

  /** Registered manufacturer models for the caller's assigned equipment, so upload forms need not ask again. */
  async assetModels(identity: PlantIdentity): Promise<Record<string, string>> {
    if (identity.role !== "engineer") return {};
    const models: Record<string, string> = {};
    for (const asset of identity.assets) {
      const row = await this.repository.model(identity, asset);
      if (row) models[asset] = row.model;
    }
    return models;
  }

  async list(identity: PlantIdentity): Promise<{ document_id: string; manifest: Manifest; checksum: string;
    status: StoredDocument["status"]; error: string | null; pages: number }[]> {
    this.engineer(identity);
    return (await this.documents(identity)).filter(doc => this.authorised(doc, identity)).map(doc => ({
      document_id: doc.id, manifest: doc.manifest, checksum: doc.checksum, status: doc.status, error: doc.error,
      pages: new Set(doc.chunks.map(chunk => chunk.page)).size,
    }));
  }

  private eligible(doc: StoredDocument, identity: PlantIdentity, asset?: string): boolean {
    const now = Date.now();
    return doc.status === "ready" && this.authorised(doc, identity) && doc.manifest.effectiveAt <= now
      && (doc.manifest.expiresAt === undefined || doc.manifest.expiresAt > now) && (!asset || doc.manifest.assets.includes(asset));
  }

  async reviewEvidence(identity: PlantIdentity, asset: string, pins: ReviewQualification["documents"]): Promise<{ model: string; evidence: ReviewEvidence[] }> {
    this.engineer(identity);
    if (!identity.assets.includes(asset)) throw new KnowledgeError("forbidden", "Equipment is outside this plant.", 403);
    const model = await this.repository.model(identity, asset);
    const eligible = (await this.documents(identity)).filter(doc => this.eligible(doc, identity, asset) && doc.manifest.model === model?.model);
    if (!model || hasConcurrentVersions(eligible)) throw new KnowledgeError("enterprise_source_conflict", "Review requires one governing applicable revision per document.", 409);
    const evidence: ReviewEvidence[] = [];
    for (const pin of pins) {
      const doc = eligible.find(doc => doc.id === pin.id && doc.manifest.documentId === pin.documentId
        && doc.manifest.revision === pin.revision && doc.checksum === pin.sha256);
      if (!doc) throw new KnowledgeError("enterprise_transfer_not_approved", "An exact pinned source is missing, unapproved or no longer applicable.", 403);
      for (const chunk of doc.chunks) evidence.push({ id: chunk.id, kind: "approved_document",
        documentId: doc.manifest.documentId, revision: doc.manifest.revision, sha256: doc.checksum,
        chunkId: chunk.id, page: chunk.page, model: model.model, quote: chunk.text });
    }
    if (!evidence.length || evidence.length > 16 || evidence.reduce((size, item) => size + item.quote.length, 0) > 24000
      || new Set(evidence.map(item => item.id)).size !== evidence.length) {
      throw new KnowledgeError("enterprise_source_limit", "Review requires 1-16 exact source chunks, totalling at most 24000 characters.", 409);
    }
    return { model: model.model, evidence };
  }

  decide(identity: PlantIdentity, id: string, checksum: string, decision: string, reason: string,
    options?: { refreshIdentity?: RefreshPlantIdentity }): Promise<StoredDocument> {
    if (this.closing) return Promise.reject(new KnowledgeError("retrieval_unavailable", "Knowledge indexing is shutting down.", 503));
    const work = this.decideDocument(identity, id, checksum, decision, reason, options);
    this.decisions.add(work);
    void work.then(() => this.decisions.delete(work), () => this.decisions.delete(work));
    return work;
  }

  private async decideDocument(identity: PlantIdentity, id: string, checksum: string, decision: string, reason: string,
    options?: { refreshIdentity?: RefreshPlantIdentity }): Promise<StoredDocument> {
    this.engineer(identity);
    await this.refresh(identity, options?.refreshIdentity);
    if (!reason.trim()) throw new KnowledgeError("invalid_request", "A decision reason is required.");
    const doc = await this.get(identity, id);
    if (checksum !== doc.checksum) throw new KnowledgeError("conflict", "Checksum changed; review the exact extracted revision.", 409);
    if (decision === "rejected" || decision === "revoked") {
      if (doc.status === "indexing") throw new KnowledgeError("conflict", "Indexing is in progress; retry the decision after it finishes.", 409);
      await this.refresh(identity, options?.refreshIdentity);
      await this.repository.decision(id, doc.status, decision);
    } else if (decision === "approved" || decision === "reindex") {
      if (decision === "reindex" ? !["ready", "failed", "indexing"].includes(doc.status)
        : !["awaiting_approval", "failed", "indexing"].includes(doc.status)) {
        throw new KnowledgeError("conflict", "Revision is not eligible for this indexing decision.", 409);
      }
      if (doc.manifest.supersedes && doc.manifest.effectiveAt > Date.now()) {
        throw new KnowledgeError("conflict", "Approve a replacing revision when its effective date is reached.", 409);
      }
      const files = decision === "reindex" ? {} : { ...doc.files };
      const leaseMs = Math.max(this.timeoutMs * 3, 45_000);
      if (this.closing) throw new KnowledgeError("retrieval_unavailable", "Knowledge indexing is shutting down.", 503);
      await this.refresh(identity, options?.refreshIdentity);
      if (this.closing) throw new KnowledgeError("retrieval_unavailable", "Knowledge indexing is shutting down.", 503);
      const claim = await this.repository.claim(id, doc.status, files, leaseMs);
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMs)]);
      const work = (async () => {
        let published = false;
        try {
          if (this.closing) controller.abort();
          await this.refresh(identity, options?.refreshIdentity);
          signal.throwIfAborted();
          for (const chunk of doc.chunks) {
            await this.refresh(identity, options?.refreshIdentity);
            signal.throwIfAborted();
            if (!files[chunk.id]) {
              await this.repository.checkpoint(claim, files, leaseMs);
              await this.refresh(identity, options?.refreshIdentity);
              signal.throwIfAborted();
              files[chunk.id] = await bounded(this.provider.upload(chunk, signal, decision === "reindex", claim), signal);
              await this.refresh(identity, options?.refreshIdentity);
              if (!files[chunk.id]) throw new KnowledgeError("retrieval_unavailable", "Provider omitted the indexed file ID.", 503);
              await this.repository.checkpoint(claim, files, leaseMs);
            }
          }
          signal.throwIfAborted();
          const current = await this.refresh(identity, options?.refreshIdentity);
          signal.throwIfAborted();
          await this.repository.publish(claim, current, doc.manifest);
          published = true;
          await this.refresh(identity, options?.refreshIdentity);
          await this.audit.log(id, "knowledge_decision", { decision, reason, subject: identity.subject });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (published) {
            await this.repository.decision(id, "ready", "revoked").catch(error => {
              if (!(error instanceof KnowledgeError) || error.code !== "conflict") throw error;
            });
          }
          await this.repository.fail(claim, message);
          await this.audit.log(id, "knowledge_index_failed", { message });
          throw e instanceof KnowledgeError ? e : new KnowledgeError("retrieval_unavailable", message, 503);
        }
      })();
      this.indexing.set(work, controller);
      // Observe settlement immediately while shutdown may be draining this request.
      void work.then(() => this.indexing.delete(work), () => this.indexing.delete(work));
      await work;
      return this.get(await this.refresh(identity, options?.refreshIdentity), id);
    } else throw new KnowledgeError("invalid_request", "Unknown document decision.");
    await this.audit.log(id, "knowledge_decision", { decision, reason, subject: identity.subject });
    return this.get(await this.refresh(identity, options?.refreshIdentity), id);
  }

  async source(identity: PlantIdentity, chunkId: string): Promise<Citation> {
    const doc = (await this.documents(identity)).find((d) => this.eligible(d, identity) && d.chunks.some((c) => c.id === chunkId));
    const chunk = doc?.chunks.find((c) => c.id === chunkId);
    if (!doc || !chunk) throw new KnowledgeError("not_found", "Source not found.", 404);
    return this.citation(doc, chunk, chunk.text);
  }

  async pdf(identity: PlantIdentity, chunkId: string, refreshIdentity?: RefreshPlantIdentity): Promise<Buffer> {
    await this.refresh(identity, refreshIdentity);
    const citation = await this.source(identity, chunkId);
    const row = await this.repository.original(await this.refresh(identity, refreshIdentity), citation.document_id, citation.revision);
    if (!row) throw new KnowledgeError("not_found", "Source not found.", 404);
    let bytes: Buffer;
    if (row.original_ref) {
      if (!this.originals) throw new KnowledgeError("original_unavailable", "Private original storage is not configured.", 503);
      await this.refresh(identity, refreshIdentity);
      await this.source(identity, chunkId);
      bytes = await this.originals.get(JSON.parse(row.original_ref) as OriginalReference);
    } else bytes = Buffer.from(row.original);
    await this.source(await this.refresh(identity, refreshIdentity), chunkId);
    return bytes;
  }

  private citation(doc: StoredDocument, chunk: Chunk, quote: string): Citation {
    return { chunk_id: chunk.id, document_id: doc.manifest.documentId, revision: doc.manifest.revision, title: doc.manifest.title,
      page_start: chunk.page, page_end: chunk.page, source: doc.manifest.source,
      source_ref: `/api/v1/knowledge/pdfs/${chunk.id}#page=${chunk.page}`, quote };
  }

  /**
   * Starts the slow question translation for a lookup the caller will make shortly (for example the document check at
   * the end of a fault discussion), so the worker does not wait for it. Only the search wording is prepared: the later
   * `ask` still re-checks authority, retrieves, selects and cites from current documents. Failures are silent and the
   * later `ask` then behaves exactly as without preparation.
   */
  prepareQuestion(identity: PlantIdentity, machine: string, query: string,
    refreshIdentity: () => PlantIdentity | undefined | Promise<PlantIdentity | undefined>, romanizedQuestion = false): void {
    if (!this.queryAssistant || this.closing || !query.trim() || query.length > 2000) return;
    const now = Date.now();
    for (const [key, prepared] of this.preparedAssistance) if (now - prepared.at > PREPARED_ASSISTANCE_TTL_MS) {
      prepared.controller.abort();
      this.preparedAssistance.delete(key);
    }
    const key = JSON.stringify([identityScope(identity), query, romanizedQuestion]);
    if (this.preparedAssistance.has(key)) return;
    if (this.preparedAssistance.size >= PREPARED_ASSISTANCE_LIMIT) {
      const [oldest, prepared] = this.preparedAssistance.entries().next().value!;
      prepared.controller.abort();
      this.preparedAssistance.delete(oldest);
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMs * 2)]);
    const expectedScope = identityScope(identity);
    const result = (async (): Promise<AssistanceResult | undefined> => {
      await this.index.refreshFromStorage(this.store);
      const resolution = this.index.resolve("machine", machine);
      const asset = resolution.status === "resolved" ? resolution.candidates[0]?.id : undefined;
      if (!asset || !identity.assets.includes(asset)) return undefined;
      const row = await this.repository.model(identity, asset);
      const docs = (await this.documents(identity)).filter(d => this.eligible(d, identity, asset) && d.manifest.model === row?.model);
      const english = docs.filter(d => d.manifest.language === "en");
      if (!english.length || hasConcurrentVersions(docs)) return undefined;
      const files = Object.assign({}, ...docs.map(d => d.files)) as Record<string, string>;
      if ((await bounded(this.provider.retrieve(query, files, signal), signal)).length) return undefined;
      return await bounded(this.queryAssistant!.assist(query, signal, async () => {
        signal.throwIfAborted();
        const fresh = await refreshIdentity();
        signal.throwIfAborted();
        if (!fresh || identityScope(fresh) !== expectedScope) throw new QueryAssistanceError("context_changed");
      }, { romanized: romanizedQuestion }), signal);
    })();
    // Observed here; the consuming `ask` receives the rejection itself.
    result.catch(() => undefined);
    this.preparedAssistance.set(key, { at: now, controller, result });
  }

  /** A prepared translation for exactly this scope and question, awaited within the caller's own deadline. */
  private async takePreparedAssistance(identity: PlantIdentity, query: string, romanized: boolean,
    abort: AbortSignal): Promise<AssistanceResult | undefined> {
    const key = JSON.stringify([identityScope(identity), query, romanized]);
    const prepared = this.preparedAssistance.get(key);
    if (!prepared) return undefined;
    this.preparedAssistance.delete(key);
    if (Date.now() - prepared.at > PREPARED_ASSISTANCE_TTL_MS) { prepared.controller.abort(); return undefined; }
    const stop = () => prepared.controller.abort();
    abort.addEventListener("abort", stop, { once: true });
    try { return await bounded(prepared.result, abort); } finally { abort.removeEventListener("abort", stop); }
  }

  async ask(identity: PlantIdentity | undefined, machine: string, query: string, signal?: AbortSignal,
    refreshIdentity?: () => PlantIdentity | undefined | Promise<PlantIdentity | undefined>,
    allowQueryAssistance = true, readPurpose?: "information" | "physical_work", multiple = false,
    romanizedQuestion = false): Promise<KnowledgeResult> {
    const request_id = randomUUID();
    const absent = (reason: "missing" | "insufficient" | "unsupported_safety" | "unknown_machine", say: string): Extract<KnowledgeResult, { status: "no_evidence" }> =>
      ({ request_id, status: "no_evidence", reason, say, evidence: [], escalate: reason === "unsupported_safety" });
    let result: KnowledgeResult;
    let retrieval: RetrievalAssistance | undefined;
    let assistanceStarted = false;
    try {
      if (!identity) throw new KnowledgeError("missing_context", "A local plant context is required for document questions.", 403);
      if (!query.trim() || query.length > 2000 || !machine.trim() || machine.length > 500) throw new KnowledgeError("invalid_request", "Provide a machine and a question.");
      await this.index.refreshFromStorage(this.store);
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
      } else if (readPurpose === "physical_work" || readPurpose === undefined && dangerous(query)) {
        result = absent("unsupported_safety", "I cannot provide operational safety or repair instructions. Consult your authorised engineer.");
      } else {
        const asset = candidates[0].id;
        const row = await this.repository.model(identity, asset);
        const docs = (await this.documents(identity)).filter((d) => this.eligible(d, identity, asset) && d.manifest.model === row?.model);
        if (!docs.length) result = absent("missing", "I have no applicable approved source for that machine.");
        else {
          const concurrentVersions = hasConcurrentVersions(docs);
          const files = Object.assign({}, ...docs.map((d) => d.files)) as Record<string, string>;
          const abort = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs);
          let evidence = await bounded(this.provider.retrieve(withoutMachineName(query, [machine, candidates[0].label]), files, abort), abort);
          let checkAssistanceContext: (() => Promise<void>) | undefined;
          if (this.queryAssistant) {
            retrieval = { mode: "native", status: "not_used", original_question: query,
              reason: concurrentVersions ? "source_conflict" : evidence.length ? "native_match"
                : allowQueryAssistance ? "no_english_sources" : "unverified_question" };
            const englishIds = new Set(docs.filter(d => d.manifest.language === "en").map(d => d.id));
            if (!concurrentVersions && !evidence.length && englishIds.size && allowQueryAssistance) {
              assistanceStarted = true;
              let currentFiles: Record<string, string> = {};
              const expectedScope = identityScope(identity);
              checkAssistanceContext = async () => {
                abort.throwIfAborted();
                const fresh = await refreshIdentity?.();
                abort.throwIfAborted();
                if (!fresh || identityScope(fresh) !== expectedScope) throw new QueryAssistanceError("context_changed");
                const currentModel = await this.repository.model(fresh, asset);
                const currentDocs = (await this.documents(fresh)).filter(d => this.eligible(d, fresh, asset) && d.manifest.model === row?.model);
                const applicable = currentDocs.filter(d => englishIds.has(d.id) && d.manifest.language === "en");
                if (currentModel?.model !== row?.model || hasConcurrentVersions(currentDocs) || !applicable.length || evidence.some(candidate =>
                  !applicable.some(doc => doc.chunks.some(chunk => chunk.id === candidate.chunkId
                    && normal(chunk.text).includes(normal(candidate.quote)))))) throw new QueryAssistanceError("context_changed");
                currentFiles = Object.assign({}, ...applicable.map(d => d.files)) as Record<string, string>;
                abort.throwIfAborted();
              };
              const prepared = await this.takePreparedAssistance(identity, query, romanizedQuestion, abort);
              const assisted = prepared ?? await bounded(this.queryAssistant.assist(query, abort, checkAssistanceContext,
                { romanized: romanizedQuestion }), abort);
              await bounded(checkAssistanceContext(), abort);
              if (assisted.status === "ready") {
                retrieval = { mode: "assisted", status: "used", original_question: query, search_question: assisted.query };
                evidence = await bounded(this.provider.retrieve(withoutMachineName(assisted.query, [machine, candidates[0].label]), currentFiles, abort), abort);
              } else retrieval.reason = assisted.reason;
            }
          }
          const stillEligible = (await this.documents(identity)).filter((d) => this.eligible(d, identity, asset) && d.manifest.model === row?.model);
          for (const e of evidence) {
            const doc = stillEligible.find((d) => d.chunks.some((c) => c.id === e.chunkId));
            const chunk = doc?.chunks.find((c) => c.id === e.chunkId);
            if (!chunk || !normal(e.quote) || !normal(chunk.text).includes(normal(e.quote))) {
              throw new KnowledgeError("invalid_citation", "Retrieval returned unsupported or no longer eligible context.", 503);
            }
          }
          const selected = evidence.length ? await bounded(this.provider.select(query, evidence, abort, multiple), abort) : { status: "no_evidence" as const, evidence: [] };
          abort.throwIfAborted();
          // Re-read authority after retrieval/selection, so revocation or expiry fails closed.
          const current = (await this.documents(identity)).filter((d) => this.eligible(d, identity, asset) && d.manifest.model === row?.model);
          const citations: Citation[] = [];
          for (const e of selected.evidence) {
            const doc = current.find((d) => d.chunks.some((c) => c.id === e.chunkId));
            const chunk = doc?.chunks.find((c) => c.id === e.chunkId);
            if (!doc || !chunk || !normal(e.quote) || !normal(chunk.text).includes(normal(e.quote))
                || !evidence.some((candidate) => candidate.chunkId === e.chunkId && normal(candidate.quote).includes(normal(e.quote)))) {
              throw new KnowledgeError("invalid_citation", "Retrieved evidence is no longer eligible or the quote is unsupported.", 503);
            }
            if ((readPurpose === "information" ? physicalWorkInstruction : dangerous)(e.quote)) continue;
            citations.push(this.citation(doc, chunk, normal(e.quote)));
          }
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
          if (checkAssistanceContext) await bounded(checkAssistanceContext(), abort);
        }
      }
    } catch (e) {
      if (signal?.aborted) {
        await this.audit.log(request_id, "knowledge_cancelled", { subject: identity?.subject, tenant: identity?.tenant });
        throw e;
      }
      const assistanceError = e instanceof QueryAssistanceError;
      if (retrieval && assistanceStarted) retrieval = { mode: "native", status: "failed", original_question: query,
        reason: assistanceError ? e.reason : "unavailable" };
      const code = assistanceError ? `query_assistance_${e.reason}`
        : e instanceof KnowledgeError ? e.code : assistanceStarted ? "query_assistance_unavailable" : "retrieval_unavailable";
      const message = assistanceError || assistanceStarted && !(e instanceof KnowledgeError)
        ? "Question retrieval assistance could not be completed safely." : e instanceof Error ? e.message : String(e);
      result = { request_id, status: "error", say: "Plant knowledge is unavailable. No document answer was produced.", code, message, retryable: !(e instanceof KnowledgeError && e.httpStatus < 500) };
    }
    if (retrieval) result = { ...result, retrieval };
    await this.audit.log(request_id, "knowledge_result", { status: result.status, subject: identity?.subject, tenant: identity?.tenant,
      ...(result.status === "error" ? { code: result.code, message: result.message } : {}) });
    return result;
  }
}
