/**
 * Replay complete Chaukas sessions with no Gemini key and no microphone.
 *
 * Run:  npm run fake-worker
 *
 * This is the thing to look at before writing any client (an app, the engineer's screens, or the eval
 * harness). It prints, for every step of four sessions:
 *
 *   - what Gemini Live would call, and with what arguments
 *   - exactly what Chaukas sends back to Live (only status, say and instruction cross that wire)
 *   - the order card the browser receives, which is the full detail
 *
 * Everything here runs the real pipeline. Only the listeners are mocked. See docs/PROTOCOL.md.
 */
import { defaultConfig } from "../src/config.js";
import { connect } from "../src/db.js";
import { Chaukas, Session } from "../src/pipeline.js";
import { AliasIndex } from "../src/resolve.js";
import { MockSecondListener, type SecondListener, result } from "../src/secondListen.js";
import { seed } from "../src/seed.js";

type Step =
  | { call: string; args: Record<string, unknown> }
  | { reply: string }
  | { playbackDone: true };

interface Scenario {
  title: string;
  why: string;
  listener: SecondListener | null;
  steps: Step[];
}

const BREAKDOWN = { machine: "press 14", issue: "hydraulic leak", parts: [{ part: "bearing 6205", quantity: 2 }] };

const SCENARIOS: Scenario[] = [
  {
    title: "Both listeners agree",
    why: "The ordinary path. Chaukas reads the order back and a plain confirm is enough.",
    listener: new MockSecondListener(),
    steps: [
      { call: "report_breakdown", args: BREAKDOWN },
      { playbackDone: true },
      { reply: "haan" },
    ],
  },
  {
    title: "The listeners disagree on the machine",
    why: "A 1-to-1 split. Chaukas names both and asks; it never picks the majority, and nothing is written.",
    listener: new MockSecondListener({ fn: () => result({ machineId: "MCH-004", parts: [["BRG-6205", 2]] }) }),
    steps: [{ call: "report_breakdown", args: BREAKDOWN }],
  },
  {
    title: "No second opinion, then a correction",
    why: "With nothing to confirm the hearing, the worker must say the machine number back. A different "
      + "number is treated as a correction, never as a confirm.",
    listener: null,
    steps: [
      { call: "report_breakdown", args: BREAKDOWN },
      { playbackDone: true },
      { reply: "press 4" },
    ],
  },
  {
    title: "A lockout",
    why: "Safety-critical: always active confirmation, and the worker's voice never executes it. It becomes "
      + "an approval request for an engineer, which is the row the Admin API lists.",
    listener: new MockSecondListener(),
    steps: [
      { call: "request_lockout", args: { machine: "press 14" } },
      { playbackDone: true },
      { reply: "haan" },
      { reply: "press fourteen" },
    ],
  },
];

const BAR = "─".repeat(78);
const show = (label: string, value: unknown) => console.log(`    ${label.padEnd(16)} ${JSON.stringify(value)}`);

/** Only these three keys cross the wire to Gemini Live. Everything else stays inside the gateway. */
const toLive = (out: Record<string, unknown>) => {
  const r: Record<string, unknown> = {};
  for (const k of ["status", "say", "instruction"]) if (k in out) r[k] = out[k];
  return r;
};

async function run(s: Scenario, n: number): Promise<void> {
  const conn = connect(":memory:");
  seed(conn);
  const chaukas = new Chaukas(defaultConfig(), conn, AliasIndex.fromDb(conn), s.listener);
  const session = new Session({ user: "raju" });

  console.log(`\n${BAR}\n${n}. ${s.title}\n   ${s.why}\n${BAR}`);

  for (const step of s.steps) {
    if ("playbackDone" in step) {
      chaukas.onPlaybackDone(session);
      console.log("\n  [browser] the read-back finished playing; a confirm can now count");
      continue;
    }
    let out: Record<string, unknown>;
    if ("reply" in step) {
      console.log(`\n  [worker]  "${step.reply}"`);
      console.log("  [live]    user_reply");
      out = await chaukas.handleReply(session, step.reply);
    } else {
      // The gateway hands the second listen every utterance since the last finished request.
      session.addUtterance(Buffer.alloc(16000 * 2 * 2)); // 2 s of (silent) audio
      console.log(`\n  [live]    ${step.call}`);
      show("args", step.args);
      out = await chaukas.propose(session, step.call, step.args);
    }
    show("-> live", toLive(out));
    const extra = Object.fromEntries(Object.entries(out).filter(([k]) =>
      !["status", "say", "instruction", "trace"].includes(k)));
    if (Object.keys(extra).length) show("gateway only", extra);
    const card = chaukas.card(session);
    show("order card", card);
  }

  const rows = conn.prepare("SELECT 'work_order' k, id FROM work_orders UNION ALL SELECT 'part_request', id FROM part_requests"
    + " UNION ALL SELECT 'approval', id FROM approvals").all();
  console.log(`\n  [database] ${rows.length ? JSON.stringify(rows) : "nothing written"}`);
}

for (const [i, s] of SCENARIOS.entries()) await run(s, i + 1);
console.log(`\n${BAR}\nFour sessions, no key, no microphone. Shapes are documented in docs/PROTOCOL.md.\n`);
