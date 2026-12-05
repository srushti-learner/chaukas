/**
 * Prints the local voice demo's audit trail turn by turn.
 *
 *   npm run audit-view                       last 5 turns of the newest trail in .cache/voice-audit/
 *   npm run audit-view -- --last 20          last 20 turns
 *   npm run audit-view -- --turn <turn-id>   one turn
 *   npm run audit-view -- --all --full       every turn, untruncated payloads
 *   npm run audit-view -- --follow           keep printing rows as you speak
 *   npm run audit-view -- path/to/trail.jsonl
 *
 * Reads a local file only: no server, model or network call.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { AUDIT_TRAIL_DIR, formatEntry, formatTimeline, parseAuditTrail } from "./auditTrail.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    last: { type: "string", default: "5" },
    turn: { type: "string" },
    all: { type: "boolean", default: false },
    full: { type: "boolean", default: false },
    follow: { type: "boolean", short: "f", default: false },
  },
});

function newestTrail(): string | undefined {
  if (!existsSync(AUDIT_TRAIL_DIR)) return undefined;
  return readdirSync(AUDIT_TRAIL_DIR).filter(name => name.endsWith(".jsonl"))
    .map(name => path.join(AUDIT_TRAIL_DIR, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

const file = positionals[0] ?? newestTrail();
if (!file || !existsSync(file)) {
  console.error(`No audit trail found${file ? ` at ${file}` : ` in ${AUDIT_TRAIL_DIR}/`}. Start the demo with scripts/voice-local-demo.ts first.`);
  process.exit(1);
}
const last = values.all ? undefined : Number(values.last);
if (last !== undefined && (!Number.isInteger(last) || last < 1)) {
  console.error("--last must be a positive whole number.");
  process.exit(1);
}

let entries = parseAuditTrail(readFileSync(file, "utf8"));
console.log(`Audit trail: ${file}\n`);
console.log(formatTimeline(entries, { last, turn: values.turn, full: values.full }));

if (values.follow) {
  console.log("\nFollowing new rows (Ctrl+C to stop)...");
  let seen = entries.length, lastTurn = entries.at(-1)?.turn_id;
  setInterval(() => {
    entries = parseAuditTrail(readFileSync(file, "utf8"));
    for (const entry of entries.slice(seen)) {
      if (values.turn && entry.turn_id !== values.turn) continue;
      if (entry.turn_id !== lastTurn) console.log(`\n── turn ${entry.turn_id ?? "(no turn)"}`);
      lastTurn = entry.turn_id;
      console.log(formatEntry(entry, undefined, values.full));
    }
    seen = entries.length;
  }, 1000);
}
