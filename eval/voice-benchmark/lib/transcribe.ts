/**
 * Transcribes the reply audio a target actually delivered, so scoring reflects what the worker heard rather than
 * a caption or a raw model transcript that may include suppressed attempts. Uses the judge's model family, never
 * the model under test.
 */
import type { GoogleGenAI } from "@google/genai";

export interface SpeechTranscriber {
  readonly model: string;
  /** Verbatim transcript of mono PCM16LE audio; "" for no audio or no speech. */
  transcribe(pcm: Buffer, sampleRate: number): Promise<string>;
}

/** Output audio from the contract is 24 kHz mono PCM16LE. */
export const OUTPUT_SAMPLE_RATE = 24_000;

/** Below this much audio (50 ms) there is nothing a worker could have understood; skip the model call. */
const MIN_AUDIO_MS = 50;

/** Wraps raw mono PCM16LE in a 44-byte RIFF/WAVE header. */
export function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const INSTRUCTION = `Transcribe this audio verbatim. It is a voice assistant speaking Hindi, Hinglish or English to a factory worker.
Write Hindi in Devanagari and English in Latin script, exactly as spoken; do not translate, summarise or correct.
Return only the transcript. If there is no intelligible speech, return an empty string.`;

export class GeminiTranscriber implements SpeechTranscriber {
  constructor(private readonly client: GoogleGenAI, readonly model: string, private readonly attempts = 3, private readonly timeoutMs = 60_000) {}

  async transcribe(pcm: Buffer, sampleRate: number): Promise<string> {
    if ((pcm.length / 2 / sampleRate) * 1000 < MIN_AUDIO_MS) return "";
    const data = pcmToWav(pcm, sampleRate).toString("base64");
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        const response = await this.client.models.generateContent({
          model: this.model,
          contents: [{ role: "user", parts: [{ text: INSTRUCTION }, { inlineData: { mimeType: "audio/wav", data } }] }],
          config: { temperature: 0, abortSignal: AbortSignal.timeout(this.timeoutMs) },
        });
        return (response.text ?? "").trim();
      } catch (error) {
        lastError = error;
        if (attempt < this.attempts) await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`spoken transcription failed: ${message}`);
  }
}
