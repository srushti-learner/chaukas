/**
 * Risk tiers. A policy table decides how much checking an action needs.
 *
 * READ             answer immediately; nothing is written, so no second listen and no read-back
 * WRITE_REVERSIBLE verify (second listen), read back, then execute after the worker's confirm
 * SAFETY_CRITICAL  verify and read back, but the worker's voice never executes it: it becomes an approval
 *                  request for the engineer, through the engineer's own channel
 *
 * Unknown actions default to the strictest tier. Each field's pack supplies its own table.
 */

export enum Tier {
  READ = "read",
  WRITE = "write_reversible",
  CRITICAL = "safety_critical",
}

export const POLICY: Record<string, Tier> = {
  check_stock: Tier.READ,
  list_work_orders: Tier.READ,
  report_breakdown: Tier.WRITE,
  add_ticket_note: Tier.WRITE,
  set_ticket_status: Tier.WRITE,
  set_ticket_priority: Tier.WRITE,
  assign_technician: Tier.WRITE,
  update_pm_schedule: Tier.WRITE,
  reserve_parts: Tier.WRITE,
  consume_parts: Tier.WRITE,
  request_part: Tier.WRITE,
  request_lockout: Tier.CRITICAL,
};

export function tierFor(actionName: string, opts: { maxQty?: number; quantities?: number[] } = {}): Tier {
  const maxQty = opts.maxQty ?? 20;
  const tier = POLICY[actionName] ?? Tier.CRITICAL;
  if (tier === Tier.WRITE && opts.quantities?.length && Math.max(...opts.quantities) > maxQty) {
    return Tier.CRITICAL; // unusually large orders need a human, not just a voice
  }
  return tier;
}
