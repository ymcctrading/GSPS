"""Made-up futures for tests. No market data is read anywhere in these tests."""
import datetime as dt

import numpy as np

from src047p.engine import Config, Engine, Universe
from src047p.market import EPOCH, Contract, Market, Spec

START = dt.date(2010, 1, 4)            # a Monday


def weekdays(n, start=START):
    out, d = [], start
    while len(out) < n:
        if d.weekday() < 5:
            out.append(d)
        d += dt.timedelta(days=1)
    return out


def contract(name, rows, last_trade=None, volume=1000.0, start=START, bars=None, first_notice=None):
    """rows: (open, high, low, close) per day; bars: {day number: [(open, high, low), ...]}."""
    ds = weekdays(len(rows), start)
    a = np.array(rows, float)
    bb = None
    if bars:
        bb = [None] * len(rows)
        for i, bs in bars.items():
            bb[i] = np.array([((ds[i].toordinal() - EPOCH) * 24 + k, *b) for k, b in enumerate(bs)], float)
    vol = np.full(len(rows), volume) if np.isscalar(volume) else np.asarray(volume, float)
    return Contract(name, ds, a[:, 0], a[:, 1], a[:, 2], a[:, 3], vol, last_trade or ds[-1] + dt.timedelta(days=400),
                    first_notice, bb)


def flat(n, high, width):
    """n equal bars; true range is `width` on each, so N is exactly `width`."""
    return [(high - width / 2, high, high - width, high - width / 2)] * n


def spec(sym="CL", point=1000.0, tick=0.01, close=None, loose=None):
    return Spec(sym, point, tick, close or sym, loose or sym)


def engine(markets, slippage=False, **kw):
    return Engine(Universe(markets, slippage), Config(slippage=slippage, **kw))


def walk(e, upto):
    """Run days up to and including calendar position `upto`, leaving positions open."""
    for d in e.cal[:upto + 1]:
        e.day(d)
    return e


def until(markets, end):
    """The same markets with every bar after `end` removed."""
    out = []
    for m in markets:
        cs = []
        for c in m.contracts:
            k = sum(d <= end for d in c.dates)
            if k:
                cs.append(Contract(c.name, c.dates[:k], c.open[:k], c.high[:k], c.low[:k], c.close[:k], c.volume[:k],
                                   c.last_trade, c.first_notice, None if c.bars is None else c.bars[:k], c.tick))
        out.append(Market(m.spec, cs))
    return out


def random_universe(seed, n=700, syms=("CL", "HO", "GC", "SI", "HG", "ZB"), hours=6, life=300, every=60):
    """Several markets of overlapping contract months on random walks, with intraday bars."""
    rng = np.random.default_rng(seed)
    groups = {"CL": ("en", "CL"), "HO": ("en", "HO"), "GC": ("pm", "met"), "SI": ("pm", "met"), "HG": ("HG", "met")}
    ds = weekdays(n)
    markets = []
    for j, s in enumerate(syms):
        steps = np.round(rng.standard_t(4, size=(n, hours)) * 0.35 + np.repeat(rng.normal(0, .12, n // 50 + 1), 50)[:n, None], 2)
        path = 2000 + np.cumsum(steps).reshape(n, hours)
        cs = []
        for q, a in enumerate(range(0, n, every)):
            b = min(n, a + life)
            bars, rows = [], []
            off = 0.5 * q
            for i in range(a, b):
                prev = (path[i - 1, -1] if i else 2000.0) + off
                bs = []
                for k in range(hours):
                    o = prev if k else prev + round(float(rng.normal(0, .2)), 2)
                    c = path[i, k] + off
                    w1, w2 = np.round(np.abs(rng.normal(0, .15, 2)), 2)
                    bs.append(((ds[i].toordinal() - EPOCH) * 24 + k, o, max(o, c) + w1, min(o, c) - w2))
                    prev = c
                bars.append(np.array(bs))
                rows.append((bs[0][1], max(x[2] for x in bs), min(x[3] for x in bs), prev))
            r = np.array(rows)
            age = np.arange(b - a)
            vol = np.interp(age, [0, life - every - 20, life - 20, life], [1, 1000, 1000, 1])
            end = ds[b - 1] if b - a == life else ds[b - 1] + dt.timedelta(days=200)
            cs.append(Contract(f"{s}{q}", ds[a:b], r[:, 0], r[:, 1], r[:, 2], r[:, 3], vol, end, None, bars))
        g = groups.get(s, (s, s))
        markets.append(Market(Spec(s, 1000.0, 0.01, *g), cs))
    return markets
