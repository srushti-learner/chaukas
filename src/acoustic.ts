export interface AcousticEvidence {
  durationMs: number; energeticMs: number; rms: number; clippedFraction: number; usable: boolean;
}

/** Conservative vetoes, not a speech/noise classifier or a speaker-authentication score. */
export function acousticEvidence(pcm: Buffer): AcousticEvidence {
  const samples = Math.floor(pcm.length / 2);
  let energy = 0, clipped = 0;
  for (let i = 0; i < samples; i++) {
    const value = pcm.readInt16LE(i * 2);
    energy += value * value;
    if (Math.abs(value) >= 32000) clipped++;
  }
  let energeticSamples = 0;
  for (let start = 0; start < samples; start += 320) {
    const end = Math.min(start + 320, samples);
    let frameEnergy = 0;
    for (let i = start; i < end; i++) frameEnergy += pcm.readInt16LE(i * 2) ** 2;
    if (Math.sqrt(frameEnergy / (end - start)) >= 150) energeticSamples += end - start;
  }

  const durationMs = samples / 16, energeticMs = energeticSamples / 16, rms = samples ? Math.sqrt(energy / samples) : 0;
  const clippedFraction = samples ? clipped / samples : 0;
  return { durationMs, energeticMs, rms, clippedFraction,
    usable: durationMs >= 300 && energeticMs >= 300 && rms >= 150 && clippedFraction < 0.1 };
}

export function seededNoise(pcm: Buffer, snrDb: number, seed = 42): Buffer {
  if (!pcm.length || pcm.length % 2 || !Number.isFinite(snrDb)) throw new Error("Expected nonempty PCM16 and finite SNR.");
  const noise = new Float64Array(pcm.length / 2);
  let state = seed >>> 0, energy = 0;
  for (let i = 0; i < noise.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    noise[i] = state / 0x100000000 * 2 - 1;
    energy += noise[i] ** 2;
  }
  const scale = acousticEvidence(pcm).rms / (10 ** (snrDb / 20) * Math.sqrt(energy / noise.length));
  const out = Buffer.from(pcm);
  for (let i = 0; i < noise.length; i++) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i * 2) + noise[i] * scale))), i * 2);
  }
  return out;
}

export function pcmFromWav(wav: Buffer): Buffer {
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Expected PCM WAV.");
  let verified = false;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4), start = offset + 8;
    if (start + size > wav.length) throw new Error("Truncated WAV.");
    const type = wav.toString("ascii", offset, offset + 4);
    if (type === "fmt ") verified = size >= 16 && wav.readUInt16LE(start) === 1
      && wav.readUInt16LE(start + 2) === 1 && wav.readUInt32LE(start + 4) === 16000 && wav.readUInt16LE(start + 14) === 16;
    if (type === "data") {
      if (!verified || size % 2) throw new Error("Expected 16 kHz PCM16 mono.");
      return wav.subarray(start, start + size);
    }
    offset = start + size + size % 2;
  }
  throw new Error("WAV contains no PCM.");
}
