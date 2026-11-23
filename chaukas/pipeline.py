"""The Chaukas trust layer: Gemini proposes, this decides.

Flow for a write:  propose -> resolve IDs -> second listen -> risk tier -> read-back -> (worker confirm) -> execute.
Flow for a read:   propose -> resolve IDs -> answer straight from the data. No second listen, no read-back.

LATENCY notes (see docs/LATENCY.md):
  * Everything on the hot path is in memory except the final write.
  * The second listen can be STARTED early (when the gateway's light VAD sees the utterance end) so it runs in
    parallel with Live; propose() only waits for whatever time is left.
  * The function response to Live is returned the moment the read-back text exists.
"""
import asyncio
import hashlib
import json
import time
import uuid
from dataclasses import dataclass, field

from . import confirm as confirm_mod
from .actions import Action, PartLine
from .audit import Audit
from .config import Config
from .db import data_version
from .executor import Executor
from .readback import fingerprint, readback_text
from .resolve import AliasIndex, Resolution
from .risk import Tier, tier_for
from .second_listen import SecondListener, compare
from .timing import LatencyStats, TurnTrace


def new_id() -> str:
    return uuid.uuid4().hex[:10]


@dataclass
class Clip:
    """The most recent finished utterance and (optionally) the second listen already running on it."""
    pcm: bytes
    task: "asyncio.Task | None" = None


@dataclass
class Pending:
    action: Action
    fingerprint: str
    tier: Tier
    turn_id: str
    readback: str
    created_at: float = 0.0


@dataclass
class Session:
    id: str = field(default_factory=new_id)
    user: str = "raju"
    pending: Pending | None = None
    readback_played: bool = False
    unclear_count: int = 0
    unknown_streak: int = 0
    utterance: Clip | None = None
    last_audio_in: float = 0.0


def _say(status: str, say: str, **extra) -> dict:
    d = {"status": status, "say": say}
    d.update(extra)
    return d


class Chaukas:
    def __init__(self, cfg: Config, conn, index: AliasIndex, second_listener: SecondListener | None,
                 stats: LatencyStats | None = None):
        self.cfg = cfg
        self.conn = conn
        self.index = index
        self.sl = second_listener
        self.audit = Audit(conn)
        self.executor = Executor(conn)
        self.stats = stats or LatencyStats()

    # ------------------------------------------------------------------ second listen
    def _candidate_lists(self, args: dict | None):
        machines, parts = self.index.options("machine"), self.index.options("part")
        if self.cfg.second_listen_candidates == "shortlist" and args:
            n = self.cfg.shortlist_size
            mt = args.get("machine") or ""
            pts = args.get("parts") or ([{"part": args.get("part")}] if args.get("part") else [])
            if mt:
                machines = self.index.shortlist("machine", mt, n)
            if pts:
                seen, short = set(), []
                for p in pts:
                    for pid, lab in self.index.shortlist("part", p.get("part", ""), n):
                        if pid not in seen:
                            seen.add(pid)
                            short.append((pid, lab))
                parts = short
        return machines, parts

    def start_second_listen(self, pcm: bytes, hint: dict | None = None, args: dict | None = None):
        """Start the second listen now. Returns a task, or None if disabled."""
        if not (self.cfg.second_listen_enabled and self.sl):
            return None
        machines, parts = self._candidate_lists(args)
        return asyncio.ensure_future(self.sl.listen(pcm, machines, parts, hint or {}))

    def speculative_ok(self) -> bool:
        return (self.cfg.second_listen_enabled and self.cfg.speculative_second_listen
                and self.cfg.second_listen_candidates == "full" and self.sl is not None)

    async def _second_listen_result(self, session: Session, args: dict, hint: dict, trace: TurnTrace):
        clip = session.utterance
        if clip is None:
            return None, "no_audio"
        task = clip.task
        if task is None:
            task = clip.task = self.start_second_listen(clip.pcm, hint, args)
            if task is None:
                return None, "disabled"
            trace.notes["second_listen_started"] = "at_tool_call"
        else:
            trace.notes["second_listen_started"] = "speculative"
        trace.notes["second_listen_ready_at_call"] = task.done()
        try:
            res = await asyncio.wait_for(asyncio.shield(task), timeout=self.cfg.second_listen_timeout_s)
        except asyncio.TimeoutError:
            return None, "timeout"
        trace.notes["second_listen_model_ms"] = round(res.latency_ms, 1)
        return res, ("error" if res.error else "ok")

    # ------------------------------------------------------------------ resolve
    def _resolve_action(self, name: str, a: dict):
        """Returns (action, problem). problem is a ready-made response dict, or None."""
        ix = self.index
        action = Action(name=name)

        def need_machine(required=True):
            text = a.get("machine") or ""
            if not text:
                return None if not required else _say("clarify", "Which machine?")
            r = ix.resolve("machine", text)
            return self._entity_problem("machine", r, text) or self._set_machine(action, r)

        if name in ("report_breakdown", "request_lockout", "list_work_orders"):
            p = need_machine(True)
            if p:
                return None, p
            action.issue = (a.get("issue") or "").strip()
            if name == "report_breakdown" and not action.issue:
                return None, _say("clarify", "What is the problem with it?")
            lines = a.get("parts") or []
        elif name == "request_part":
            if a.get("machine"):
                p = need_machine(False)
                if p:
                    return None, p
            lines = [{"part": a.get("part"), "quantity": a.get("quantity")}]
        elif name == "check_stock":
            lines = [{"part": a.get("part"), "quantity": 1}]
        else:
            return None, _say("blocked", "I cannot do that.")

        for ln in lines:
            text = ln.get("part") or ""
            if not text:
                return None, _say("clarify", "Which part?")
            r = ix.resolve("part", text)
            prob = self._entity_problem("part", r, text)
            if prob:
                return None, prob
            qty = ln.get("quantity")
            try:
                qty = int(qty)
            except (TypeError, ValueError):
                return None, _say("clarify", f"How many {r.top.label}?")
            if qty < 1:
                return None, _say("clarify", f"How many {r.top.label}?")
            action.parts.append(PartLine(r.top.id, r.top.label, qty))
        return action, None

    @staticmethod
    def _set_machine(action: Action, r: Resolution):
        action.machine_id, action.machine_label = r.top.id, r.top.label
        return None

    def _entity_problem(self, kind: str, r: Resolution, text: str):
        if r.status == "resolved":
            return None
        if r.status == "ambiguous":
            labels = [c.label for c in r.candidates[:3]]
            return _say("clarify", " or ".join(labels) + "?", candidates=[c.id for c in r.candidates[:3]])
        return _say("unknown", f"I did not catch the {kind} name. Please say it again.", unknown_kind=kind, text=text)

    # ------------------------------------------------------------------ propose
    async def propose(self, session: Session, name: str, args: dict | None, trace: TurnTrace | None = None) -> dict:
        trace = trace or TurnTrace(new_id(), name)
        try:
            out = await self._propose(session, name, args or {}, trace)
        finally:
            self.stats.record_trace(trace)
        out["trace"] = trace.summary()
        return out

    async def _propose(self, session: Session, name: str, a: dict, trace: TurnTrace) -> dict:
        if session.pending is not None:
            self._drop_pending(session, "superseded", trace.turn_id)  # a new request replaces the pending one

        with trace.stage("resolve"):
            action, problem = self._resolve_action(name, a)
        if problem:
            self.audit.log(trace.turn_id, "problem", {"name": name, "args": a, "problem": problem})
            if problem["status"] == "unknown":
                session.unknown_streak += 1
                if session.unknown_streak >= 2:  # second miss in a row: hand it to a human, write no record
                    with trace.stage("execute"):
                        self.conn.execute(
                            "INSERT OR IGNORE INTO approvals(kind,payload,idem_key,created_at,requested_by) VALUES(?,?,?,?,?)",
                            ("unknown_entity", json.dumps({"name": name, "args": a}),
                             hashlib.sha256(f"{session.id}:{trace.turn_id}".encode()).hexdigest()[:20],
                             time.time(), session.user))
                    session.unknown_streak = 0
                    return _say("pending_review", "I could not match that. I have sent it to the engineer to check.")
            return problem
        session.unknown_streak = 0

        # ---- READ tier: answer straight from live data. No second listen, no read-back.
        tier = tier_for(name, max_qty=self.cfg.max_voice_qty, quantities=[p.qty for p in action.parts])
        if tier is Tier.READ:
            with trace.stage("answer"):
                say = self._answer_read(action)
            self.audit.log(trace.turn_id, "read", {"name": name, "action": action.canonical(), "say": say})
            return _say("answer", say)

        # ---- duplicate part request check (live data)
        for p in action.parts:
            dup = self.executor.open_duplicate_part_request(p.part_id, action.machine_id)
            if dup:
                self.audit.log(trace.turn_id, "duplicate", {"part": p.part_id, "request": dup})
                where = f" for {action.machine_label}" if action.machine_id else ""
                return _say("duplicate", f"{p.part_label} is already requested{where}. Request {dup} is open.")

        # ---- second listen (usually already running, started when the utterance ended)
        verdict = "skipped"
        second = None
        if self.cfg.second_listen_enabled and self.sl:
            hint = {"machine_id": action.machine_id, "parts": [(p.part_id, p.qty) for p in action.parts]}
            with trace.stage("second_listen_wait"):
                second, state = await self._second_listen_result(session, a, hint, trace)
            if state in ("ok", "error"):
                agree = compare(action, second)
                verdict = {True: "agrees", False: "disagrees", None: "unverified"}[agree]
            else:
                verdict = {"timeout": "timeout", "no_audio": "no_audio", "disabled": "skipped"}.get(state, state)
            if verdict == "disagrees":
                self.audit.log(trace.turn_id, "second_listen_disagrees",
                               {"first": action.canonical(), "second": second.__dict__ if second else None})
                opts = [action.machine_label] if action.machine_id else []
                if second and second.machine_id and second.machine_id != action.machine_id:
                    opts.append(self.index.label("machine", second.machine_id))
                if len(opts) >= 2:
                    return _say("clarify", " or ".join(opts) + "?", reason="second_listen_disagrees")
                return _say("clarify", "I am not sure I heard that right. Please say it again.",
                            reason="second_listen_disagrees")

        # ---- risk tier is already known; build the read-back from the structured action
        with trace.stage("readback_build"):
            fp = fingerprint(action, data_version(self.conn))
            text = readback_text(action, self.cfg.confirm_word)
        session.pending = Pending(action, fp, tier, trace.turn_id, text)  # set last, synchronously
        session.readback_played = False
        session.unclear_count = 0
        with trace.stage("audit"):
            self.audit.log(trace.turn_id, "readback", {
                "action": action.canonical(), "tier": tier.value, "second_listen": verdict,
                "fingerprint": fp, "text": text, "user": session.user,
                "second_listen_raw": (second.raw if second else None)})
        trace.mark("readback_ready")
        return _say("readback", text, tier=tier.value, second_listen=verdict)

    def _answer_read(self, action: Action) -> str:
        if action.name == "check_stock":
            p = action.parts[0]
            n = self.executor.stock(p.part_id)
            return f"{p.part_label}: {n} in stock." if n else f"{p.part_label}: none in stock."
        if action.name == "list_work_orders":
            rows = self.executor.open_work_orders(action.machine_id)
            if not rows:
                return f"{action.machine_label} has no open work orders."
            items = "; ".join(r["issue"] or "no description" for r in rows[:3])
            return f"{action.machine_label} has {len(rows)} open work order{'s' if len(rows) != 1 else ''}: {items}."
        return ""

    # ------------------------------------------------------------------ worker's reply to the read-back
    async def handle_reply(self, session: Session, text: str) -> dict:
        trace = TurnTrace(new_id(), "user_reply")
        try:
            return self._handle_reply(session, text, trace)
        finally:
            self.stats.record_trace(trace)

    def _handle_reply(self, session: Session, text: str, trace: TurnTrace) -> dict:
        p = session.pending
        if p is None:
            return _say("nothing_pending", "")
        kind = confirm_mod.classify_reply(text)
        self.audit.log(p.turn_id, "reply", {"text": text, "class": kind, "readback_played": session.readback_played})

        if kind == "confirm":
            if not session.readback_played:
                # an early or filler "haan" does not count: the full read-back must finish playing first
                return _say("ignored_early", "")
            if fingerprint(p.action, data_version(self.conn)) != p.fingerprint:
                p.fingerprint = fingerprint(p.action, data_version(self.conn))
                session.readback_played = False
                self.audit.log(p.turn_id, "data_changed_reread", {})
                return _say("readback_again", "Details changed. " + p.readback)
            idem = hashlib.sha256(f"{session.id}:{p.fingerprint}".encode()).hexdigest()[:20]
            with trace.stage("execute"):
                out = self.executor.execute(p.action, idem_key=idem, user=session.user, tier=p.tier)
            session.pending = None
            self.audit.log(p.turn_id, "executed", {"result": out, "idem_key": idem})
            return _say("approval_requested" if out.get("kind") == "approval" else "executed", out["say"], result=out)

        if kind == "reject":
            self._drop_pending(session, "rejected", p.turn_id)
            return _say("cancelled", "Okay, cancelled.")

        if kind == "correct":
            self._drop_pending(session, "corrected", p.turn_id)
            return _say("correction", "",
                        instruction="The worker corrected the details. Call the proposal tool again using the "
                                    "corrected details they just said. Say nothing until the tool returns.")

        session.unclear_count += 1
        if session.unclear_count > self.cfg.max_unclear_replies:
            self._drop_pending(session, "unclear_limit", p.turn_id)
            return _say("cancelled", "I did not understand, so I cancelled it. Tell me again when ready.")
        return _say("unclear", f"Please say {self.cfg.confirm_word} to confirm, or no to cancel.")

    # ------------------------------------------------------------------ events from the audio path
    def on_playback_done(self, session: Session):
        """Client reports the read-back finished playing. Only now can a confirm count."""
        if session.pending is not None:
            session.readback_played = True
            self.audit.log(session.pending.turn_id, "readback_played", {})

    def invalidate(self, session: Session, reason: str):
        """Worker interrupted before the read-back finished (or a function call was cancelled)."""
        if session.pending is not None and not session.readback_played:
            self._drop_pending(session, reason, session.pending.turn_id)

    def _drop_pending(self, session: Session, reason: str, turn_id: str):
        self.audit.log(turn_id, "pending_dropped", {"reason": reason})
        session.pending = None
        session.readback_played = False
