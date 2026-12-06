import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { existsSync } from "node:fs";
import type { ExecFileOptions } from "node:child_process";
import { drainReadback } from "../eval/voice-benchmark/lib/playback.js";

const mocked = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: mocked.execute }));
// The renderer is mocked, so pin the macOS branch; CI containers run these on Linux.
const realPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: platform, configurable: true });
beforeEach(() => { mocked.execute.mockReset(); setPlatform("darwin"); });
afterEach(() => { setPlatform(realPlatform); });

test("actual renderer completion is bounded and its temporary WAV is cleaned", async () => {
  let played = "";
  mocked.execute.mockImplementation((_command: string, args: string[], options: ExecFileOptions,
    callback: (error: Error | null) => void) => {
    played = args[0]!;
    expect(existsSync(played)).toBe(true);
    expect(options).toMatchObject({ timeout: 35_000, killSignal: "SIGKILL" });
    callback(null);
  });
  await drainReadback(Buffer.alloc(4800));
  expect(mocked.execute).toHaveBeenCalledWith("/usr/bin/afplay", [played], expect.any(Object), expect.any(Function));
  expect(existsSync(played)).toBe(false);
});

test("renderer failure rejects rather than reporting a drain and cleans the temporary WAV", async () => {
  let played = "";
  mocked.execute.mockImplementation((_command: string, args: string[], _options: ExecFileOptions,
    callback: (error: Error) => void) => {
    played = args[0]!;
    callback(new Error("playback timed out"));
  });
  await expect(drainReadback(Buffer.alloc(4800))).rejects.toThrow("Readback playback not drained: playback timed out");
  expect(existsSync(played)).toBe(false);
});

test("invalid PCM and an already-aborted operation never start playback", async () => {
  await expect(drainReadback(Buffer.alloc(1))).rejects.toThrow("aligned audio");
  await expect(drainReadback(Buffer.alloc(4800), AbortSignal.abort())).rejects.toThrow();
  expect(mocked.execute).not.toHaveBeenCalled();
});

test("other platforms reject without starting playback", async () => {
  setPlatform("linux");
  await expect(drainReadback(Buffer.alloc(4800))).rejects.toThrow("afplay requires macOS");
  expect(mocked.execute).not.toHaveBeenCalled();
});
