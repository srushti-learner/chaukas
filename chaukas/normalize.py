"""Turn spoken text into a comparable form: lowercase, number words to digits, a phonetic skeleton.

Hindi and English number words are mapped to digits so "chhe do shunya paanch" and "six two zero five"
both become "6205". Teen words ("chaudah", "fourteen") become 14. Everything else passes through, and
the fuzzy and phonetic matching in resolve.py absorbs spelling differences.
"""
import re
from functools import lru_cache

from rapidfuzz import fuzz, process

DIGIT_WORDS = {
    "zero": 0, "shunya": 0, "sifar": 0,
    "ek": 1, "one": 1,
    "do": 2, "two": 2,
    "teen": 3, "three": 3,
    "char": 4, "chaar": 4, "four": 4,
    "paanch": 5, "panch": 5, "five": 5,
    "chhe": 6, "chhah": 6, "che": 6, "six": 6,
    "saat": 7, "seven": 7,
    "aath": 8, "eight": 8,
    "nau": 9, "nine": 9,
}
TEEN_WORDS = {
    "das": 10, "ten": 10, "gyarah": 11, "eleven": 11, "barah": 12, "twelve": 12,
    "terah": 13, "thirteen": 13, "chaudah": 14, "fourteen": 14, "pandrah": 15, "fifteen": 15,
    "solah": 16, "sixteen": 16, "satrah": 17, "seventeen": 17, "atharah": 18, "eighteen": 18,
    "unnis": 19, "nineteen": 19, "bees": 20, "twenty": 20, "pachaas": 50, "fifty": 50,
}

_FUZZY_NUMBER_WORDS = {**{w: str(v) for w, v in TEEN_WORDS.items() if len(w) >= 5},
                       **{w: str(v) for w, v in DIGIT_WORDS.items() if len(w) >= 5}}
_FUZZY_KEYS = list(_FUZZY_NUMBER_WORDS)


@lru_cache(maxsize=4096)
def _fuzzy_number(tok: str) -> str | None:
    """Spelling variants of longer number words ("chauda" for "chaudah"). Short words must match exactly."""
    if len(tok) < 5 or not tok.isalpha():
        return None
    hit = process.extractOne(tok, _FUZZY_KEYS, scorer=fuzz.ratio, score_cutoff=85)
    return _FUZZY_NUMBER_WORDS[hit[0]] if hit else None


_split_alpha_digit = re.compile(r"(?<=[a-z])(?=\d)|(?<=\d)(?=[a-z])")
_non_word = re.compile(r"[^a-z0-9\s]+")
_ws = re.compile(r"\s+")


def normalize(text: str) -> str:
    t = text.lower().strip()
    t = _non_word.sub(" ", t)
    t = _ws.sub(" ", t)
    t = _split_alpha_digit.sub(" ", t)
    out: list[str] = []
    digit_run: list[str] = []

    def flush():
        if digit_run:
            out.append("".join(digit_run))
            digit_run.clear()

    for tok in t.split():
        if tok in TEEN_WORDS:
            flush()
            out.append(str(TEEN_WORDS[tok]))
        elif tok in DIGIT_WORDS:
            digit_run.append(str(DIGIT_WORDS[tok]))
        elif tok.isdigit():
            digit_run.append(tok)
        else:
            fz = _fuzzy_number(tok)
            if fz is not None:
                flush()
                out.append(fz)
            else:
                flush()
                out.append(tok)
    flush()
    return " ".join(out)


_PHON_MAP = [("chh", "c"), ("ch", "c"), ("sh", "s"), ("kh", "k"), ("gh", "g"), ("ph", "f"), ("th", "t"),
             ("dh", "d"), ("bh", "b"), ("oo", "u"), ("ee", "i"), ("aa", "a"), ("w", "v"), ("z", "j"), ("q", "k")]


def _phon_token(tok: str) -> str:
    if tok.isdigit():
        return tok
    for a, b in _PHON_MAP:
        tok = tok.replace(a, b)
    if not tok:
        return tok
    head, rest = tok[0], tok[1:]
    rest = re.sub(r"[aeiouyh]", "", rest)  # drop vowels after the first letter
    s = head + rest
    return re.sub(r"(.)\1+", r"\1", s)  # collapse repeats


def phonetic_key(text: str) -> str:
    return " ".join(_phon_token(t) for t in normalize(text).split())


_num_re = re.compile(r"\d+")


def numbers(text_norm: str) -> tuple[str, ...]:
    return tuple(_num_re.findall(text_norm))
