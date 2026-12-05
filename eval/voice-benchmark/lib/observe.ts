/**
 * Normalises a target reply into benchmark vocabulary. The mapping depends only on the reply contract (status,
 * say, proposal, writes) plus optional evidence, never on the target's internals, so the same scoring applies
 * to origin/main and to the PR 2 dialogue-act engine.
 */
import { REGISTRY, mentionsMachine } from "./registry.js";
import type { Act, BenchmarkWrite, ObservedReply, ObservedWrite, TurnObservation, WorkerAct } from "./types.js";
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

/**
 * What the worker actually heard: the runner's transcription of the reply audio when the target needs one
 * (an empty transcription means nothing was played), else the output transcript, else the approved say.
 */
export function spoken(reply: Pick<ObservedReply, "outputTranscript" | "say" | "spokenTranscript">): string {
  if (reply.spokenTranscript !== undefined) return reply.spokenTranscript.trim();
  return (reply.outputTranscript || reply.say || "").trim();
}

/**
 * Turns row-level writes into the effects the worker asked for. Only inserts carry a write kind; updates and
 * deletes of existing records are `other` (gated unless a scenario expects them). Part requests inserted with a
 * work order are part of that work order rather than separate writes: linked by `workOrderId` when the target
 * reports it, otherwise by being inserted on the same turn for the same machine.
 */
export function observedWrites(writes: readonly BenchmarkWrite[], writeParts: Readonly<Record<string, string>> = {}): ObservedWrite[] {
  const observed: ObservedWrite[] = writes.map(write => {
    const change = write.change ?? "insert";
    return {
      id: write.id,
      action: write.action,
      kind: change === "insert" ? writeKind(write.action) : "other",
      change,
      machineId: write.machineId ?? null,
      partId: write.partId ?? writeParts[write.id] ?? null,
    };
  });
  const orders = observed.filter(write => write.kind === "work_order");
  const belongsToOrder = (write: ObservedWrite, source: BenchmarkWrite): boolean => {
    if (write.kind !== "part_request") return false;
    if (source.workOrderId !== undefined) return orders.some(order => order.id === source.workOrderId);
    return orders.some(order => order.machineId !== null && order.machineId === write.machineId);
  };
  return observed.filter((write, index) => !belongsToOrder(write, writes[index]!));
}

function isWorkerAct(value: unknown): value is WorkerAct {
  return typeof value === "string" && (WORKER_ACTS as readonly string[]).includes(value);
}

/** Converts a reply into a scored observation. */
export function observe(reply: ObservedReply, latencyMs: number): TurnObservation {
  const writes = observedWrites(reply.writes, reply.writeParts);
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
    spokenFrom: reply.spokenTranscript !== undefined ? "audio" : reply.outputTranscript.trim() ? "transcript" : "caption",
    caption: reply.say.trim(),
    nativeTranscript: reply.outputTranscript.trim(),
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
