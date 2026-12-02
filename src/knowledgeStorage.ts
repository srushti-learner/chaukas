import { randomUUID } from "node:crypto";
import type { Storage, Statement } from "./storage.js";
import { bumpStorageVersion } from "./storage.js";
import { KnowledgeError, type PlantIdentity, type Manifest, type Chunk } from "./knowledge.js";

export interface DocumentRow {
  id: string; manifest: string; checksum: string; status: string; chunks: string; files: string; error: string | null;
}
export interface IndexClaim { owner: string; fence: number; documentId: string }
const clock: Statement = {
  sqlite: "SELECT (julianday('now')-2440587.5)*86400000 AS now",
  postgres: "SELECT EXTRACT(EPOCH FROM clock_timestamp())*1000 AS now",
};

export class KnowledgeRepository {
  constructor(readonly db: Storage) {}

  asset(asset: string) {
    return this.db.get({ sqlite: "SELECT id FROM machines WHERE id=?", postgres: "SELECT id FROM machines WHERE id=$1" }, [asset]);
  }
  model(identity: PlantIdentity, asset: string) {
    return this.db.get<{ model: string }>({
      sqlite: "SELECT model FROM knowledge_assets WHERE tenant=? AND site=? AND asset=?",
      postgres: "SELECT model FROM knowledge_assets WHERE tenant=$1 AND site=$2 AND asset=$3",
    }, [identity.tenant, identity.site, asset]);
  }
  async register(identity: PlantIdentity, asset: string, model: string, definition?: { name: string; line: string }) {
    await this.db.transaction(async tx => {
      if (definition) {
        await tx.run({
          sqlite: "INSERT INTO machines(id,name,line) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING",
          postgres: "INSERT INTO machines(id,name,line) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",
        }, [asset, definition.name, definition.line]);
        await bumpStorageVersion(tx);
      }
      await tx.run({
        sqlite: "INSERT INTO knowledge_assets VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        postgres: "INSERT INTO knowledge_assets VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      }, [identity.tenant, identity.site, asset, model]);
      const saved = await new KnowledgeRepository(tx).model(identity, asset);
      if (saved?.model !== model) throw new KnowledgeError("conflict", "Asset model changed concurrently.", 409);
    });
  }
  documents(identity: PlantIdentity) {
    return this.db.all<DocumentRow>({
      sqlite: "SELECT id,manifest,checksum,status,chunks,files,error FROM knowledge_documents WHERE tenant=? AND site=?",
      postgres: "SELECT id,manifest,checksum,status,chunks,files,error FROM knowledge_documents WHERE tenant=$1 AND site=$2",
    }, [identity.tenant, identity.site]);
  }
  async insert(id: string, manifest: Manifest, checksum: string, chunks: Chunk[], original: Buffer, originalRef: string | null) {
    return this.db.run({
      sqlite: "INSERT INTO knowledge_documents(id,tenant,site,document_id,revision,manifest,checksum,status,chunks,original,original_ref) VALUES(?,?,?,?,?,?,?,'awaiting_approval',?,?,?) ON CONFLICT DO NOTHING",
      postgres: "INSERT INTO knowledge_documents(id,tenant,site,document_id,revision,manifest,checksum,status,chunks,original,original_ref) VALUES($1,$2,$3,$4,$5,$6,$7,'awaiting_approval',$8,$9,$10) ON CONFLICT DO NOTHING",
    }, [id, manifest.tenant, manifest.site, manifest.documentId, manifest.revision, JSON.stringify(manifest), checksum,
      JSON.stringify(chunks), original, originalRef]);
  }
  original(identity: PlantIdentity, documentId: string, revision: string) {
    return this.db.get<{ original: Uint8Array; original_ref: string | null }>({
      sqlite: "SELECT original,original_ref FROM knowledge_documents WHERE tenant=? AND site=? AND document_id=? AND revision=?",
      postgres: "SELECT original,original_ref FROM knowledge_documents WHERE tenant=$1 AND site=$2 AND document_id=$3 AND revision=$4",
    }, [identity.tenant, identity.site, documentId, revision]);
  }
  async decision(id: string, expected: string, status: string) {
    const changed = await this.db.run({
      sqlite: "UPDATE knowledge_documents SET status=? WHERE id=? AND status=?",
      postgres: "UPDATE knowledge_documents SET status=$1 WHERE id=$2 AND status=$3",
    }, [status, id, expected]);
    if (!changed.changes) throw new KnowledgeError("conflict", "Concurrent document decision.", 409);
  }
  async claim(id: string, expected: string, files: Record<string, string>, leaseMs: number): Promise<IndexClaim> {
    return this.db.transaction(async tx => {
      const now = Number((await tx.get<{ now: number | string }>(clock))!.now);
      const owner = randomUUID();
      const claimed = await tx.get<{ index_fence: number }>({
        sqlite: "UPDATE knowledge_documents SET status='indexing',error=NULL,files=?,index_owner=?,index_fence=index_fence+1,index_lease_until=? WHERE id=? AND ((status=? AND status<>'indexing') OR (status='indexing' AND index_lease_until<=?)) RETURNING index_fence",
        postgres: "UPDATE knowledge_documents SET status='indexing',error=NULL,files=$1,index_owner=$2,index_fence=index_fence+1,index_lease_until=$3 WHERE id=$4 AND ((status=$5 AND status<>'indexing') OR (status='indexing' AND index_lease_until<=$6)) RETURNING index_fence",
      }, [JSON.stringify(files), owner, now + leaseMs, id, expected, now]);
      if (!claimed) throw new KnowledgeError("conflict", "Document indexing is owned by another request.", 409);
      return { owner, fence: Number(claimed.index_fence), documentId: id };
    });
  }
  async owned(tx: Storage, claim: IndexClaim): Promise<void> {
    const row = await tx.get({
      sqlite: "SELECT id FROM knowledge_documents WHERE id=? AND status='indexing' AND index_owner=? AND index_fence=? AND index_lease_until>(julianday('now')-2440587.5)*86400000",
      postgres: "SELECT id FROM knowledge_documents WHERE id=$1 AND status='indexing' AND index_owner=$2 AND index_fence=$3 AND index_lease_until>EXTRACT(EPOCH FROM clock_timestamp())*1000 FOR UPDATE",
    }, [claim.documentId, claim.owner, claim.fence]);
    if (!row) throw new KnowledgeError("index_claim_lost", "Indexing authority expired or changed; no result was published.", 409);
  }
  async checkpoint(claim: IndexClaim, files: Record<string, string>, leaseMs: number): Promise<void> {
    await this.db.transaction(async tx => {
      await this.owned(tx, claim);
      await tx.run({
        sqlite: "UPDATE knowledge_documents SET files=?,index_lease_until=(julianday('now')-2440587.5)*86400000+? WHERE id=? AND index_owner=? AND index_fence=?",
        postgres: "UPDATE knowledge_documents SET files=$1,index_lease_until=EXTRACT(EPOCH FROM clock_timestamp())*1000+$2 WHERE id=$3 AND index_owner=$4 AND index_fence=$5",
      }, [JSON.stringify(files), leaseMs, claim.documentId, claim.owner, claim.fence]);
    });
  }
  async publish(claim: IndexClaim, identity: PlantIdentity, manifest: Manifest): Promise<void> {
    await this.db.transaction(async tx => {
      await this.owned(tx, claim);
      if (manifest.supersedes) {
        const previous = (await new KnowledgeRepository(tx).documents(identity)).find(row => {
          const value = JSON.parse(row.manifest) as Manifest;
          return value.documentId === manifest.documentId && value.revision === manifest.supersedes
            && value.assets.every(asset => identity.assets.includes(asset)) && value.groups.some(group => identity.groups.includes(group));
        });
        if (!previous) throw new KnowledgeError("conflict", "Superseded revision not found in your scope.", 409);
        const superseded = await tx.run({
          sqlite: "UPDATE knowledge_documents SET status='superseded' WHERE id=? AND status NOT IN('indexing','superseded')",
          postgres: "UPDATE knowledge_documents SET status='superseded' WHERE id=$1 AND status NOT IN('indexing','superseded')",
        }, [previous.id]);
        if (!superseded.changes) throw new KnowledgeError("conflict", "Superseded revision is being indexed or was already replaced.", 409);
      }
      await tx.run({
        sqlite: "UPDATE knowledge_documents SET status='ready',approved_by=?,index_owner=NULL,index_lease_until=0 WHERE id=? AND index_owner=? AND index_fence=?",
        postgres: "UPDATE knowledge_documents SET status='ready',approved_by=$1,index_owner=NULL,index_lease_until=0 WHERE id=$2 AND index_owner=$3 AND index_fence=$4",
      }, [identity.subject, claim.documentId, claim.owner, claim.fence]);
    });
  }
  async fail(claim: IndexClaim, error: string): Promise<void> {
    await this.db.run({
      sqlite: "UPDATE knowledge_documents SET status='failed',error=?,index_owner=NULL,index_lease_until=0 WHERE id=? AND index_owner=? AND index_fence=?",
      postgres: "UPDATE knowledge_documents SET status='failed',error=$1,index_owner=NULL,index_lease_until=0 WHERE id=$2 AND index_owner=$3 AND index_fence=$4",
    }, [error, claim.documentId, claim.owner, claim.fence]);
  }
}
