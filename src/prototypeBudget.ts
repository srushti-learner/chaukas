import { Storage } from "@google-cloud/storage";

export interface PrototypeBudget { reserve(): Promise<void> }

export class PrototypeLimit extends Error {}

export class GcsPrototypeBudget implements PrototypeBudget {
  private readonly bucket;
  constructor(bucket: string, private readonly campaign: string, storage = new Storage()) {
    if (!/^[a-z0-9][a-z0-9-]{2,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9-]{1,60}$/.test(campaign)) {
      throw new Error("An explicit private prototype quota bucket and campaign are required.");
    }
    this.bucket = storage.bucket(bucket);
  }
  async reserve(): Promise<void> {
    for (let slot = 1; slot <= 10; slot++) {
      try {
        await this.bucket.file(`${this.campaign}/connection-${slot}.json`).save(
          JSON.stringify({ startedAt: new Date().toISOString(), maximumSeconds: 180 }), {
            resumable: false, validation: "crc32c", preconditionOpts: { ifGenerationMatch: 0 },
            metadata: { contentType: "application/json", cacheControl: "private, no-store" },
          });
        return;
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === 412)) throw error;
      }
    }
    throw new PrototypeLimit("The test voice allowance has been used. Ask the operator to renew it.");
  }
}
