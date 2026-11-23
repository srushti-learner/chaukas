/**
 * Read-back text and the fingerprint that binds a spoken confirm to one exact action.
 *
 * The fingerprint is a hash of the canonical action plus the master-data version. If the action changes
 * (correction, interruption) or the data changes before the confirm, the fingerprint no longer matches,
 * so an old "haan" can never approve a different action.
 */
import { createHash } from "node:crypto";
import { type Action, canonical } from "./actions.js";

/** JSON with object keys sorted, so the same action always hashes the same. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function fingerprint(action: Action, dataVersion: string): string {
  return sha256Hex(stableStringify({ a: canonical(action), v: dataVersion })).slice(0, 24);
}

const capitalize = (w: string) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w);

export function readbackText(action: Action, confirmWord = "haan"): string {
  const ask = `${capitalize(confirmWord)}?`;
  const parts = action.parts.map((p) => `${p.partLabel}, quantity ${p.qty}`).join("; ");
  if (action.name === "report_breakdown") {
    let s = `${action.machineLabel}, ${action.issue.trim()}.`;
    if (parts) s += ` ${parts}.`;
    return `${s} ${ask}`;
  }
  if (action.name === "request_part") {
    const where = action.machineId ? `, for ${action.machineLabel}` : "";
    return `${parts}${where}. ${ask}`;
  }
  if (action.name === "request_lockout") {
    return `Lockout request for ${action.machineLabel}. It goes to the engineer for approval. ${ask}`;
  }
  return `${action.name} ${action.machineLabel} ${parts}. ${ask}`.replaceAll("  ", " ");
}
