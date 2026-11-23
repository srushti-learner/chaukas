import { type Config, defaultConfig } from "../src/config.js";
import { type Db, connect } from "../src/db.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { AliasIndex } from "../src/resolve.js";
import { MockSecondListener, type SecondListener } from "../src/secondListen.js";
import { seed } from "../src/seed.js";

export function freshDb(): Db {
  const c = connect(":memory:");
  seed(c);
  return c;
}

export const silence = (bytes = 3200) => Buffer.alloc(bytes);

/** A Chaukas on a fresh seeded database, plus a session that has one saved utterance. */
export function setup() {
  const conn = freshDb();
  const index = AliasIndex.fromDb(conn);
  const make = (listener?: SecondListener | null, cfg: Partial<Config> = {}) => {
    const sl = listener === undefined ? new MockSecondListener() : listener;
    const c = new Chaukas(defaultConfig(cfg), conn, index, sl);
    const s = new Session();
    s.utterance = { pcm: silence(), task: null };
    return { c, s };
  };
  return { conn, index, make };
}

/** PCM16 mono 16 kHz sine at 220 Hz, amplitude 0..1. */
export function pcm(seconds: number, amp: number): Buffer {
  const n = Math.floor(16000 * seconds);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.trunc(amp * Math.sin((2 * Math.PI * 220 * i) / 16000) * 32767), i * 2);
  return b;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
