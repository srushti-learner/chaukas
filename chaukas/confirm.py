"""Classify the worker's reply to a read-back: confirm, reject, correct, or unclear.

"haan" is only an example word. Any of the confirm words below count, in Hinglish or English.
Anything with new numbers or new content is treated as a correction, never as a confirm.
An unclear reply is never treated as a yes.
"""
import re

from .normalize import DIGIT_WORDS, TEEN_WORDS

CONFIRM = {"haan", "han", "haa", "ha", "ji", "yes", "yeah", "yep", "ok", "okay", "confirm", "confirmed",
           "bilkul", "theek", "thik", "sahi", "right", "correct", "kar", "karo", "done", "ho", "hoy"}
REJECT = {"no", "nahi", "nahin", "nai", "nako", "galat", "wrong", "cancel", "ruko", "stop", "mat"}
FILLER = {"hai", "he", "hain", "sir", "bhai", "please", "pls", "to", "toh", "na", "ye", "yeh", "wo", "woh",
          "that", "is", "the", "it", "so", "um", "uh", "aur", "dena", "de", "do", "ek"}
# "do" and "ek" are everyday words ("kar do", "ek minute"), so they do not count as numbers here.
_NUMBER_WORDS = (set(DIGIT_WORDS) | set(TEEN_WORDS)) - {"do", "ek"}

_tok = re.compile(r"[a-z0-9]+")


def classify_reply(text: str) -> str:
    toks = _tok.findall((text or "").lower())
    if not toks:
        return "unclear"
    has_number = any(t.isdigit() or t in _NUMBER_WORDS for t in toks)
    confirm = [t for t in toks if t in CONFIRM]
    reject = [t for t in toks if t in REJECT]
    rest = [t for t in toks if t not in CONFIRM and t not in REJECT and t not in FILLER
            and not t.isdigit() and t not in _NUMBER_WORDS]
    if confirm and reject:
        return "unclear"
    if reject:
        return "correct" if (has_number or rest) else "reject"
    if confirm:
        if has_number or len(rest) >= 2:
            return "correct"
        return "unclear" if rest else "confirm"
    return "correct" if (has_number or len(rest) >= 2) else "unclear"
