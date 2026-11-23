"""Idempotent executor. The same confirmed action can be submitted twice (retry, cancelled and resent
function call) and still creates exactly one record: every write carries a unique idempotency key.

In the prototype this writes to SQLite (the mock CMMS). A real connector implements the same methods.
"""
import json
import time

from .actions import Action
from .risk import Tier


class Executor:
    def __init__(self, conn):
        self.conn = conn

    # ---- reads (live, never cached: stock and status change outside Chaukas)
    def stock(self, part_id: str) -> int:
        r = self.conn.execute("SELECT stock FROM parts WHERE id=?", (part_id,)).fetchone()
        return int(r["stock"]) if r else 0

    def open_work_orders(self, machine_id: str) -> list[dict]:
        rows = self.conn.execute(
            "SELECT id,issue FROM work_orders WHERE machine_id=? AND status='open' ORDER BY id", (machine_id,))
        return [dict(r) for r in rows]

    def open_duplicate_part_request(self, part_id: str, machine_id: str | None) -> int | None:
        r = self.conn.execute(
            "SELECT id FROM part_requests WHERE part_id=? AND IFNULL(machine_id,'')=IFNULL(?,'') AND status='open' "
            "ORDER BY id LIMIT 1", (part_id, machine_id)).fetchone()
        return int(r["id"]) if r else None

    # ---- writes
    def execute(self, action: Action, *, idem_key: str, user: str, tier: Tier) -> dict:
        now = time.time()
        c = self.conn
        c.execute("BEGIN IMMEDIATE")
        try:
            if tier is Tier.CRITICAL:
                payload = json.dumps(action.canonical())
                cur = c.execute(
                    "INSERT OR IGNORE INTO approvals(kind,payload,idem_key,created_at,requested_by) VALUES(?,?,?,?,?)",
                    (action.name, payload, idem_key, now, user))
                created = cur.rowcount == 1
                row = c.execute("SELECT id FROM approvals WHERE idem_key=?", (idem_key,)).fetchone()
                c.execute("COMMIT")
                msg = (f"Sent to the engineer for approval, request {row['id']}. Do not proceed until it is approved."
                       if created else f"Already sent to the engineer, request {row['id']}.")
                return {"ok": True, "created": created, "kind": "approval", "id": row["id"], "say": msg}

            if action.name == "report_breakdown":
                cur = c.execute(
                    "INSERT OR IGNORE INTO work_orders(machine_id,issue,idem_key,created_at,created_by) VALUES(?,?,?,?,?)",
                    (action.machine_id, action.issue, idem_key, now, user))
                created = cur.rowcount == 1
                wo = c.execute("SELECT id FROM work_orders WHERE idem_key=?", (idem_key,)).fetchone()["id"]
                for p in action.parts:
                    c.execute(
                        "INSERT OR IGNORE INTO part_requests(part_id,qty,machine_id,idem_key,work_order_id,created_at,created_by) "
                        "VALUES(?,?,?,?,?,?,?)",
                        (p.part_id, p.qty, action.machine_id, f"{idem_key}:{p.part_id}", wo, now, user))
                c.execute("COMMIT")
                extra = f" with {len(action.parts)} part request{'s' if len(action.parts) != 1 else ''}" if action.parts else ""
                msg = (f"Done. Work order {wo} created for {action.machine_label}{extra}." if created
                       else f"Already done. Work order {wo}.")
                return {"ok": True, "created": created, "kind": "work_order", "id": wo, "say": msg}

            if action.name == "request_part":
                ids, created_any = [], False
                for p in action.parts:
                    cur = c.execute(
                        "INSERT OR IGNORE INTO part_requests(part_id,qty,machine_id,idem_key,created_at,created_by) "
                        "VALUES(?,?,?,?,?,?)",
                        (p.part_id, p.qty, action.machine_id, f"{idem_key}:{p.part_id}", now, user))
                    created_any = created_any or cur.rowcount == 1
                    ids.append(c.execute("SELECT id FROM part_requests WHERE idem_key=?",
                                         (f"{idem_key}:{p.part_id}",)).fetchone()["id"])
                c.execute("COMMIT")
                msg = (f"Done. Part request {', '.join(map(str, ids))} created." if created_any
                       else f"Already done. Part request {', '.join(map(str, ids))}.")
                return {"ok": True, "created": created_any, "kind": "part_request", "id": ids, "say": msg}

            c.execute("ROLLBACK")
            return {"ok": False, "created": False, "kind": "unsupported", "id": None,
                    "say": "I cannot do that action yet."}
        except Exception:
            try:
                c.execute("ROLLBACK")
            except Exception:
                pass
            raise
