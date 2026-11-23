"""Per-turn stage timing. Every pipeline stage is timed from day one, so latency is visible, not guessed.

Uses time.perf_counter (monotonic). A TurnTrace holds named stage durations (ms) and named marks.
LatencyStats keeps a rolling window per stage and reports p50 / p95 / p99.
"""
import time
from collections import defaultdict, deque
from contextlib import contextmanager


def now() -> float:
    return time.perf_counter()


class TurnTrace:
    def __init__(self, turn_id: str, action: str = ""):
        self.turn_id = turn_id
        self.action = action
        self.t0 = now()
        self.stages: dict[str, float] = {}
        self.marks: dict[str, float] = {}
        self.notes: dict[str, object] = {}

    def mark(self, name: str) -> float:
        t = now()
        self.marks[name] = t
        return t

    def since_start_ms(self, name: str) -> float | None:
        t = self.marks.get(name)
        return None if t is None else (t - self.t0) * 1000.0

    @contextmanager
    def stage(self, name: str):
        s = now()
        try:
            yield
        finally:
            self.stages[name] = self.stages.get(name, 0.0) + (now() - s) * 1000.0

    def add(self, name: str, ms: float):
        self.stages[name] = self.stages.get(name, 0.0) + ms

    def total_ms(self) -> float:
        return (now() - self.t0) * 1000.0

    def summary(self) -> dict:
        return {
            "turn_id": self.turn_id,
            "action": self.action,
            "stages_ms": {k: round(v, 2) for k, v in self.stages.items()},
            "total_ms": round(self.total_ms(), 2),
            "notes": self.notes,
        }


def percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return float("nan")
    k = (len(sorted_vals) - 1) * p
    lo = int(k)
    hi = min(lo + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


class LatencyStats:
    def __init__(self, window: int = 500):
        self.window = window
        self.data: dict[str, deque] = defaultdict(lambda: deque(maxlen=window))

    def record(self, name: str, ms: float):
        self.data[name].append(ms)

    def record_trace(self, trace: TurnTrace):
        for k, v in trace.stages.items():
            self.record(k, v)
        self.record("local_total", trace.total_ms())

    def report(self) -> dict:
        out = {}
        for k, dq in self.data.items():
            v = sorted(dq)
            out[k] = {
                "n": len(v),
                "p50": round(percentile(v, 0.50), 2),
                "p95": round(percentile(v, 0.95), 2),
                "p99": round(percentile(v, 0.99), 2),
                "max": round(v[-1], 2),
            }
        return out
