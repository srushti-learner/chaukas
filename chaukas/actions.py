"""Structured actions. The read-back and the confirm are built from THIS, never from model wording."""
from dataclasses import dataclass, field


@dataclass
class PartLine:
    part_id: str
    part_label: str
    qty: int


@dataclass
class Action:
    name: str
    machine_id: str | None = None
    machine_label: str = ""
    issue: str = ""
    parts: list[PartLine] = field(default_factory=list)

    def canonical(self) -> dict:
        return {
            "name": self.name,
            "machine_id": self.machine_id,
            "issue": self.issue.strip().lower(),
            "parts": sorted([(p.part_id, p.qty) for p in self.parts]),
        }
