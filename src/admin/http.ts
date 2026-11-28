/** Small JSON-over-HTTP helpers and the one error type the admin API turns into a response. */
import type http from "node:http";

/** A failure the caller can act on. `code` and `message` go to the client, with `httpStatus`. */
export class AdminError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus = 400) {
    super(message);
    this.name = "AdminError";
  }
}

/** Send a JSON response. */
export function json(res: http.ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

/** Read and parse a JSON request body. Rejects bodies over 1 MB. */
export async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as string);
    size += b.length;
    if (size > 1_000_000) throw new Error("body too large");
    chunks.push(b);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Read a JSON object body, or throw a 400. */
export async function readObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = await readJson(req); } catch { throw new AdminError("invalid_request", "Expected a JSON object."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AdminError("invalid_request", "Expected a JSON object.");
  return body as Record<string, unknown>;
}

/** A positive integer path id. Anything else is a missing record, not a bad request. */
export function parseId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new AdminError("not_found", "No such record.", 404);
  return id;
}

/** Free text an engineer attaches to a decision: required for approvals, optional for ticket notes. */
export function decisionText(value: unknown, required: boolean): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || (required && !value.trim()) || value.length > 2000) {
    throw new AdminError("invalid_request", required ? "Supply a reason (up to 2000 characters)." : "A note is up to 2000 characters.");
  }
  return value.trim();
}

/** Validate a `?status=` list filter against the allowed values, falling back to the default. */
export function statusFilter<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  const status = (value ?? fallback) as T;
  if (!allowed.includes(status)) throw new AdminError("invalid_request", `status is ${allowed.slice(0, -1).join(", ")} or ${allowed.at(-1)}.`);
  return status;
}
