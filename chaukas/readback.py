"""Read-back text and the fingerprint that binds a spoken confirm to one exact action.

The fingerprint is a hash of the canonical action plus the master-data version. If the action changes
(correction, interruption) or the data changes before the confirm, the fingerprint no longer matches,
so an old "haan" can never approve a different action.
"""
import hashlib
import json

from .actions import Action


def fingerprint(action: Action, data_version: str) -> str:
    blob = json.dumps({"a": action.canonical(), "v": data_version}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode()).hexdigest()[:24]


def readback_text(action: Action, confirm_word: str = "haan") -> str:
    ask = f"{confirm_word.capitalize()}?"
    parts = "; ".join(f"{p.part_label}, quantity {p.qty}" for p in action.parts)
    if action.name == "report_breakdown":
        s = f"{action.machine_label}, {action.issue.strip()}."
        if parts:
            s += f" {parts}."
        return f"{s} {ask}"
    if action.name == "request_part":
        where = f", for {action.machine_label}" if action.machine_id else ""
        return f"{parts}{where}. {ask}"
    if action.name == "request_lockout":
        return f"Lockout request for {action.machine_label}. It goes to the engineer for approval. {ask}"
    return f"{action.name} {action.machine_label} {parts}. {ask}".replace("  ", " ")
