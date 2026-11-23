"""All tunable settings in one place. Everything can be overridden with environment variables.

Latency-relevant knobs are marked LATENCY. Model names change often across Google's docs:
confirm LIVE_MODEL and SECOND_LISTEN_MODEL on Day 1 (see docs/LATENCY.md).
"""
import os
from dataclasses import dataclass, field


def _env(name, default):
    return os.getenv(name, default)


def _bool(name, default):
    return _env(name, str(default)).strip().lower() in ("1", "true", "yes", "on")


def _int(name, default):
    return int(_env(name, str(default)))


def _float(name, default):
    return float(_env(name, str(default)))


@dataclass
class Config:
    # --- models (confirm on Day 1)
    live_model: str = "gemini-3.8-live"
    second_listen_model: str = "gemini-flash-latest"
    voice: str = ""  # empty = model default

    # --- LATENCY: end-of-speech detection on the Live session. The server default wait is
    # reported to be long; these aggressive values are a starting point to tune against
    # cut-off complaints from slow speakers.
    vad_start_sensitivity: str = "HIGH"
    vad_end_sensitivity: str = "HIGH"
    vad_silence_ms: int = 400
    vad_prefix_ms: int = 20

    # --- LATENCY: second listen
    second_listen_enabled: bool = True
    # Start the second listen when OUR light VAD sees the utterance end, in parallel with Live,
    # instead of waiting for Live's tool call. Costs one extra Flash call on read-only requests.
    speculative_second_listen: bool = True
    second_listen_timeout_s: float = 2.5
    # "full" sends every machine/part as candidates (independent check); "shortlist" sends the
    # top-N fuzzy matches (smaller prompt, weaker independence). Use shortlist if lists grow.
    second_listen_candidates: str = "full"
    shortlist_size: int = 8
    # Thinking budget for the second listen call; 0 = off (faster). None = model default.
    second_listen_thinking_budget: int | None = 0

    # --- gateway-side utterance detection (for the speculative second listen)
    gw_vad_frame_ms: int = 20
    gw_vad_threshold: float = 0.015  # RMS on float samples in [-1, 1]; tune with real noise
    gw_vad_end_silence_ms: int = 300
    gw_vad_min_speech_ms: int = 200

    # --- policy
    max_voice_qty: int = 20  # larger quantities are treated as safety-critical (need approval)
    confirm_word: str = "haan"
    max_unclear_replies: int = 2

    # --- storage
    db_path: str = "chaukas.db"

    @classmethod
    def from_env(cls) -> "Config":
        d = cls()
        d.live_model = _env("LIVE_MODEL", d.live_model)
        d.second_listen_model = _env("SECOND_LISTEN_MODEL", d.second_listen_model)
        d.voice = _env("LIVE_VOICE", d.voice)
        d.vad_start_sensitivity = _env("VAD_START_SENSITIVITY", d.vad_start_sensitivity).upper()
        d.vad_end_sensitivity = _env("VAD_END_SENSITIVITY", d.vad_end_sensitivity).upper()
        d.vad_silence_ms = _int("VAD_SILENCE_MS", d.vad_silence_ms)
        d.vad_prefix_ms = _int("VAD_PREFIX_MS", d.vad_prefix_ms)
        d.second_listen_enabled = _bool("SECOND_LISTEN", d.second_listen_enabled)
        d.speculative_second_listen = _bool("SPECULATIVE_SECOND_LISTEN", d.speculative_second_listen)
        d.second_listen_timeout_s = _float("SECOND_LISTEN_TIMEOUT_S", d.second_listen_timeout_s)
        d.second_listen_candidates = _env("SECOND_LISTEN_CANDIDATES", d.second_listen_candidates)
        d.shortlist_size = _int("SHORTLIST_SIZE", d.shortlist_size)
        tb = _env("SECOND_LISTEN_THINKING_BUDGET", "")
        if tb != "":
            d.second_listen_thinking_budget = None if tb.lower() == "none" else int(tb)
        d.gw_vad_threshold = _float("GW_VAD_THRESHOLD", d.gw_vad_threshold)
        d.gw_vad_end_silence_ms = _int("GW_VAD_END_SILENCE_MS", d.gw_vad_end_silence_ms)
        d.max_voice_qty = _int("MAX_VOICE_QTY", d.max_voice_qty)
        d.confirm_word = _env("CONFIRM_WORD", d.confirm_word)
        d.db_path = _env("CHAUKAS_DB", d.db_path)
        return d
