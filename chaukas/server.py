"""FastAPI gateway: browser <-> Chaukas <-> Gemini Live.

Run:  uvicorn chaukas.server:create_app --factory --host 0.0.0.0 --port 8080
WebSocket /ws?user=raju
  browser -> server: binary = PCM16 mono 16 kHz audio; text JSON = {"type":"playback_done"} or
                     {"type":"client_latency","ms":123}
  server -> browser: binary = PCM16 mono 24 kHz audio; text JSON events (trace, interrupted, turn_complete, ...)
GET /stats   rolling p50 / p95 / p99 per stage
GET /audit/{turn_id}   the audit trace of one turn
"""
import asyncio
import json
import logging
import os
from pathlib import Path

from fastapi import FastAPI, WebSocket
from fastapi.responses import FileResponse, JSONResponse

from . import db as dbm
from . import seed as seedm
from .config import Config
from .pipeline import Chaukas, Session
from .resolve import AliasIndex
from .timing import LatencyStats

log = logging.getLogger("chaukas")
CLIENT_DIR = Path(__file__).resolve().parent.parent / "client"


def _has_credentials() -> bool:
    return bool(os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or os.getenv("GOOGLE_GENAI_USE_VERTEXAI"))


def _default_second_listener(cfg):
    if not _has_credentials():
        log.warning("No Gemini credentials found: the second listen is DISABLED (not mocked).")
        return None
    from .second_listen import GeminiSecondListener
    return GeminiSecondListener(cfg)


def create_app(cfg: Config | None = None, bridge_factory=None, second_listener="auto", conn=None) -> FastAPI:
    cfg = cfg or Config.from_env()
    conn = conn or dbm.connect(cfg.db_path)
    seedm.seed(conn)
    index = AliasIndex.from_db(conn)
    sl = _default_second_listener(cfg) if second_listener == "auto" else second_listener
    stats = LatencyStats()
    chaukas = Chaukas(cfg, conn, index, sl, stats)

    if bridge_factory is None:
        def bridge_factory(cfg_, chaukas_, session_, to_client_):
            from .live_bridge import LiveBridge
            return LiveBridge(cfg_, chaukas_, session_, to_client_)

    app = FastAPI(title="Chaukas")
    app.state.chaukas = chaukas

    @app.get("/")
    async def home():
        return FileResponse(CLIENT_DIR / "index.html")

    @app.get("/stats")
    async def get_stats():
        return JSONResponse({"stages": stats.report(), "config": {
            "live_model": cfg.live_model, "second_listen": cfg.second_listen_enabled and sl is not None,
            "speculative": chaukas.speculative_ok(), "vad_silence_ms": cfg.vad_silence_ms}})

    @app.get("/audit/{turn_id}")
    async def get_audit(turn_id: str):
        return JSONResponse(chaukas.audit.for_turn(turn_id))

    @app.websocket("/ws")
    async def ws(websocket: WebSocket, user: str = "raju"):
        await websocket.accept()
        session = Session(user=user)
        audio_q: asyncio.Queue = asyncio.Queue(maxsize=400)
        dropped = 0

        async def to_client(kind, payload):
            if kind == "audio":
                await websocket.send_bytes(payload)
            else:
                await websocket.send_text(json.dumps(payload, default=str))

        try:
            bridge = bridge_factory(cfg, chaukas, session, to_client)
        except Exception as e:  # e.g. no API key: tell the browser why, then close
            log.exception("bridge setup failed")
            msg = f"{type(e).__name__}: {e}"
            if not _has_credentials():
                msg = ("No Gemini API key on the server. Stop the server, run "
                       "`export GEMINI_API_KEY=...` (key from aistudio.google.com), then start it again.")
            await to_client("event", {"type": "error", "message": msg})
            await websocket.close()
            return

        async def run_bridge():
            try:
                await bridge.run(audio_q)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # surface to the browser instead of dying silently
                log.exception("bridge failed")
                try:
                    await to_client("event", {"type": "error", "message": f"{type(e).__name__}: {e}"})
                except Exception:
                    pass

        runner = asyncio.create_task(run_bridge())
        try:
            while True:
                msg = await websocket.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    try:
                        audio_q.put_nowait(msg["bytes"])
                    except asyncio.QueueFull:
                        dropped += 1  # never let a slow backend build a growing audio delay
                elif msg.get("text"):
                    ctrl = json.loads(msg["text"])
                    if ctrl.get("type") == "playback_done" and hasattr(bridge, "on_playback_done"):
                        bridge.on_playback_done()
                    elif ctrl.get("type") == "client_latency":
                        stats.record("client_speech_end_to_first_audio", float(ctrl.get("ms", 0)))
        finally:
            try:
                audio_q.put_nowait(None)
            except asyncio.QueueFull:
                pass
            runner.cancel()
            if dropped:
                log.warning("dropped %d audio chunks (backend too slow)", dropped)

    return app

