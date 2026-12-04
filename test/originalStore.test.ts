import { createHash } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
import { GcsOriginalStore } from "../src/originalStore.js";

const fake = vi.hoisted(() => ({
  save: vi.fn(), metadata: vi.fn(), download: vi.fn(), file: vi.fn(), bucket: vi.fn(),
}));
vi.mock("@google-cloud/storage", () => ({
  Storage: class {
    bucket = fake.bucket;
  },
}));
beforeEach(() => {
  vi.resetAllMocks();
  fake.bucket.mockReturnValue({ file: fake.file });
  fake.file.mockReturnValue({ save: fake.save, getMetadata: fake.metadata, download: fake.download });
});

test("original uploads are immutable private PDFs and reads pin a verified generation", async () => {
  const bytes = Buffer.from("%PDF-synthetic");
  const checksum = createHash("sha256").update(bytes).digest("hex");
  fake.metadata.mockResolvedValue([{ generation: "123", size: bytes.length }]);
  fake.download.mockResolvedValue([bytes]);
  const store = new GcsOriginalStore("pilot-test-documents", "approved/");
  const reference = await store.put("synthetic-id", bytes);
  expect(reference).toEqual({ key: `approved/synthetic-id/${checksum}.pdf`, generation: "123", checksum, length: bytes.length });
  expect(fake.save).toHaveBeenCalledWith(bytes, expect.objectContaining({
    preconditionOpts: { ifGenerationMatch: 0 },
    metadata: expect.objectContaining({ contentType: "application/pdf", cacheControl: "private, no-store" }),
  }));
  expect(await store.get(reference)).toEqual(bytes);
  expect(fake.file).toHaveBeenLastCalledWith(reference.key, { generation: "123" });
  fake.download.mockResolvedValue([Buffer.alloc(bytes.length)]);
  await expect(store.get(reference)).rejects.toMatchObject({ code: "invalid_original" });
  fake.metadata.mockResolvedValue([{ generation: "124", size: bytes.length }]);
  await expect(store.get(reference)).rejects.toMatchObject({ code: "invalid_original" });
  await expect(store.get({ ...reference, key: "another-prefix/private.pdf" })).rejects.toMatchObject({ code: "invalid_original" });
});

test("object-store failure is explicit and never becomes a local or public fallback", async () => {
  fake.save.mockRejectedValue(new Error("Object storage unavailable"));
  const store = new GcsOriginalStore("pilot-test-documents", "approved/");
  await expect(store.put("synthetic-id", Buffer.from("%PDF-synthetic"))).rejects.toThrow("Object storage unavailable");
  expect(fake.download).not.toHaveBeenCalled();
});
