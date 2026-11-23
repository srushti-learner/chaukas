"""Resolve IDs: match what was said to real machine and part records.

Order of attempts (all in memory, no database call on the hot path):
  1. exact match on a normalised alias            -> resolved, or ambiguous if several records share it
  2. fuzzy match on text and on a phonetic key    -> resolved only if clearly ahead, else ambiguous or unknown
Numbers are treated as must-match tokens: "press 4" never silently becomes "press 14".
A confident wrong match is still possible (noise can turn "press 4" into a clean "press 14"); the second
listen and the read-back exist for exactly that case.
"""
from dataclasses import dataclass, field

from rapidfuzz import fuzz, process

from .normalize import normalize, numbers, phonetic_key

NUM_MISMATCH_PENALTY = 0.6
RESOLVE_MIN = 0.88      # best score needed to resolve without asking
RESOLVE_MARGIN = 0.12   # lead over the runner-up needed to resolve without asking
AMBIGUOUS_MIN = 0.60    # below this the name is treated as unknown


@dataclass
class Candidate:
    kind: str
    id: str
    label: str
    score: float
    alias: str = ""


@dataclass
class Resolution:
    status: str  # resolved | ambiguous | unknown
    query: str
    candidates: list[Candidate] = field(default_factory=list)

    @property
    def top(self) -> Candidate | None:
        return self.candidates[0] if self.candidates else None


class _Bucket:
    def __init__(self):
        self.labels: dict[str, str] = {}
        self.norms: list[str] = []
        self.phons: list[str] = []
        self.nums: list[tuple[str, ...]] = []
        self.ids: list[str] = []
        self.exact: dict[str, set[str]] = {}


class AliasIndex:
    def __init__(self):
        self._b = {"machine": _Bucket(), "part": _Bucket()}

    # ---- building
    def set_label(self, kind: str, rid: str, label: str):
        self._b[kind].labels[rid] = label

    def add_alias(self, kind: str, rid: str, alias: str):
        b = self._b[kind]
        n = normalize(alias)
        if not n:
            return
        if rid in b.exact.get(n, ()):
            return
        b.exact.setdefault(n, set()).add(rid)
        b.norms.append(n)
        b.phons.append(phonetic_key(alias))
        b.nums.append(numbers(n))
        b.ids.append(rid)

    @classmethod
    def from_db(cls, conn) -> "AliasIndex":
        idx = cls()
        for r in conn.execute("SELECT id,name FROM machines"):
            idx.set_label("machine", r["id"], r["name"])
        for r in conn.execute("SELECT id,name FROM parts"):
            idx.set_label("part", r["id"], r["name"])
        for r in conn.execute("SELECT kind,record_id,alias FROM aliases WHERE status='approved'"):
            idx.add_alias(r["kind"], r["record_id"], r["alias"])
        return idx

    # ---- lookup helpers
    def label(self, kind: str, rid: str) -> str:
        return self._b[kind].labels.get(rid, rid)

    def options(self, kind: str) -> list[tuple[str, str]]:
        return sorted(self._b[kind].labels.items())

    def _scored(self, kind: str, q: str) -> list[Candidate]:
        b = self._b[kind]
        if not b.norms:
            return []
        qn = numbers(q)
        pq = phonetic_key(q)
        best: dict[str, Candidate] = {}

        def consider(idx: int, score: float):
            if b.nums[idx] != qn:
                score *= NUM_MISMATCH_PENALTY
            rid = b.ids[idx]
            cur = best.get(rid)
            if cur is None or score > cur.score:
                best[rid] = Candidate(kind, rid, b.labels.get(rid, rid), score, b.norms[idx])

        for _choice, s, i in process.extract(q, b.norms, scorer=fuzz.ratio, limit=12):
            consider(i, s / 100.0)
        for _choice, s, i in process.extract(pq, b.phons, scorer=fuzz.ratio, limit=12):
            consider(i, 0.95 * s / 100.0)
        return sorted(best.values(), key=lambda c: -c.score)

    def resolve(self, kind: str, text: str) -> Resolution:
        q = normalize(text or "")
        if not q:
            return Resolution("unknown", q)
        b = self._b[kind]
        ids = b.exact.get(q)
        if ids:
            cands = [Candidate(kind, rid, b.labels.get(rid, rid), 1.0, q) for rid in sorted(ids)]
            return Resolution("resolved" if len(cands) == 1 else "ambiguous", q, cands)
        scored = self._scored(kind, q)
        if not scored:
            return Resolution("unknown", q)
        top = scored[0]
        second = scored[1].score if len(scored) > 1 else 0.0
        if top.score >= RESOLVE_MIN and (top.score - second) >= RESOLVE_MARGIN:
            return Resolution("resolved", q, scored[:3])
        if top.score >= AMBIGUOUS_MIN:
            return Resolution("ambiguous", q, scored[:3])
        return Resolution("unknown", q, scored[:3])

    def shortlist(self, kind: str, text: str, n: int = 8) -> list[tuple[str, str]]:
        q = normalize(text or "")
        return [(c.id, c.label) for c in self._scored(kind, q)[:n]]
