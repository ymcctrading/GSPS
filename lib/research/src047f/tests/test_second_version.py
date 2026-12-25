"""The same rules written a second time, plainly and without any of the engine's code, for one market and one contract.
Daily equity must agree to a tenth of a cent on every day."""
import datetime as dt

import pytest

from src047f.engine import Config, Engine, Universe
from .synthetic import random_universe


class Plain:
    def __init__(self, c, system, whipsaw, tick=0.01, point=1000.0, commission=3.0):
        self.c, self.system, self.wh = c, system, whipsaw
        self.tick, self.point, self.comm = tick, point, commission
        self.bank = 1_000_000.0
        self.units, self.waiting, self.side, self.n, self.last = [], [], 0, 0.0, 0.0      # side 0 = flat
        self.size = 0

    def close(self, u, price):
        self.bank += (price - u["fill"]) * self.side * u["size"] * self.point - self.comm * u["size"]

    def open(self, level, o, original=None):
        s = self.side
        beyond = o >= level if s > 0 else o <= level
        price = o if beyond else level + s * self.tick
        if not self.wh:
            for u in self.units:
                u["stop"] += s * 0.5 * self.n
        self.bank -= self.comm * self.size
        self.units.append({"fill": price, "stop": price - s * (0.5 if self.wh else 2.0) * self.n, "size": self.size,
                           "original": price if original is None else original})
        if original is None:
            self.last = price

    def add(self, o, h, l):
        s = self.side
        reached = lambda x: h >= x if s > 0 else l <= x
        for v in sorted(self.waiting, reverse=s < 0):
            if reached(v) and self.size:
                self.open(v, o, original=v)
                self.waiting.remove(v)
        while self.units and len(self.units) + len(self.waiting) < 4 and self.size:
            x = self.last + s * 0.5 * self.n
            if not reached(x):
                break
            self.open(x, o)

    @staticmethod
    def crossed(o, h, l, above, below):
        up = [(abs(above - o), 0, 1, above)] if h >= above else []
        return up + ([(abs(below - o), 1, -1, below)] if l <= below else [])

    def flat_if_empty(self):
        if not self.units and not self.waiting:
            self.side = 0

    def run(self):
        c, t = self.c, self.tick
        H, L, C, D = c.high, c.low, c.close, c.dates
        tr = [H[0] - L[0]] + [max(H[i] - L[i], abs(H[i] - C[i - 1]), abs(L[i] - C[i - 1])) for i in range(1, len(D))]
        N = [None] * 19 + [sum(tr[:20]) / 20]
        for i in range(20, len(D)):
            N.append((19 * N[-1] + tr[i]) / 20)
        equity = notional = year_start = self.bank
        cut = 0.9 * equity
        week = year = week_n = guess = None                 # guess = the last 20-day breakout, taken or not
        won = False
        out = []
        for i, d in enumerate(D):
            if d.isocalendar()[:2] != week:
                week, week_n = d.isocalendar()[:2], N[i - 1] if i else None
            if d.year != year:
                year, year_start, notional, cut = d.year, equity, equity, 0.9 * equity
            self.size = int(0.01 * notional / (week_n * self.point) + 1e-9) if week_n else 0
            top = lambda k: max(H[i - k:i]) + t
            low = lambda k: min(L[i - k:i]) - t
            for _, o, h, l in (c.bars[i] if i >= 20 else []):
                if guess:
                    s, e, st = guess
                    if s > 0 and l <= max(st, low(10)):
                        won, guess = bool(low(10) > st and min(o, low(10)) > e), None
                    elif s < 0 and h >= min(st, top(10)):
                        won, guess = bool(top(10) < st and max(o, top(10)) < e), None
                skip = won
                if not guess:
                    new = self.crossed(o, h, l, top(20), low(20))
                    if new:
                        _, _, s, e = min(new)
                        st = e - s * 2 * N[i - 1]
                        if (l <= st) if s > 0 else (h >= st):
                            won = False
                        else:
                            guess = (s, e, st)
                just_left = 0
                if self.side:
                    s, k = self.side, 10 if self.system == "S1" else 20
                    channel = low(k) if s > 0 else top(k)
                    out_of_channel = l <= channel if s > 0 else h >= channel
                    keep = []
                    for u in self.units:
                        level = max(u["stop"], channel) if s > 0 else min(u["stop"], channel)
                        if (l > level) if s > 0 else (h < level):
                            keep.append(u)
                            continue
                        gap = o <= level if s > 0 else o >= level
                        self.close(u, o if gap else level - s * t)
                        if self.wh and not out_of_channel:
                            self.waiting.append(u["original"])
                    self.units = keep
                    if out_of_channel:
                        self.waiting = []
                    self.flat_if_empty()
                    just_left = 0 if self.side else s
                if self.side:
                    self.add(o, h, l)
                elif i >= 64 and self.size:
                    k = 20 if self.system == "S1" and not skip else 55
                    new = [x for x in self.crossed(o, h, l, top(k), low(k)) if x[2] != just_left]
                    if new:
                        _, _, self.side, level = min(new)
                        self.n = week_n
                        self.open(level, o)
                        self.add(o, h, l)
                if self.side:
                    keep = []
                    for u in self.units:
                        if (l > u["stop"]) if self.side > 0 else (h < u["stop"]):
                            keep.append(u)
                            continue
                        self.close(u, u["stop"] - self.side * t)
                        if self.wh:
                            self.waiting.append(u["original"])
                    self.units = keep
                    self.flat_if_empty()
            equity = self.bank + sum((C[i] - u["fill"]) * self.side * u["size"] * self.point for u in self.units)
            if equity >= year_start:
                notional, cut = year_start, 0.9 * year_start
            else:
                while equity <= cut + 1e-6:
                    notional *= 0.8
                    cut -= 0.1 * notional
            out.append(equity)
        return out


@pytest.mark.parametrize("system,whipsaw", [("S1", False), ("S2", False), ("S2", True)])
def test_both_versions_agree_every_day(system, whipsaw):
    trades = 0
    for seed in range(12):
        m = random_universe(100 + seed, n=400, syms=("ZB",), every=500, life=400)[0]
        m.contracts[0].last_trade = dt.date(2040, 1, 1)
        e = Engine(Universe([m]), Config(system=system, whipsaw=whipsaw))
        got = []
        for d in e.cal:
            e._new_year(d)
            e._walk_day(d)
            e._mark(d)
            e._stepdown(d)
            got.append(e.equity)
        assert got == pytest.approx(Plain(m.contracts[0], system, whipsaw).run(), abs=1e-3), seed
        trades += len(e.trades)
    assert trades > 100
