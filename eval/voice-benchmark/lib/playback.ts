import { execFile } from "node:child_process";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pcmToWav, OUTPUT_SAMPLE_RATE } from "./transcribe.js";

/** Real macOS output drain for synthetic readbacks; never opens a microphone or changes device settings. */
export async function drainReadback(pcm: Buffer, signal?: AbortSignal): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Readback playback not drained: afplay requires macOS.");
  if (!pcm.length || pcm.length % 2 || pcm.length > OUTPUT_SAMPLE_RATE * 2 * 30)
    throw new Error("Readback playback not drained: supply aligned audio between 1 sample and 30 seconds.");
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "chaukas-readback-"));
  const file = join(directory, "readback.wav");
  let written = false;
  try {
    await writeFile(file, pcmToWav(pcm, OUTPUT_SAMPLE_RATE));
    written = true;
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/afplay", [file], { timeout: 35_000, signal, killSignal: "SIGKILL" }, error => {
        if (error) reject(new Error(`Readback playback not drained: ${error.message}`, { cause: error }));
        else resolve();
      });
    });
    signal?.throwIfAborted();
  } finally {
    if (written) await unlink(file);
    await rmdir(directory);
  }
}
