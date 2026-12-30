"""The same rules written a second time, plainly and without any of the engine's code, for one market and one contract.
Daily equity must agree to a tenth of a cent on every day."""
import datetime as dt
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal

import pytest

from src047p.engine import Config, Engine, Universe
from .synthetic import random_universe


class Plain:
    def __init__(self, c, system, risk=0.01, tick=0.01, point=1000.0, commission=3.0):
        self.c, self.system, self.risk = c, system, risk
        self.tick, self.point, self.comm = tick, point, commission
        self.bank = 1_000_000.0
        self.units, self.side, self.n, self.last = [], 0, 0.0, 0.0      # side 0 = flat
        self.size = self.lost = 0

    def close(self, u, price):
        self.bank += (price - u["fill"]) * self.side * u["size"] * self.point - self.comm * u["size"]

    def quote(self, level, way):
        """The nearest cent that is not short of the level, going up (way 1) or down (way -1)."""
        cents = Decimal(f"{level:.9f}") * 100
        return float(cents.to_integral_value(ROUND_CEILING if way > 0 else ROUND_FLOOR) / 100)

    def open(self, level, o):
        s = self.side
        beyond = o >= level if s > 0 else o <= level
        price = o if beyond else level + s * self.tick
        for u in self.units:
            u["stop"] += s * 0.5 * self.n
        self.bank -= self.comm * self.size
        self.units.append({"fill": price, "stop": price - s * 2.0 * self.n, "size": self.size})
        self.last = price

    def add(self, o, h, l):
        s = self.side
        while self.units and len(self.units) + self.lost < 4:
            exact = self.last + s * 0.5 * self.n
            x = self.quote(exact, s)
            if (h < x) if s > 0 else (l > x):
                break
            if self.size:
                self.open(x, o)
            else:
                self.lost, self.last = self.lost + 1, exact

    @staticmethod
    def crossed(o, h, l, above, below):
        up = [(abs(above - o), 0, 1, above)] if h >= above else []
        return up + ([(abs(below - o), 1, -1, below)] if l <= below else [])

    def flat_if_empty(self):
        if not self.units:
            self.side = self.lost = 0

    def run(self):
        c, t = self.c, self.tick
        H, L, C, D = c.high, c.low, c.close, c.dates
        tr = [H[0] - L[0]] + [max(H[i] - L[i], abs(H[i] - C[i - 1]), abs(L[i] - C[i - 1])) for i in range(1, len(D))]
        N = [None] * 19 + [sum(tr[:20]) / 20]
        for i in range(20, len(D)):
            N.append((19 * N[-1] + tr[i]) / 20)
        notional = year_start = self.bank
        cut = 0.9 * year_start

        def account():
            nonlocal notional, cut
            if self.bank >= year_start:
                notional, cut = year_start, 0.9 * year_start
            else:
                while self.bank <= cut + 1e-6:
                    notional *= 0.8
                    cut -= 0.1 * notional
            self.size = int(self.risk * notional / (week_n * self.point) + 1e-9) if week_n else 0

        week = year = week_n = guess = None                 # guess = the last 20-day breakout, taken or not
        won = None                                          # None = no breakout has finished yet
        out = []
        for i, d in enumerate(D):
            if d.isocalendar()[:2] != week:
                week, week_n = d.isocalendar()[:2], N[i - 1] if i else None
                self.n = week_n or self.n
            if d.year != year:
                year, year_start, notional, cut = d.year, self.bank, self.bank, 0.9 * self.bank
            account()
            top = lambda k: round(max(H[i - k:i]) + t, 10)
            low = lambda k: round(min(L[i - k:i]) - t, 10)
            for _, o, h, l in (c.bars[i] if i >= 21 and week_n else []):
                if h == l:
                    continue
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
                        e = max(e, o) if s > 0 else min(e, o)
                        st = e - s * 2 * week_n
                        if (l <= max(st, low(10))) if s > 0 else (h >= min(st, top(10))):
                            won = False
                        else:
                            guess = (s, e, st)
                just_left = 0
                if self.side:
                    s, k = self.side, 10 if self.system == "S1" else 20
                    channel = low(k) if s > 0 else top(k)
                    keep = []
                    for u in self.units:
                        stop = self.quote(u["stop"], -s)
                        level = max(stop, channel) if s > 0 else min(stop, channel)
                        if (l > level) if s > 0 else (h < level):
                            keep.append(u)
                            continue
                        gap = o <= level if s > 0 else o >= level
                        self.close(u, o if gap else level - s * t)
                    self.units = keep
                    self.flat_if_empty()
                    just_left = 0 if self.side else s
                account()
                if self.side:
                    self.add(o, h, l)
                elif i >= 64 and self.size and (self.system == "S2" or skip is not None):
                    k = 20 if self.system == "S1" and not skip else 55
                    new = [x for x in self.crossed(o, h, l, top(k), low(k)) if x[2] != just_left]
                    if new:
                        _, _, self.side, level = min(new)
                        self.open(level, o)
                        self.add(o, h, l)
                if self.side:
                    k, keep = 10 if self.system == "S1" else 20, []
                    for u in self.units:
                        stop = self.quote(u["stop"], -self.side)
                        level = max(stop, low(k)) if self.side > 0 else min(stop, top(k))
                        if (l > level) if self.side > 0 else (h < level):
                            keep.append(u)
                            continue
                        self.close(u, level - self.side * t)
                    self.units = keep
                    self.flat_if_empty()
            account()
            out.append((self.bank, self.bank + sum((C[i] - u["fill"]) * self.side * u["size"] * self.point
                                                   for u in self.units), notional))
        return out


@pytest.mark.parametrize("system", ["S1", "S2"])
def test_both_versions_agree_every_day(system):
    trades = cuts = locked = lost = 0
    for seed in range(30):
        m = random_universe(100 + seed, n=400, syms=("ZB",), every=500, life=400)[0]
        c = m.contracts[0]
        c.last_trade = dt.date(2040, 1, 1)
        for i in range(7, 400, 9):                          # some hours are locked at one price
            b = c.bars[i][seed % 6]
            b[1] = b[2] = b[3] = b[2] if i % 2 else b[3]
            locked += 1
        risk = (0.01, 0.01, 0.08)[seed % 3]                 # 8% brings account cuts; a small account brings refused adds
        start = (80 + 10 * seed) * 1_000.0 if seed % 3 == 1 else 1_000_000.0
        e = Engine(Universe([m]), Config(system=system, risk=risk, start_equity=start))
        for d in e.cal:
            e.day(d)
        p = Plain(c, system, risk)
        p.bank = e.cfg.start_equity
        want = p.run()
        for name, j in (("closed", 0), ("equity", 1), ("notional", 2)):
            assert [r[name] for r in e.daily] == pytest.approx([w[j] for w in want], abs=1e-3), (seed, name)
        trades += len(e.trades)
        cuts += len(e.stepdowns)
        lost += any(s["kind"] == "add" for s in e.skips)
    assert trades > 200 and cuts > 8 and locked and lost
