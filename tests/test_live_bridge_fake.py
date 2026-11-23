"""Exercise live_bridge.py against a scripted fake of the Live session (NOT the real service).
This checks our own handling logic: tool-call round trip, read-back gating, interruption, cancellation."""
import asyncio
from types import SimpleNamespace as NS

from chaukas.live_bridge import LiveBridge
from chaukas.pipeline import Clip


class FakeLive:
    def __init__(self):
        self.tool_responses, self.audio_in = [], []

    async def send_tool_response(self, function_responses):
        self.tool_responses.extend(function_responses)

    async def send_realtime_input(self, audio=None, **kw):
        self.audio_in.append(audio)


def make_bridge(make):
    c, s = make()
    sent = []

    async def to_client(kind, payload):
        sent.append((kind, payload))

    b = LiveBridge(c.cfg, c, s, to_client, client=object())
    b.live = FakeLive()
    return b, c, s, sent


def call(fid, name, args):
    return NS(server_content=None, tool_call=NS(function_calls=[NS(id=fid, name=name, args=args)]),
              tool_call_cancellation=None, go_away=None)


def content(**kw):
    base = dict(model_turn=None, input_transcription=None, output_transcription=None, interrupted=False,
                turn_complete=False)
    base.update(kw)
    return NS(server_content=NS(**base), tool_call=None, tool_call_cancellation=None, go_away=None)


BREAKDOWN = {"machine": "press 14", "issue": "hydraulic leak", "parts": [{"part": "bearing 6205", "quantity": 2}]}


async def settle(b):
    await asyncio.gather(*list(b._calls.values()), return_exceptions=True)


def test_tool_call_round_trip_and_readback_gating(make, conn):
    async def go():
        b, c, s, sent = make_bridge(make)
        await b._on_message(call("c1", "report_breakdown", BREAKDOWN))
        await settle(b)
        fr = b.live.tool_responses[-1]
        assert fr.id == "c1" and fr.name == "report_breakdown"
        assert fr.response["status"] == "readback" and "Hydraulic Press 14" in fr.response["say"]
        assert s.pending is not None
        # the browser reports "playback done" BEFORE any read-back audio arrived: must not count
        b.on_playback_done()
        assert s.readback_played is False
        # read-back audio arrives, then the browser reports playback done
        await b._on_message(NS(server_content=NS(
            model_turn=NS(parts=[NS(inline_data=NS(data=b"\x00\x01"))]), input_transcription=None,
            output_transcription=None, interrupted=False, turn_complete=False),
            tool_call=None, tool_call_cancellation=None, go_away=None))
        assert ("audio", b"\x00\x01") in sent
        b.on_playback_done()
        assert s.readback_played is True
        # worker says haan: Live calls user_reply
        await b._on_message(call("c2", "user_reply", {"text": "haan"}))
        await settle(b)
        assert b.live.tool_responses[-1].response["status"] == "executed"
        assert conn.execute("select count(*) c from work_orders").fetchone()["c"] == 1
    asyncio.run(go())


def test_interrupt_during_readback_invalidates(make, conn):
    async def go():
        b, c, s, sent = make_bridge(make)
        await b._on_message(call("c1", "report_breakdown", BREAKDOWN))
        await settle(b)
        assert s.pending is not None
        await b._on_message(content(interrupted=True))
        assert s.pending is None
        assert any(k == "event" and p.get("type") == "interrupted" for k, p in sent)
    asyncio.run(go())


def test_cancelled_call_sends_no_response_and_sets_nothing(make):
    async def go():
        b, c, s, sent = make_bridge(make)
        slow = asyncio.Event()

        async def slow_listen(*a, **k):
            await slow.wait()
        c.sl.listen = slow_listen  # second listen never finishes
        s.utterance = Clip(pcm=b"\x00" * 3200)
        await b._on_message(call("c1", "report_breakdown", BREAKDOWN))
        await asyncio.sleep(0.05)
        assert "c1" in b._calls
        await b._on_message(NS(server_content=None, tool_call=None, go_away=None,
                               tool_call_cancellation=NS(ids=["c1"])))
        await asyncio.sleep(0.05)
        assert b.live.tool_responses == [] and s.pending is None and "c1" not in b._calls
    asyncio.run(go())


def test_vad_and_audio_forwarding(make):
    async def go():
        b, c, s, sent = make_bridge(make)
        import numpy as np
        t = np.arange(16000) / 16000.0
        voiced = (0.3 * np.sin(2 * np.pi * 220 * t) * 32767).astype("int16").tobytes()
        silence = b"\x00" * 16000 * 2
        q: asyncio.Queue = asyncio.Queue()
        step = 640
        audio = silence[:6400] + voiced[:19200] + silence[:19200]
        for i in range(0, len(audio), step):
            q.put_nowait(audio[i:i + step])
        q.put_nowait(None)
        await b._pump_in(q)
        assert len(b.live.audio_in) == (len(audio) + step - 1) // step
        assert s.utterance is not None and s.utterance.task is not None  # speculative second listen started
        await s.utterance.task
    asyncio.run(go())
