"""Light energy-based utterance detector on the gateway.

Purpose: know when an utterance ENDED so the second listen can start in parallel with Live (speculatively),
instead of waiting for Live's tool call. It is deliberately simple. The threshold must be tuned against real
plant noise; in loud places a plain energy threshold will misfire, so keep it behind a config flag and compare.
"""
from collections import deque

import numpy as np


class UtteranceBuffer:
    def __init__(self, cfg, sample_rate: int = 16000, preroll_ms: int = 200, max_utterance_s: float = 15.0):
        self.cfg = cfg
        self.sr = sample_rate
        self.frame_bytes = int(sample_rate * cfg.gw_vad_frame_ms / 1000) * 2
        self.frame_ms = cfg.gw_vad_frame_ms
        self._rem = b""
        self._pre = deque(maxlen=max(1, preroll_ms // self.frame_ms))
        self._frames: list[bytes] = []
        self._in = False
        self._speech_ms = 0
        self._silence_ms = 0
        self._max_frames = int(max_utterance_s * 1000 / self.frame_ms)

    def _rms(self, frame: bytes) -> float:
        x = np.frombuffer(frame, dtype=np.int16).astype(np.float32) / 32768.0
        return float(np.sqrt(np.mean(x * x))) if x.size else 0.0

    def feed(self, pcm: bytes) -> bytes | None:
        """Feed PCM16 mono audio. Returns the finished utterance (PCM16 bytes) when its end is detected."""
        data = self._rem + pcm
        n = len(data) // self.frame_bytes
        self._rem = data[n * self.frame_bytes:]
        finished = None
        for i in range(n):
            f = data[i * self.frame_bytes:(i + 1) * self.frame_bytes]
            voiced = self._rms(f) >= self.cfg.gw_vad_threshold
            if not self._in:
                if voiced:
                    self._in = True
                    self._frames = list(self._pre) + [f]
                    self._speech_ms = self.frame_ms
                    self._silence_ms = 0
                else:
                    self._pre.append(f)
                continue
            self._frames.append(f)
            if voiced:
                self._speech_ms += self.frame_ms
                self._silence_ms = 0
            else:
                self._silence_ms += self.frame_ms
            ended = self._silence_ms >= self.cfg.gw_vad_end_silence_ms or len(self._frames) >= self._max_frames
            if ended:
                if self._speech_ms >= self.cfg.gw_vad_min_speech_ms:
                    finished = b"".join(self._frames)
                self._in = False
                self._frames = []
                self._pre.clear()
        return finished
