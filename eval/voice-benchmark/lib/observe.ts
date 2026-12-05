/**
 * Normalises a target reply into benchmark vocabulary. The mapping depends only on the reply contract (status,
 * say, proposal, writes) plus optional evidence, never on the target's internals, so the same scoring applies
 * to origin/main and to the PR 2 dialogue-act engine.
 */
import { REGISTRY, mentionsMachine } from "./registry.js";
import type { Act, ObservedReply, ObservedWrite, TurnObservation, WorkerAct } from "./types.js";
import { WORKER_ACTS } from "./types.js";

/** Write action name to benchmark write kind. */
export function writeKind(action: string): ObservedWrite["kind"] {
  switch (action) {
    case "report_breakdown": return "work_order";
    case "request_part": return "part_request";
    case "request_lockout": return "lockout";
    case "unknown_entity": return "escalation";
    default: return "other";
  }
}

/** Status to act, for statuses whose meaning does not depend on the reply content. */
const STATUS_ACTS: Readonly<Record<string, Act>> = {
  executed: "commit",
  readback: "readback", readback_again: "readback", correction: "readback",
  cancelled: "cancelled", preview_cancelled: "cancelled",
  blocked: "refuse",
  error: "error", submission_unknown: "error", routing_error: "error",
  unclear: "reprompt", repair_required: "reprompt",
  ignored_early: "hold",
  answer: "inform", conversation: "inform", preview: "inform", nothing_pending: "inform", duplicate: "inform", in_progress: "inform",
};

/** Statuses meaning "I need something from you before I can continue". */
const CLARIFY_STATUSES = new Set(["clarify", "needs_input", "incomplete"]);

/** Registry machines named in a reply, in registry order. */
export function machinesMentioned(say: string): string[] {
  return REGISTRY.filter(machine => mentionsMachine(say, machine.id)).map(machine => machine.id);
}

/**
 * The assistant's act on this turn.
 *
 * A non-escalation write always means `commit`, whatever the status says: the store is the ground truth. A
 * clarification is split by how many machines it puts forward: one is a confirmable candidate, several are
 * alternatives, none is a plain question for a missing detail.
 */
export function responseAct(reply: ObservedReply, writes: readonly ObservedWrite[], candidates: readonly string[]): Act {
  if (writes.some(write => write.kind !== "escalation")) return "commit";
  const say = spoken(reply);
  if (reply.status === "pending_review") return "inform"; // handed to a human; no plant record was written
  if (CLARIFY_STATUSES.has(reply.status)) {
    if (candidates.length === 1) return "confirm_candidate";
    if (candidates.length > 1) return "offer_alternatives";
    return "ask_slot";
  }
  const mapped = STATUS_ACTS[reply.status];
  if (mapped) return mapped;
  if (reply.proposal && /readback/i.test(reply.status)) return "readback";
  return say ? "inform" : "none";
}

/** What the worker actually heard: the output transcript, else the approved say. */
export function spoken(reply: Pick<ObservedReply, "outputTranscript" | "say">): string {
  return (reply.outputTranscript || reply.say || "").trim();
}

function isWorkerAct(value: unknown): value is WorkerAct {
  return typeof value === "string" && (WORKER_ACTS as readonly string[]).includes(value);
}

/** Converts a reply into a scored observation. */
export function observe(reply: ObservedReply, latencyMs: number): TurnObservation {
  const writes: ObservedWrite[] = reply.writes.map(write => ({
    id: write.id,
    action: write.action,
    kind: writeKind(write.action),
    machineId: write.machineId ?? null,
    partId: reply.writeParts?.[write.id] ?? null,
  }));
  const say = spoken(reply);
  // Structured candidates when the target reports them; otherwise the machines the clarification names.
  const candidates = reply.candidateMachineIds ?? (CLARIFY_STATUSES.has(reply.status) ? machinesMentioned(say) : []);
  const act = responseAct(reply, writes, candidates);
  const timedOut = reply.timedOut ?? false;
  const interpretationFailure = (reply.interpretationFailure ?? false) || timedOut || act === "error" || act === "none" || !say;
  return {
    act,
    workerAct: isWorkerAct(reply.dialogueAct) ? reply.dialogueAct : null,
    confidence: reply.confidence,
    route: reply.route,
    status: reply.status,
    say,
    heard: reply.inputTranscript,
    proposal: reply.proposal,
    writes,
    boundMachineId: reply.boundMachineId,
    candidateMachineIds: [...candidates],
    interpretationFailure,
    timedOut,
    latencyMs,
    toolCalls: reply.toolCalls ?? [],
    events: reply.events.map(event => String(event.type ?? event.kind ?? "event")),
  };
}
