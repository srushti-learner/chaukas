"""Risk tiers. A policy table decides how much checking an action needs.

READ             answer immediately; nothing is written, so no second listen and no read-back
WRITE_REVERSIBLE verify (second listen), read back, then execute after the worker's confirm
SAFETY_CRITICAL  verify and read back, but the worker's voice never executes it: it becomes an approval
                 request for the engineer, through the engineer's own channel

Unknown actions default to the strictest tier. Each field's pack supplies its own table.
"""
from enum import Enum


class Tier(str, Enum):
    READ = "read"
    WRITE = "write_reversible"
    CRITICAL = "safety_critical"


POLICY = {
    "check_stock": Tier.READ,
    "list_work_orders": Tier.READ,
    "report_breakdown": Tier.WRITE,
    "request_part": Tier.WRITE,
    "request_lockout": Tier.CRITICAL,
}


def tier_for(action_name: str, *, max_qty: int = 20, quantities: list[int] | None = None) -> Tier:
    tier = POLICY.get(action_name, Tier.CRITICAL)
    if tier is Tier.WRITE and quantities and max(quantities) > max_qty:
        return Tier.CRITICAL  # unusually large orders need a human, not just a voice
    return tier
