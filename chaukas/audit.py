"""Audit trace. Append-only rows; every decision in a turn is recorded so any action can be reconstructed."""
import json
import time


class Audit:
    def __init__(self, conn):
        self.conn = conn

    def log(self, turn_id: str, kind: str, payload: dict | None = None):
        self.conn.execute(
            "INSERT INTO audit(ts,turn_id,kind,payload) VALUES(?,?,?,?)",
            (time.time(), turn_id, kind, json.dumps(payload or {}, default=str)),
        )

    def for_turn(self, turn_id: str) -> list[dict]:
        rows = self.conn.execute("SELECT ts,kind,payload FROM audit WHERE turn_id=? ORDER BY id", (turn_id,))
        return [{"ts": r["ts"], "kind": r["kind"], "payload": json.loads(r["payload"] or "{}")} for r in rows]
