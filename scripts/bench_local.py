"""Benchmark the LOCAL stages of the Chaukas pipeline (no network, no Gemini).

This measures only our own code: matching, risk, read-back build, audit write, idempotent execute.
Model time (Live end-of-speech wait, Live generation, second listen, read-back audio) is NOT included:
measure that on Day 1 with the real services (see docs/LATENCY.md).
"""
import asyncio
import itertools
import platform
import random
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from chaukas import db, seed  # noqa: E402
from chaukas.config import Config  # noqa: E402
from chaukas.pipeline import Chaukas, Clip, Session  # noqa: E402
from chaukas.resolve import AliasIndex  # noqa: E402
from chaukas.second_listen import MockSecondListener  # noqa: E402
from chaukas.timing import LatencyStats, percentile  # noqa: E402

MACHINES = ["press 14", "press 4", "lathe 3", "cnc 7", "grinder 5", "compressor 2", "conveyor a", "boiler 1",
            "drill 9", "lathe 13", "cnc 17", "grinder 15", "press chauda", "compressor barah", "conveyor b"]
PARTS = ["bearing 6205", "bearing 6305", "seal 50", "belt a40", "hydraulic oil", "grease", "fuse 16", "bolt m12",
         "chhe do shunya paanch bearing", "oring 14", "filter", "gear oil", "nut m10", "contactor 18", "belt a44"]


def fmt(rep, keys):
    print(f"{'stage':<22}{'n':>6}{'p50 ms':>10}{'p95 ms':>10}{'p99 ms':>10}{'max ms':>10}")
    for k in keys:
        if k in rep:
            r = rep[k]
            print(f"{k:<22}{r['n']:>6}{r['p50']:>10}{r['p95']:>10}{r['p99']:>10}{r['max']:>10}")


async def run(n, path):
    conn = db.connect(path)
    seed.seed(conn)
    idx = AliasIndex.from_db(conn)
    stats = LatencyStats(window=n + 10)
    c = Chaukas(Config(), conn, idx, MockSecondListener(), stats)
    combos = list(itertools.product(MACHINES, PARTS))
    random.Random(7).shuffle(combos)
    propose, reply = [], []
    executed = 0
    statuses = {}
    for m, p in combos[:n]:  # at most len(MACHINES) x len(PARTS) unique pairs
        s = Session()
        s.utterance = Clip(b"\x00" * 3200)
        t = time.perf_counter()
        out = await c.propose(s, "report_breakdown", {"machine": m, "issue": "hydraulic leak",
                                                     "parts": [{"part": p, "quantity": 2}]})
        propose.append((time.perf_counter() - t) * 1000)
        statuses[out["status"]] = statuses.get(out["status"], 0) + 1
        if out["status"] != "readback":
            continue
        c.on_playback_done(s)
        t = time.perf_counter()
        r = await c.handle_reply(s, "haan")
        reply.append((time.perf_counter() - t) * 1000)
        executed += r["status"] == "executed"
    rep = stats.report()
    rep["propose_total"] = {"n": len(propose), "p50": round(percentile(sorted(propose), .5), 3),
                            "p95": round(percentile(sorted(propose), .95), 3),
                            "p99": round(percentile(sorted(propose), .99), 3), "max": round(max(propose), 3)}
    rep["confirm_to_executed"] = {"n": len(reply), "p50": round(percentile(sorted(reply), .5), 3),
                                  "p95": round(percentile(sorted(reply), .95), 3),
                                  "p99": round(percentile(sorted(reply), .99), 3), "max": round(max(reply), 3)}
    # resolve microbenchmark
    t = time.perf_counter()
    N = 5000
    for i in range(N):
        idx.resolve("machine", MACHINES[i % len(MACHINES)])
        idx.resolve("part", PARTS[i % len(PARTS)])
    per = (time.perf_counter() - t) * 1000 / (2 * N)
    return rep, executed, per, statuses


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 400
    print(f"python {platform.python_version()} on {platform.machine()}, {platform.system()}")
    for label, path in (("in-memory SQLite", ":memory:"), ("file SQLite (WAL)", tempfile.mktemp(suffix=".db"))):
        rep, executed, per, statuses = asyncio.run(run(n, path))
        print(f"\n== {label}: {sum(statuses.values())} write requests, {executed} executed; outcomes {statuses} ==")
        fmt(rep, ["resolve", "second_listen_wait", "readback_build", "audit", "propose_total", "confirm_to_executed"])
        print(f"resolve() alone, average over {10000} calls: {per:.3f} ms")


if __name__ == "__main__":
    main()
