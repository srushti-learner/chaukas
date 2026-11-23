/**
 * Light energy-based utterance detector on the gateway.
 *
 * Purpose: know when an utterance ENDED so the second listen can start in parallel with Live (speculatively),
 * instead of waiting for Live's tool call. It is deliberately simple. The threshold must be tuned against real
 * plant noise; in loud places a plain energy threshold will misfire, so keep it behind a config flag and compare.
 */
import type { Config } from "./config.js";

export function rms(frame: Buffer): number {
  const n = frame.length >> 1;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = frame.readInt16LE(i * 2) / 32768;
    sum += x * x;
  }
  return Math.sqrt(sum / n);
}

export class UtteranceBuffer {
  private frameBytes: number;
  private frameMs: number;
  private rem: Buffer = Buffer.alloc(0);
  private pre: Buffer[] = [];
  private preMax: number;
  private frames: Buffer[] = [];
  private inSpeech = false;
  private speechMs = 0;
  private silenceMs = 0;
  private maxFrames: number;

  constructor(private cfg: Config, sampleRate = 16000, prerollMs = 200, maxUtteranceS = 15) {
    this.frameMs = cfg.gwVadFrameMs;
    this.frameBytes = Math.floor((sampleRate * cfg.gwVadFrameMs) / 1000) * 2;
    this.preMax = Math.max(1, Math.floor(prerollMs / this.frameMs));
    this.maxFrames = Math.floor((maxUtteranceS * 1000) / this.frameMs);
  }

  /** Feed PCM16 mono audio. Returns the finished utterance (PCM16) when its end is detected. */
  feed(pcm: Buffer): Buffer | null {
    const data = this.rem.length ? Buffer.concat([this.rem, pcm]) : pcm;
    const n = Math.floor(data.length / this.frameBytes);
    this.rem = Buffer.from(data.subarray(n * this.frameBytes));
    let finished: Buffer | null = null;
    for (let i = 0; i < n; i++) {
      const f = data.subarray(i * this.frameBytes, (i + 1) * this.frameBytes);
      const voiced = rms(f) >= this.cfg.gwVadThreshold;
      if (!this.inSpeech) {
        if (voiced) {
          this.inSpeech = true;
          this.frames = [...this.pre, f];
          this.speechMs = this.frameMs;
          this.silenceMs = 0;
        } else {
          this.pre.push(f);
          if (this.pre.length > this.preMax) this.pre.shift();
        }
        continue;
      }
      this.frames.push(f);
      if (voiced) {
        this.speechMs += this.frameMs;
        this.silenceMs = 0;
      } else {
        this.silenceMs += this.frameMs;
      }
      const ended = this.silenceMs >= this.cfg.gwVadEndSilenceMs || this.frames.length >= this.maxFrames;
      if (ended) {
        if (this.speechMs >= this.cfg.gwVadMinSpeechMs) finished = Buffer.concat(this.frames);
        this.inSpeech = false;
        this.frames = [];
        this.pre = [];
      }
    }
    return finished;
  }
}
