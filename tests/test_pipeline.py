import asyncio
import json
import time

from chaukas.db import bump_data_version
from chaukas.pipeline import Clip
from chaukas.second_listen import MockSecondListener, SecondListenResult

BREAKDOWN = {"machine": "press 14", "issue": "hydraulic leak", "parts": [{"part": "bearing 6205", "quantity": 2}]}


def run(coro):
    return asyncio.run(coro)


def count(conn, table):
    return conn.execute(f"select count(*) c from {table}").fetchone()["c"]


def test_write_flow_needs_full_readback_before_confirm(make, conn):
    async def go():
        c, s = make()
        out = await c.propose(s, "report_breakdown", BREAKDOWN)
        assert out["status"] == "readback"
        assert out["say"] == "Hydraulic Press 14, hydraulic leak. Bearing 6205, quantity 2. Haan?"
        # an early "haan", before the read-back finished playing, does nothing
        early = await c.handle_reply(s, "haan")
        assert early["status"] == "ignored_early" and count(conn, "work_orders") == 0
        c.on_playback_done(s)
        done = await c.handle_reply(s, "haan")
        assert done["status"] == "executed" and count(conn, "work_orders") == 1
        assert count(conn, "part_requests") == 1
        # a second "haan" has nothing to confirm
        again = await c.handle_reply(s, "haan")
        assert again["status"] == "nothing_pending" and count(conn, "work_orders") == 1
    run(go())


def test_second_listen_disagreement_asks_and_writes_nothing(make, conn):
    async def go():
        wrong = MockSecondListener(fn=lambda hint: SecondListenResult(
            machine_id="MCH-004", parts=[("BRG-6205", 2)], confidence=0.9))
        c, s = make(wrong)
        out = await c.propose(s, "report_breakdown", BREAKDOWN)
        assert out["status"] == "clarify"
        assert "Hydraulic Press 14" in out["say"] and "Hydraulic Press 4" in out["say"]
        assert s.pending is None and count(conn, "work_orders") == 0
    run(go())


def test_second_listen_part_or_quantity_mismatch_is_caught(make):
    async def go():
        c, s = make(MockSecondListener(fn=lambda h: SecondListenResult(
            machine_id="MCH-014", parts=[("BRG-6305", 2)])))
        assert (await c.propose(s, "report_breakdown", BREAKDOWN))["status"] == "clarify"
        c, s = make(MockSecondListener(fn=lambda h: SecondListenResult(
            machine_id="MCH-014", parts=[("BRG-6205", 12)])))
        assert (await c.propose(s, "report_breakdown", BREAKDOWN))["status"] == "clarify"
    run(go())


def test_interruption_before_readback_ends_invalidates(make, conn):
    async def go():
        c, s = make()
        await c.propose(s, "report_breakdown", BREAKDOWN)
        c.invalidate(s, "interrupted_during_readback")
        assert s.pending is None
        assert (await c.handle_reply(s, "haan"))["status"] == "nothing_pending"
        assert count(conn, "work_orders") == 0
    run(go())


def test_interruption_after_readback_played_is_not_an_invalidation(make):
    async def go():
        c, s = make()
        await c.propose(s, "report_breakdown", BREAKDOWN)
        c.on_playback_done(s)
        c.invalidate(s, "interrupted_during_readback")  # the worker is now answering, not interrupting
        assert s.pending is not None
    run(go())


def test_correction_drops_pending_and_tells_live_to_redo(make):
    async def go():
        c, s = make()
        await c.propose(s, "report_breakdown", BREAKDOWN)
        c.on_playback_done(s)
        out = await c.handle_reply(s, "nahi press 4 hai")
        assert out["status"] == "correction" and "instruction" in out and s.pending is None
    run(go())


def test_new_request_supersedes_pending(make, conn):
    async def go():
        c, s = make()
        await c.propose(s, "report_breakdown", BREAKDOWN)
        fp1 = s.pending.fingerprint
        s.utterance = Clip(pcm=b"\x00" * 3200)  # the worker speaks again: a new utterance, a new clip
        await c.propose(s, "report_breakdown", {**BREAKDOWN, "machine": "press 4"})
        assert s.pending.fingerprint != fp1 and s.pending.action.machine_id == "MCH-004"
    run(go())


def test_reads_skip_second_listen_and_readback(make):
    async def go():
        sl = MockSecondListener()
        c, s = make(sl)
        out = await c.propose(s, "check_stock", {"part": "bearing 6205"})
        assert out["status"] == "answer" and "in stock" in out["say"]
        out = await c.propose(s, "list_work_orders", {"machine": "press 14"})
        assert out["status"] == "answer"
        assert sl.calls == 0 and s.pending is None
    run(go())


def test_lockout_becomes_approval_request(make, conn):
    async def go():
        c, s = make()
        out = await c.propose(s, "request_lockout", {"machine": "press 14"})
        assert out["status"] == "readback" and out["tier"] == "safety_critical"
        c.on_playback_done(s)
        done = await c.handle_reply(s, "haan")
        assert done["status"] == "approval_requested"
        assert count(conn, "approvals") == 1 and count(conn, "work_orders") == 0
    run(go())


def test_large_quantity_needs_approval(make):
    async def go():
        c, s = make()
        out = await c.propose(s, "request_part", {"part": "bearing 6205", "quantity": 50})
        assert out["tier"] == "safety_critical"
    run(go())


def test_duplicate_part_request_is_reported_not_created(make, conn):
    async def go():
        c, s = make()
        await c.propose(s, "request_part", {"part": "bearing 6205", "quantity": 2, "machine": "press 14"})
        c.on_playback_done(s)
        await c.handle_reply(s, "haan")
        out = await c.propose(s, "request_part", {"part": "bearing 6205", "quantity": 2, "machine": "press 14"})
        assert out["status"] == "duplicate" and count(conn, "part_requests") == 1
    run(go())


def test_data_change_before_confirm_rereads(make, conn):
    async def go():
        c, s = make()
        await c.propose(s, "report_breakdown", BREAKDOWN)
        c.on_playback_done(s)
        bump_data_version(conn)  # master data changed outside Chaukas
        out = await c.handle_reply(s, "haan")
        assert out["status"] == "readback_again" and count(conn, "work_orders") == 0
        c.on_playback_done(s)
        assert (await c.handle_reply(s, "haan"))["status"] == "executed"
    run(go())


def test_second_listen_timeout_still_reads_back_but_is_marked(make):
    async def go():
        c, s = make(MockSecondListener(delay_s=0.5), second_listen_timeout_s=0.05)
        out = await c.propose(s, "report_breakdown", BREAKDOWN)
        assert out["status"] == "readback" and out["second_listen"] == "timeout"
    run(go())


def test_unknown_twice_goes_to_a_human_and_writes_no_record(make, conn):
    async def go():
        c, s = make()
        a = await c.propose(s, "report_breakdown", {"machine": "zzz qqq", "issue": "noise"})
        assert a["status"] == "unknown"
        b = await c.propose(s, "report_breakdown", {"machine": "zzz qqq", "issue": "noise"})
        assert b["status"] == "pending_review"
        assert count(conn, "work_orders") == 0 and count(conn, "approvals") == 1
    run(go())


def test_unclear_replies_eventually_cancel(make):
    async def go():
        c, s = make(max_unclear_replies=2)
        await c.propose(s, "report_breakdown", BREAKDOWN)
        c.on_playback_done(s)
        assert (await c.handle_reply(s, "hmm"))["status"] == "unclear"
        assert (await c.handle_reply(s, "hmm"))["status"] == "unclear"
        assert (await c.handle_reply(s, "hmm"))["status"] == "cancelled" and s.pending is None
    run(go())


def test_speculative_second_listen_overlaps_with_live(make):
    """A second listen started early only costs the time still left when the tool call arrives."""
    async def go():
        sl = MockSecondListener(delay_s=0.40)
        c, s = make(sl)
        s.utterance = Clip(b"\x00" * 3200, task=c.start_second_listen(b"\x00" * 3200, hint={
            "machine_id": "MCH-014", "parts": [("BRG-6205", 2)]}))
        await asyncio.sleep(0.30)  # time Live spends before its tool call arrives
        t = time.perf_counter()
        out = await c.propose(s, "report_breakdown", BREAKDOWN)
        waited = (time.perf_counter() - t) * 1000
        assert out["status"] == "readback" and out["second_listen"] == "agrees"
        assert waited < 250, waited  # would be ~400 ms if it had started only at the tool call
        assert out["trace"]["notes"]["second_listen_started"] == "speculative"
    run(go())


def test_audit_records_the_decision_chain(make, conn):
    async def go():
        c, s = make()
        out = await c.propose(s, "report_breakdown", BREAKDOWN)
        c.on_playback_done(s)
        await c.handle_reply(s, "haan")
        kinds = [r["kind"] for r in c.audit.for_turn(out["trace"]["turn_id"])]
        assert kinds[:2] == ["readback", "readback_played"] and "reply" in kinds and "executed" in kinds
        rb = c.audit.for_turn(out["trace"]["turn_id"])[0]["payload"]
        assert rb["second_listen"] == "agrees" and rb["tier"] == "write_reversible" and rb["fingerprint"]
    run(go())
