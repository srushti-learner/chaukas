/** Structured actions. The read-back and the confirm are built from THIS, never from model wording. */
import type { TicketNote, TicketEdit, CmmsEffect } from "./cmmsOperations.js";

export interface PartLine {
  partId: string;
  partLabel: string;
  qty: number;
}

export interface Action {
  name: string;
  machineId: string | null;
  machineLabel: string;
  issue: string;
  parts: PartLine[];
  note?: TicketNote;
  edit?: TicketEdit;
  effect?: CmmsEffect;
}

export function newAction(name: string, init: Partial<Omit<Action, "name">> = {}): Action {
  return { name, machineId: null, machineLabel: "", issue: "", parts: [], ...init };
}

export interface CanonicalAction {
  name: string;
  machine_id: string | null;
  issue: string;
  parts: [string, number][];
  note?: TicketNote;
  edit?: TicketEdit;
  effect?: CmmsEffect;
}

export function canonical(a: Action): CanonicalAction {
  const parts = a.parts.map((p): [string, number] => [p.partId, p.qty]);
  parts.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1]));
  return { name: a.name, machine_id: a.machineId, issue: a.issue.trim().toLowerCase(), parts,
    ...(a.note ? { note: a.note } : {}), ...(a.edit ? { edit: a.edit } : {}), ...(a.effect ? { effect: a.effect } : {}) };
}
