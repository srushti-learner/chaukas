import json

import numpy as np
from fastapi.testclient import TestClient

from chaukas import db
from chaukas.config import Config
from chaukas.server import create_app
from chaukas.timing import LatencyStats, TurnTrace, percentile
from chaukas.vad import UtteranceBuffer


def pcm(seconds, amp):
    n = int(16000 * seconds)
    t = np.arange(n) / 16000.0
    x = (amp * np.sin(2 * np.pi * 220 * t) * 32767).astype(np.int16)
    return x.tobytes()


def feed_all(buf, audio, chunk_ms=20):
    step = int(16000 * chunk_ms / 1000) * 2
    out = []
    for i in range(0, len(audio), step):
        r = buf.feed(audio[i:i + step])
        if r:
            out.append(r)
    return out


def test_vad_detects_one_utterance_after_trailing_silence():
    b = UtteranceBuffer(Config())
    audio = pcm(0.5, 0) + pcm(0.6, 0.3) + pcm(0.5, 0)
    got = feed_all(b, audio)
    assert len(got) == 1
    secs = len(got[0]) / 2 / 16000
    assert 0.7 < secs < 1.3, secs


def test_vad_ignores_silence_and_very_short_blips():
    b = UtteranceBuffer(Config())
    assert feed_all(b, pcm(1.0, 0)) == []
    assert feed_all(UtteranceBuffer(Config()), pcm(0.5, 0) + pcm(0.06, 0.4) + pcm(0.6, 0)) == []


def test_vad_handles_odd_chunk_sizes():
    b = UtteranceBuffer(Config())
    audio = pcm(0.3, 0) + pcm(0.5, 0.3) + pcm(0.5, 0)
    got = []
    i = 0
    while i < len(audio):
        step = 2 * (137 + (i % 5) * 31)
        r = b.feed(audio[i:i + step]); i += step
        if r:
            got.append(r)
    assert len(got) == 1


def test_percentiles_and_trace_stages():
    assert percentile([1, 2, 3, 4, 5], 0.5) == 3
    st = LatencyStats()
    tr = TurnTrace("t1", "x")
    with tr.stage("a"):
        pass
    tr.add("b", 5.0)
    st.record_trace(tr)
    rep = st.report()
    assert rep["b"]["p50"] == 5.0 and "local_total" in rep


class FakeBridge:
    def __init__(self, cfg, chaukas, session, to_client):
        self.to_client, self.playback = to_client, 0
        FakeBridge.last = self

    async def run(self, audio_q):
        await self.to_client("event", {"type": "ready"})
        while True:
            chunk = await audio_q.get()
            if chunk is None:
                return
            await self.to_client("audio", chunk[::-1])

    def on_playback_done(self):
        self.playback += 1


def test_websocket_roundtrip_and_stats():
    app = create_app(Config(), bridge_factory=FakeBridge, second_listener=None, conn=db.connect(":memory:"))
    with TestClient(app) as client:
        with client.websocket_connect("/ws?user=raju") as ws:
            assert json.loads(ws.receive_text())["type"] == "ready"
            ws.send_bytes(b"\x01\x02\x03\x04")
            assert ws.receive_bytes() == b"\x04\x03\x02\x01"
            ws.send_text(json.dumps({"type": "playback_done"}))
            ws.send_text(json.dumps({"type": "client_latency", "ms": 812}))
            ws.send_bytes(b"\x05\x06")
            assert ws.receive_bytes() == b"\x06\x05"
        assert FakeBridge.last.playback == 1
        stats = client.get("/stats").json()
        assert stats["stages"]["client_speech_end_to_first_audio"]["p50"] == 812.0
        assert client.get("/").status_code == 200


def test_ws_reports_bridge_setup_error_to_browser(monkeypatch):
    """No API key (or any setup failure) must reach the browser as an error, not a silent disconnect."""
    from fastapi.testclient import TestClient
    from chaukas.config import Config
    from chaukas.server import create_app
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_GENAI_USE_VERTEXAI", raising=False)

    def broken_factory(*a, **k):
        raise ValueError("No API key was provided.")

    app = create_app(Config(db_path=":memory:"), bridge_factory=broken_factory, second_listener=None)
    with TestClient(app) as c:
        with c.websocket_connect("/ws") as ws:
            m = ws.receive_json()
    assert m["type"] == "error"
    assert "GEMINI_API_KEY" in m["message"]
