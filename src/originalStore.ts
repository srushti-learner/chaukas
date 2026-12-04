import { createHash } from "node:crypto";
import { Storage as GoogleStorage } from "@google-cloud/storage";
import { KnowledgeError } from "./knowledge.js";

export interface OriginalReference {
  key: string;
  generation: string;
  checksum: string;
  length: number;
}

export interface OriginalStore {
  put(id: string, bytes: Buffer): Promise<OriginalReference>;
  get(reference: OriginalReference): Promise<Buffer>;
}

export class GcsOriginalStore implements OriginalStore {
  private readonly bucket;

  constructor(bucket: string, private readonly prefix: string, storage = new GoogleStorage()) {
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)
      || !/^[a-zA-Z0-9][a-zA-Z0-9/_-]*\/$/.test(prefix) || prefix.includes("..")) {
      throw new Error("Configure an explicit private document bucket and safe object prefix ending in /.");
    }
    this.bucket = storage.bucket(bucket);
  }

  async put(id: string, bytes: Buffer): Promise<OriginalReference> {
    if (!/^[a-z0-9-]{1,100}$/i.test(id) || !bytes.length || bytes.length > 10_000_000) {
      throw new KnowledgeError("invalid_pdf", "Invalid immutable original document.");
    }
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const key = `${this.prefix}${id}/${checksum}.pdf`;
    const file = this.bucket.file(key);
    await file.save(bytes, {
      resumable: false, validation: "crc32c",
      preconditionOpts: { ifGenerationMatch: 0 },
      metadata: { contentType: "application/pdf", cacheControl: "private, no-store", metadata: { sha256: checksum } },
    });
    const [metadata] = await file.getMetadata();
    if (!metadata.generation) throw new Error("Object creation returned no immutable generation.");
    return { key, generation: String(metadata.generation), checksum, length: bytes.length };
  }

  async get(reference: OriginalReference): Promise<Buffer> {
    if (!reference.key.startsWith(this.prefix) || reference.key.includes("..")
      || !/^[1-9]\d*$/.test(reference.generation) || !/^[a-f0-9]{64}$/.test(reference.checksum)
      || !Number.isSafeInteger(reference.length) || reference.length < 1 || reference.length > 10_000_000) {
      throw new KnowledgeError("invalid_original", "Stored original reference is invalid.", 503);
    }
    const file = this.bucket.file(reference.key, { generation: reference.generation });
    const [metadata] = await file.getMetadata();
    if (Number(metadata.size) !== reference.length || String(metadata.generation) !== reference.generation) {
      throw new KnowledgeError("invalid_original", "Stored original metadata changed.", 503);
    }
    const [bytes] = await file.download({ validation: "crc32c" });
    if (bytes.length !== reference.length || createHash("sha256").update(bytes).digest("hex") !== reference.checksum) {
      throw new KnowledgeError("invalid_original", "Stored original checksum changed.", 503);
    }
    return bytes;
  }
}
