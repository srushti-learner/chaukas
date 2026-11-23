import pytest

from chaukas.actions import Action, PartLine
from chaukas.confirm import classify_reply
from chaukas.executor import Executor
from chaukas.readback import fingerprint, readback_text
from chaukas.risk import Tier, tier_for


@pytest.mark.parametrize("text,expected", [
    ("haan", "confirm"), ("Haan ji", "confirm"), ("yes", "confirm"), ("ok theek hai", "confirm"),
    ("haan kar do", "confirm"), ("bilkul sahi hai", "confirm"),
    ("nahi", "reject"), ("no cancel", "reject"), ("galat hai", "reject"), ("ruko", "reject"),
    ("nahi press 4 hai", "correct"), ("haan but press 4", "correct"), ("press 4", "correct"),
    ("haan nahi", "unclear"), ("hmm", "unclear"), ("", "unclear"), ("haan machine", "unclear"),
])
def test_classify_reply(text, expected):
    assert classify_reply(text) == expected


def _act(qty=2):
    return Action("report_breakdown", "MCH-014", "Hydraulic Press 14", "hydraulic leak",
                  [PartLine("BRG-6205", "Bearing 6205", qty)])


def test_readback_text_comes_from_structured_action():
    assert readback_text(_act()) == "Hydraulic Press 14, hydraulic leak. Bearing 6205, quantity 2. Haan?"


def test_fingerprint_binds_action_and_data_version():
    base = fingerprint(_act(2), "1")
    assert base == fingerprint(_act(2), "1")
    assert base != fingerprint(_act(3), "1")
    assert base != fingerprint(_act(2), "2")


def test_risk_policy():
    assert tier_for("check_stock") is Tier.READ
    assert tier_for("report_breakdown") is Tier.WRITE
    assert tier_for("request_lockout") is Tier.CRITICAL
    assert tier_for("something_unknown") is Tier.CRITICAL
    assert tier_for("request_part", max_qty=20, quantities=[21]) is Tier.CRITICAL
    assert tier_for("request_part", max_qty=20, quantities=[20]) is Tier.WRITE


def test_executor_is_idempotent(conn):
    ex = Executor(conn)
    a = _act()
    r1 = ex.execute(a, idem_key="k1", user="raju", tier=Tier.WRITE)
    r2 = ex.execute(a, idem_key="k1", user="raju", tier=Tier.WRITE)
    assert r1["created"] is True and r2["created"] is False and r1["id"] == r2["id"]
    assert conn.execute("select count(*) c from work_orders").fetchone()["c"] == 1
    assert conn.execute("select count(*) c from part_requests").fetchone()["c"] == 1


def test_critical_goes_to_approvals_not_work_orders(conn):
    ex = Executor(conn)
    a = Action("request_lockout", "MCH-014", "Hydraulic Press 14")
    r = ex.execute(a, idem_key="k2", user="raju", tier=Tier.CRITICAL)
    assert r["kind"] == "approval"
    assert conn.execute("select count(*) c from approvals").fetchone()["c"] == 1
    assert conn.execute("select count(*) c from work_orders").fetchone()["c"] == 0
