import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from chaukas import db, seed  # noqa: E402
from chaukas.config import Config  # noqa: E402
from chaukas.pipeline import Chaukas, Clip, Session  # noqa: E402
from chaukas.resolve import AliasIndex  # noqa: E402
from chaukas.second_listen import MockSecondListener  # noqa: E402


@pytest.fixture
def conn():
    c = db.connect(":memory:")
    seed.seed(c)
    return c


@pytest.fixture
def index(conn):
    return AliasIndex.from_db(conn)


@pytest.fixture
def make(conn, index):
    def _make(listener=None, **cfg_kw):
        cfg = Config()
        for k, v in cfg_kw.items():
            setattr(cfg, k, v)
        sl = MockSecondListener() if listener is None else listener
        c = Chaukas(cfg, conn, index, sl)
        s = Session()
        s.utterance = Clip(pcm=b"\x00" * 3200)
        return c, s
    return _make
