import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import { asStorage, type Storage } from "./storage.js";
import { KnowledgeRepository, type IndexClaim } from "./knowledgeStorage.js";
import { KnowledgeError, type Chunk, type Evidence, type KnowledgeProvider } from "./knowledge.js";
import { LocalEmbedder, cosine, embeddingModels, modelFingerprint, type Embedder, type EmbeddingModel } from "./localEmbedding.js";

export interface LocalKnowledgeOptions {
  model: EmbeddingModel;
  directory?: string;
}
export function splitExcerpts(text: string): string[] {
  const pieces: string[] = [];
  // A full stop between digits (7.0 bar) is a decimal, not a sentence end.
  for (const sentence of text.match(/(?:[^.!?।]|(?<=\d)\.(?=\d))+[.!?।]?/gu) ?? []) {
    let rest = sentence.trim();
    while (rest.length > 500) {
      const space = rest.lastIndexOf(" ", 500);
      const cut = space >= 250 ? space : 500;
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
  }
  if (!pieces.length) throw new KnowledgeError("invalid_request", "Chunk has no indexable text.");
  return pieces;
}

const HEADING_WORDS = 8;
function isHeading(line: string, next: string | undefined, previous: string | undefined): boolean {
  const words = line.split(/\s+/).filter(Boolean);
  return !!next && words.length > 0 && words.length <= HEADING_WORDS && !/[.!?।:;,]$/u.test(line)
    && !/^[a-z]/.test(next) && (previous === undefined || /[.!?।:]$/u.test(previous));
}

/**
 * Text to embed for each excerpt: the excerpt prefixed with the section heading it falls under,
 * so short lines such as "Weekly: clean intake filter" still match "maintenance" questions.
 * Only the embedding gets this context; stored quotes stay exact source text.
 */
export function excerptSearchTexts(text: string, quotes: string[]): string[] {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const headings: { at: number; title: string }[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const at = text.indexOf(lines[i], offset);
    if (at >= 0) offset = at + lines[i].length;
    const previous = lines.slice(0, i).reverse().find(Boolean);
    const next = lines.slice(i + 1).find(Boolean);
    if (lines[i] && at >= 0 && isHeading(lines[i], next, previous)) headings.push({ at, title: lines[i] });
  }
  let cursor = 0;
  return quotes.map(quote => {
    const at = text.indexOf(quote, cursor);
    if (at >= 0) cursor = at + quote.length;
    const heading = at < 0 ? undefined : headings.filter(h => h.at <= at + quote.length).at(-1);
    return heading && !quote.includes(heading.title) ? `${heading.title}: ${quote}` : quote;
  });
}

export class LocalKnowledgeProvider implements KnowledgeProvider {
  private store: Storage;
  private loading?: Promise<LocalEmbedder>;
  private fingerprint: string;
  private dimensions: number;
  private minimumScore: number;
  constructor(conn: Db | Storage, private options: LocalKnowledgeOptions, private injected?: Embedder) {
    this.store = asStorage(conn);
    this.fingerprint = (injected?.fingerprint ?? modelFingerprint(options.model)) + ":excerpts-v1";
    this.dimensions = injected?.dimensions ?? embeddingModels[options.model].dimensions;
    this.minimumScore = embeddingModels[options.model].minimumScore;
    if (!("dialect" in conn)) conn.exec(`CREATE TABLE IF NOT EXISTS knowledge_local_vectors(
      chunk_id TEXT NOT NULL, fingerprint TEXT NOT NULL, ordinal INTEGER NOT NULL,
      checksum TEXT NOT NULL, quote TEXT NOT NULL, vector BLOB NOT NULL,
      PRIMARY KEY(chunk_id,fingerprint,ordinal));`);
  }

  private handle(chunkId: string): string {
    return `local:${createHash("sha256").update(this.fingerprint).digest("hex")}:${chunkId}`;
  }
  private embedder(): Promise<Embedder> {
    return this.injected ? Promise.resolve(this.injected) : this.loading ??= LocalEmbedder.load(this.options.model, this.options.directory);
  }
  private decode(value: unknown): number[] {
    if (!(value instanceof Uint8Array) || value.length !== this.dimensions * 4) {
      throw new KnowledgeError("index_mismatch", "Stored local vector is invalid; ask an engineer to re-index the reviewed document.", 503);
    }
    const bytes = Buffer.from(value);
    const vector = Array.from({ length: this.dimensions }, (_, i) => bytes.readFloatLE(i * 4));
    cosine(vector, vector);
    return vector;
  }

  async upload(chunk: Chunk, signal: AbortSignal, reindex = false, claim?: IndexClaim): Promise<string> {
    signal.throwIfAborted();
    const checksum = createHash("sha256").update(chunk.text).digest("hex");
    const existing = await this.store.all({
      sqlite: "SELECT checksum,vector FROM knowledge_local_vectors WHERE chunk_id=? AND fingerprint=?",
      postgres: "SELECT checksum,vector FROM knowledge_local_vectors WHERE chunk_id=$1 AND fingerprint=$2",
    }, [chunk.id, this.fingerprint]);
    if (existing.length) {
      if (existing.some((r) => r.checksum !== checksum)) throw new KnowledgeError("index_mismatch", "Immutable local chunk content changed.", 503);
      if (!reindex) {
        for (const row of existing) this.decode(row.vector);
        return this.handle(chunk.id);
      }
    }
    const quotes = splitExcerpts(chunk.text);
    const vectors = await (await this.embedder()).embed(excerptSearchTexts(chunk.text, quotes), "passage", signal);
    signal.throwIfAborted();
    if (vectors.length !== quotes.length) throw new KnowledgeError("invalid_embedding", "Model omitted excerpt vectors.", 503);
    await this.store.transaction(async tx => {
      signal.throwIfAborted();
      if (claim) await new KnowledgeRepository(tx).owned(tx, claim);
      await tx.run({
        sqlite: "DELETE FROM knowledge_local_vectors WHERE chunk_id=? AND fingerprint=?",
        postgres: "DELETE FROM knowledge_local_vectors WHERE chunk_id=$1 AND fingerprint=$2",
      }, [chunk.id, this.fingerprint]);
      for (let i = 0; i < quotes.length; i++) {
        if (vectors[i].length !== this.dimensions) throw new KnowledgeError("invalid_embedding", "Model vector dimensions changed.", 503);
        cosine(vectors[i], vectors[i]);
        const bytes = Buffer.alloc(this.dimensions * 4);
        vectors[i].forEach((v, j) => bytes.writeFloatLE(v, j * 4));
        this.decode(bytes);
        await tx.run({
          sqlite: "INSERT INTO knowledge_local_vectors VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING",
          postgres: "INSERT INTO knowledge_local_vectors VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
        }, [chunk.id, this.fingerprint, i, checksum, quotes[i], bytes]);
      }
    });
    return this.handle(chunk.id);
  }

  async retrieve(query: string, files: Record<string, string>, signal: AbortSignal): Promise<Evidence[]> {
    const ids = Object.keys(files);
    if (!ids.length || ids.length > 100) throw new KnowledgeError("invalid_request", "Local retrieval requires 1-100 authorised chunks.");
    if (ids.some((id) => files[id] !== this.handle(id))) {
      throw new KnowledgeError("index_mismatch", "Document index belongs to another provider/model; ask an engineer to re-index the reviewed document.", 503);
    }
    const [queryVector] = await (await this.embedder()).embed([query], "query", signal);
    if (!queryVector || queryVector.length !== this.dimensions) throw new KnowledgeError("invalid_embedding", "Model omitted the query vector.", 503);
    const ranked: Evidence[] = [];
    // Exact cosine search is sufficient for the bounded prototype; SQL limits the candidate set before scoring.
    for (const id of ids) {
      signal.throwIfAborted();
      const rows = await this.store.all({
        sqlite: "SELECT quote,vector FROM knowledge_local_vectors WHERE chunk_id=? AND fingerprint=? ORDER BY ordinal",
        postgres: "SELECT quote,vector FROM knowledge_local_vectors WHERE chunk_id=$1 AND fingerprint=$2 ORDER BY ordinal",
      }, [id, this.fingerprint]);
      if (!rows.length) throw new KnowledgeError("index_mismatch", "An approved local index is missing; ask an engineer to re-index the reviewed document.", 503);
      for (const row of rows) {
        if (typeof row.quote !== "string" || !row.quote.trim()) throw new KnowledgeError("index_mismatch", "Stored local quote is invalid.", 503);
        ranked.push({ chunkId: id, quote: row.quote, score: cosine(queryVector, this.decode(row.vector)) });
      }
    }
    ranked.sort((a, b) => b.score! - a.score! || a.chunkId.localeCompare(b.chunkId) || a.quote.localeCompare(b.quote));
    return ranked.filter((e) => e.score! >= this.minimumScore).slice(0, 5);
  }

  async select(_query: string, evidence: Evidence[], signal: AbortSignal, multiple = false) {
    signal.throwIfAborted();
    if (evidence.some((e) => typeof e.score !== "number" || !Number.isFinite(e.score))) {
      throw new KnowledgeError("invalid_embedding", "Local selection requires scored evidence.", 503);
    }
    const ranked = [...evidence].sort((a, b) => b.score! - a.score!);
    if (!ranked.length || ranked[0].score! < this.minimumScore) return { status: "no_evidence" as const, evidence: [] };
    if (multiple) {
      const quotes = new Set<string>();
      return { status: "success" as const, evidence: ranked.filter(item => {
        const quote = item.quote.replace(/\s+/g, " ").trim();
        if (item.score! < this.minimumScore || quotes.has(quote)) return false;
        quotes.add(quote);
        return true;
      }).slice(0, 3) };
    }
    const distinct = ranked.find((e) => e.quote.replace(/\s+/g, " ").trim() !== ranked[0].quote.replace(/\s+/g, " ").trim());
    // Near-tied sentences of one passage are related facts (e.g. two weekly tasks), not disagreeing sources.
    if (distinct && ranked[0].score! - distinct.score! < 0.02 && distinct.chunkId === ranked[0].chunkId) {
      return { status: "success" as const, evidence: [ranked[0], distinct] };
    }
    if (distinct && ranked[0].score! - distinct.score! < 0.02) {
      return { status: "conflicting_source" as const, evidence: [ranked[0], distinct] };
    }
    return { status: "success" as const, evidence: [ranked[0]] };
  }

  async close(): Promise<void> { if (this.loading) await (await this.loading).close(); }
}
