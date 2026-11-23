"""Bridge between one worker's audio stream and one Gemini Live session.

Gemini Live understands the speech and PROPOSES actions through function calls. Every call is answered by the
Chaukas pipeline; Live is told to say the `say` text word for word. Live never executes anything.

STATUS: written against the google-genai Live API from its docs, but NOT yet run against the real service
(no API key was available when this was written). Day 1 job: run it, then fix whatever the real API does
differently (message shapes, model name, tool-call timing). The pipeline underneath is tested.

LATENCY notes:
  * One persistent WebSocket per worker; audio is forwarded as it arrives (no buffering except the tiny VAD frame).
  * The speculative second listen is started from here when the gateway VAD sees the utterance end.
  * Per-turn timings are pushed to the client as events and aggregated in /stats.
"""
import asyncio
import time

from .pipeline import Chaukas, Clip, Session, new_id
from .timing import TurnTrace
from .vad import UtteranceBuffer

SYSTEM_INSTRUCTION = """You are Chaukas, a voice assistant for plant technicians. The worker may speak Hinglish, Hindi, Marathi or English, in a noisy place.

Rules:
1. For every request, call the matching tool. Pass the machine and part names EXACTLY as the worker said them. Never invent or guess IDs, and never fix a name yourself.
2. You never confirm or perform an action yourself. After a tool returns, say its `say` text word for word and nothing else. If `say` is empty, stay silent.
3. If the tool result has an `instruction`, follow it.
4. When the worker answers a read-back (yes, no, or a correction), call user_reply with their words.
5. Keep every spoken reply short."""


def _obj(props: dict, required: list[str]) -> dict:
    return {"type": "object", "properties": props, "required": required}


_S = {"type": "string"}
_PARTS = {"type": "array", "items": _obj({"part": _S, "quantity": {"type": "integer"}}, ["part", "quantity"])}

TOOLS = [
    ("report_breakdown", "Worker reports a machine problem. Optionally includes spare parts needed.",
     _obj({"machine": _S, "issue": _S, "parts": _PARTS}, ["machine", "issue"])),
    ("request_part", "Worker asks for a spare part.",
     _obj({"part": _S, "quantity": {"type": "integer"}, "machine": _S}, ["part", "quantity"])),
    ("check_stock", "Worker asks how much stock of a part there is.", _obj({"part": _S}, ["part"])),
    ("list_work_orders", "Worker asks what work orders are open on a machine.", _obj({"machine": _S}, ["machine"])),
    ("request_lockout", "Worker wants a lockout or other safety-critical step on a machine.",
     _obj({"machine": _S}, ["machine"])),
    ("user_reply", "Worker's spoken reply to a read-back: yes, no or a correction. Pass their words.",
     _obj({"text": _S}, ["text"])),
]


class LiveBridge:
    def __init__(self, cfg, chaukas: Chaukas, session: Session, to_client, client=None):
        from google import genai
        self.cfg = cfg
        self.chaukas = chaukas
        self.session = session
        self.to_client = to_client  # async fn(kind: "audio"|"event", payload)
        self.client = client or genai.Client()
        self.live = None
        self.vad = UtteranceBuffer(cfg)
        self._calls: dict[str, asyncio.Task] = {}
        self._user_text = ""
        self._stop = False
        self._awaiting_readback_audio = False
        self._readback_audio_started = False
        self._t_tool_response: float | None = None
        self._t_last_audio_in: float | None = None
        self._first_audio_reported = True

    # ------------------------------------------------------------------ config
    def _live_config(self):
        from google.genai import types
        sens_s = getattr(types.StartSensitivity, f"START_SENSITIVITY_{self.cfg.vad_start_sensitivity}")
        sens_e = getattr(types.EndSensitivity, f"END_SENSITIVITY_{self.cfg.vad_end_sensitivity}")
        kw = dict(
            response_modalities=["AUDIO"],
            system_instruction=SYSTEM_INSTRUCTION,
            tools=[types.Tool(function_declarations=[
                types.FunctionDeclaration(name=n, description=d, parameters_json_schema=s) for n, d, s in TOOLS])],
            realtime_input_config=types.RealtimeInputConfig(
                automatic_activity_detection=types.AutomaticActivityDetection(
                    start_of_speech_sensitivity=sens_s, end_of_speech_sensitivity=sens_e,
                    prefix_padding_ms=self.cfg.vad_prefix_ms, silence_duration_ms=self.cfg.vad_silence_ms)),
            input_audio_transcription=types.AudioTranscriptionConfig(),
            output_audio_transcription=types.AudioTranscriptionConfig(),
        )
        if self.cfg.voice:
            kw["speech_config"] = types.SpeechConfig(voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=self.cfg.voice)))
        if hasattr(types, "ContextWindowCompressionConfig"):  # lets audio sessions run past the default limit
            kw["context_window_compression"] = types.ContextWindowCompressionConfig(sliding_window=types.SlidingWindow())
        return types.LiveConnectConfig(**kw)

    # ------------------------------------------------------------------ run
    async def run(self, audio_q: asyncio.Queue):
        async with self.client.aio.live.connect(model=self.cfg.live_model, config=self._live_config()) as live:
            self.live = live
            await self.to_client("event", {"type": "ready", "model": self.cfg.live_model})
            pump_in = asyncio.create_task(self._pump_in(audio_q))
            pump_out = asyncio.create_task(self._pump_out())
            done, pending = await asyncio.wait({pump_in, pump_out}, return_when=asyncio.FIRST_COMPLETED)
            for t in pending:
                t.cancel()
            for t in done:
                t.result()

    async def _pump_in(self, audio_q: asyncio.Queue):
        from google.genai import types
        while True:
            chunk = await audio_q.get()
            if chunk is None:
                self._stop = True
                return
            self._t_last_audio_in = time.perf_counter()
            self.session.last_audio_in = self._t_last_audio_in
            utt = self.vad.feed(chunk)
            if utt:
                task = self.chaukas.start_second_listen(utt) if self.chaukas.speculative_ok() else None
                self.session.utterance = Clip(utt, task)
                self._first_audio_reported = False
            await self.live.send_realtime_input(audio=types.Blob(data=chunk, mime_type="audio/pcm;rate=16000"))

    async def _pump_out(self):
        while not self._stop:
            async for msg in self.live.receive():  # the SDK iterator ends after each turn: loop again
                await self._on_message(msg)

    # ------------------------------------------------------------------ messages from Live
    async def _on_message(self, msg):
        sc = msg.server_content
        if sc is not None:
            if sc.model_turn and sc.model_turn.parts:
                for part in sc.model_turn.parts:
                    data = getattr(getattr(part, "inline_data", None), "data", None)
                    if data:
                        await self._on_audio(data)
            if sc.input_transcription and sc.input_transcription.text:
                self._user_text += sc.input_transcription.text
                await self.to_client("event", {"type": "user_text", "text": sc.input_transcription.text})
            if sc.output_transcription and sc.output_transcription.text:
                await self.to_client("event", {"type": "assistant_text", "text": sc.output_transcription.text})
            if sc.interrupted:
                self.chaukas.invalidate(self.session, "interrupted_during_readback")
                self._awaiting_readback_audio = self._readback_audio_started = False
                await self.to_client("event", {"type": "interrupted"})
            if sc.turn_complete:
                self._user_text = ""
                await self.to_client("event", {"type": "turn_complete"})
        if msg.tool_call and msg.tool_call.function_calls:
            for fc in msg.tool_call.function_calls:
                self._calls[fc.id] = asyncio.create_task(self._handle_call(fc))
        if msg.tool_call_cancellation and msg.tool_call_cancellation.ids:
            for cid in msg.tool_call_cancellation.ids:
                t = self._calls.pop(cid, None)
                if t:
                    t.cancel()
            self.chaukas.invalidate(self.session, "tool_call_cancelled")
        vs = getattr(msg, "voice_activity_detection_signal", None) or getattr(msg, "voice_activity", None)
        if vs is not None:  # logged for Day 1 exploration: does Live report speech start and end?
            await self.to_client("event", {"type": "live_vad", "raw": str(vs)})
        if msg.go_away:
            await self.to_client("event", {"type": "go_away", "raw": str(msg.go_away)})

    async def _on_audio(self, data: bytes):
        if self._awaiting_readback_audio:
            self._awaiting_readback_audio = False
            self._readback_audio_started = True
        now = time.perf_counter()
        if self._t_tool_response is not None:
            ms = (now - self._t_tool_response) * 1000.0
            self._t_tool_response = None
            self.chaukas.stats.record("tool_response_to_first_audio", ms)
            await self.to_client("event", {"type": "latency", "name": "tool_response_to_first_audio", "ms": round(ms, 1)})
        await self.to_client("audio", data)

    async def _handle_call(self, fc):
        from google.genai import types
        t_recv = time.perf_counter()
        trace = TurnTrace(new_id(), fc.name)
        if self._t_last_audio_in is not None:
            # Time since we last forwarded audio: end-of-speech wait plus Live's own time to emit the call.
            trace.notes["since_last_audio_in_ms"] = round((t_recv - self._t_last_audio_in) * 1000.0, 1)
            self.chaukas.stats.record("since_last_audio_to_tool_call", (t_recv - self._t_last_audio_in) * 1000.0)
        args = dict(fc.args or {})
        try:
            if fc.name == "user_reply":
                out = await self.chaukas.handle_reply(self.session, args.get("text") or self._user_text)
            else:
                out = await self.chaukas.propose(self.session, fc.name, args, trace)
            resp = {k: out[k] for k in ("status", "say", "instruction") if k in out}
            if out.get("status") == "readback":
                self._awaiting_readback_audio = True
                self._readback_audio_started = False
            self._t_tool_response = time.perf_counter()
            await self.live.send_tool_response(function_responses=[
                types.FunctionResponse(id=fc.id, name=fc.name, response=resp)])
            await self.to_client("event", {"type": "trace", "call": fc.name, "status": out.get("status"),
                                           "say": out.get("say"), "trace": out.get("trace")})
        except asyncio.CancelledError:
            raise  # Live cancelled the call (the worker spoke again): send nothing
        finally:
            self._calls.pop(fc.id, None)

    # ------------------------------------------------------------------ from the browser
    def on_playback_done(self):
        """Browser says its audio queue drained after a model turn. Counts only if read-back audio actually played."""
        if self._readback_audio_started:
            self._readback_audio_started = False
            self.chaukas.on_playback_done(self.session)
