"""Second listen: a separate Gemini call hears the saved audio clip again.

It sees only the candidate lists (real machines and parts) and never Live's answer, so it is an independent
reading of the same audio. Both calls are Gemini, so blind spots can be shared; the read-back is the final
safeguard. Whether the second listen reduces wrong actions enough to justify its delay is something we
MEASURE (wrong actions with and without it), not assume.

Two implementations: GeminiSecondListener (real) and MockSecondListener (tests, benchmarks, offline work).
"""
import asyncio
import io
import time
import wave
from dataclasses import dataclass, field
from typing import Protocol

from .actions import Action


@dataclass
class SecondListenResult:
    machine_id: str | None = None
    parts: list[tuple[str, int | None]] = field(default_factory=list)
    confidence: float | None = None
    latency_ms: float = 0.0
    raw: str = ""
    error: str | None = None


class SecondListener(Protocol):
    async def listen(self, pcm16_16k: bytes, machines: list[tuple[str, str]], parts: list[tuple[str, str]],
                     hint: dict) -> SecondListenResult: ...


def pcm_to_wav(pcm: bytes, rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


def compare(action: Action, result: SecondListenResult | None) -> bool | None:
    """True = agrees, False = disagrees, None = could not verify (error or timeout)."""
    if result is None or result.error:
        return None
    if action.machine_id and result.machine_id != action.machine_id:
        return False
    want = {p.part_id: p.qty for p in action.parts}
    got = {pid: q for pid, q in result.parts}
    if set(want) != set(got):
        return False
    for pid, q in want.items():
        if got[pid] is not None and got[pid] != q:
            return False
    return True


class MockSecondListener:
    """Returns whatever `fn(hint)` says; by default it agrees with the first pass. `delay_s` simulates model time."""

    def __init__(self, delay_s: float = 0.0, fn=None):
        self.delay_s = delay_s
        self.fn = fn
        self.calls = 0

    async def listen(self, pcm16_16k, machines, parts, hint):
        self.calls += 1
        t = time.perf_counter()
        if self.delay_s:
            await asyncio.sleep(self.delay_s)
        if self.fn:
            r = self.fn(hint)
        else:
            r = SecondListenResult(machine_id=hint.get("machine_id"), parts=list(hint.get("parts", [])), confidence=0.99)
        r.latency_ms = (time.perf_counter() - t) * 1000.0
        return r


PROMPT = """You are checking a short audio clip from a plant technician speaking Hinglish, Hindi, Marathi or English.
Decide which machine and which parts (with quantities) the technician is talking about.
Choose ONLY from the candidate lists below. If you cannot tell, use null. Do not guess.

MACHINES:
{machines}

PARTS:
{parts}

Return JSON: {{"machine_id": string|null, "parts": [{{"part_id": string, "quantity": integer|null}}], "confidence": number between 0 and 1}}"""


class GeminiSecondListener:
    def __init__(self, cfg, client=None):
        from google import genai
        self.cfg = cfg
        self.client = client or genai.Client()  # reads GEMINI_API_KEY / GOOGLE_API_KEY

    async def listen(self, pcm16_16k, machines, parts, hint):
        from google.genai import types
        from pydantic import BaseModel

        class _Part(BaseModel):
            part_id: str | None = None
            quantity: int | None = None

        class _Out(BaseModel):
            machine_id: str | None = None
            parts: list[_Part] = []
            confidence: float | None = None

        t = time.perf_counter()
        try:
            prompt = PROMPT.format(machines="\n".join(f"{i}: {n}" for i, n in machines),
                                   parts="\n".join(f"{i}: {n}" for i, n in parts))
            contents = [types.Part.from_bytes(data=pcm_to_wav(pcm16_16k), mime_type="audio/wav"), prompt]
            kwargs = dict(response_mime_type="application/json", response_schema=_Out, temperature=0.0)
            budget = self.cfg.second_listen_thinking_budget
            try:
                gcfg = types.GenerateContentConfig(
                    **kwargs, **({"thinking_config": types.ThinkingConfig(thinking_budget=budget)} if budget is not None else {}))
                resp = await self.client.aio.models.generate_content(
                    model=self.cfg.second_listen_model, contents=contents, config=gcfg)
            except Exception:
                if budget is None:
                    raise
                # some models reject a thinking budget: retry once with the model default
                resp = await self.client.aio.models.generate_content(
                    model=self.cfg.second_listen_model, contents=contents,
                    config=types.GenerateContentConfig(**kwargs))
            out = _Out.model_validate_json(resp.text)
            return SecondListenResult(
                machine_id=out.machine_id,
                parts=[(p.part_id, p.quantity) for p in out.parts if p.part_id],
                confidence=out.confidence, latency_ms=(time.perf_counter() - t) * 1000.0, raw=resp.text)
        except Exception as e:  # network, quota, parse: report, never raise into the audio path
            return SecondListenResult(latency_ms=(time.perf_counter() - t) * 1000.0, error=f"{type(e).__name__}: {e}")
