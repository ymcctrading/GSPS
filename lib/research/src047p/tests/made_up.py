"""Made-up markets that the app's version can rebuild exactly, and this version's answers on them.

Every price is a whole number of ticks from a small integer random generator, so lib/futures/__tests__/madeUp.ts builds
the same markets with no price file. No market data is read. ref: SRC-047, stage 2 of the practice build.

  python3 -m src047p.tests.made_up fixture <file>            the runs the app's test suite checks
  python3 -m src047p.tests.made_up wide <file> <from> <to>   every day of seeds from..to-1, for a wider local check
"""
import datetime as dt
import json
import sys

import numpy as np

from src047p.engine import Config, Engine, Universe
from src047p.market import EPOCH, SPECS, Contract, Market

SESSIONS, HOURS, LIFE, EVERY = 420, 5, 190, 55
START = dt.date(2010, 1, 4)            # a Monday


class Dice:
    """mulberry32: 32-bit whole numbers only."""

    def __init__(self, seed):
        self.a = seed & 0xFFFFFFFF

    def below(self, n):
        self.a = (self.a + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((self.a ^ (self.a >> 15)) * (self.a | 1)) & 0xFFFFFFFF
        t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) % n


def weekdays(n):
    return [START + dt.timedelta(days=7 * (i // 5) + i % 5) for i in range(n)]


def made_up_market(symbol, seed):
    sp, j, days = SPECS[symbol], list(SPECS).index(symbol), weekdays(SESSIONS + LIFE)
    dice = Dice(seed * 1000 + j)
    price = lambda ticks: round(ticks * sp.tick, 10)
    v = 4 + dice.below(12)
    turn = (30, 14, 7)[seed % 3]                                  # sessions between changes of direction
    path, at, drift = [], 3000 + dice.below(3000), 0
    for i in range(SESSIONS):
        if i % turn == 0:
            drift = dice.below(v + 1) - v // 2
        day = []
        for _ in range(HOURS):
            step = dice.below(2 * v + 1) + dice.below(2 * v + 1) - 2 * v + drift
            at += step * 4 if dice.below(40) == 0 else step
            day.append(at)
        path.append(day)
    contracts = []
    for q, a in enumerate(range(0, SESSIONS, EVERY)):
        off, end = (dice.below(9) - 4) * v, a + LIFE - 1
        ds, rows, vol, bars = [], [], [], []
        prev = path[a][0] + off
        for i in range(a, min(SESSIONS, a + LIFE)):
            hours = []
            all_locked = dice.below(150) == 0
            gap = (dice.below(17) - 8) * v if dice.below(30) == 0 else 0
            for k in range(HOURS):
                c = path[i][HOURS - 1 if all_locked else k] + off
                o = prev + dice.below(5) - 2 + (gap if k == 0 else 0)
                h, l = max(o, c) + dice.below(v + 1), min(o, c) - dice.below(v + 1)
                if dice.below(60) == 0 or all_locked:
                    o = h = l = c
                hours.append((o, h, l))
                prev = c
            row = (hours[0][0], max(x[1] for x in hours), min(x[2] for x in hours), prev)
            missing, daily_only, lost = dice.below(100) == 0, dice.below(80) == 0, dice.below(70)
            traded = 20 * min(i - a, a + LIFE - 1 - i, 60) + dice.below(200) + 1
            if missing and i > a:
                continue
            ds.append(days[i])
            rows.append([price(x) for x in row])
            vol.append(traded)
            t0 = (days[i].toordinal() - EPOCH) * 24
            bars.append(None if daily_only else np.array(
                [(t0 + 9 + k, *(price(x) for x in b)) for k, b in enumerate(hours) if k != lost], float))
        r = np.array(rows)
        contracts.append(Contract(f"{symbol}{q}", ds, r[:, 0], r[:, 1], r[:, 2], r[:, 3], vol, days[end],
                                  days[end - 12] if j % 2 else None, bars, sp.tick * 2 if q == 2 and j % 5 == 0 else None))
    return Market(sp, contracts)


ALL = list(SPECS)
# Seeds picked from the wide set because together they hold every kind of exit, refusal, roll and size change that can occur
FIXTURE = (11, 50, 68, 191)


def checksum(markets):
    """Adds up every price of every market, so the app's test can tell a different market from a different rule."""
    out = {}
    for m in markets:
        s = 0.0
        for c in m.contracts:
            for x in (c.open, c.high, c.low, c.close, c.volume):
                for y in x:
                    s += float(y)
            for b in c.bars:
                for row in ([] if b is None else b):
                    for y in row:
                        s += float(y)
        out[m.spec.symbol] = s
    return out


def answer(uni, system, equity, start, every_day):
    e = Engine(uni, Config(system=system, start_equity=equity, start=start and dt.date.fromisoformat(start))).run()
    f = lambda x: float(f"{x:.12g}")
    days = [[str(r["date"]), f(r["closed"]), f(r["equity"]), f(r["notional"]), f(r["gross"]), r["units"]] for r in e.daily]
    if not every_day:
        days = [r for r, nxt in zip(days, days[1:] + [[""]]) if r[0][:7] != nxt[0][:7]]      # each month's last session
    return {
        "system": system,
        "closed": [[t["symbol"], t["dir"], t["pos_id"], str(t["pos_entry_date"]), str(t["entry_date"]), str(t["exit_date"]),
                    f(t["entry"]), f(t["exit"]), t["contracts"], f(t["n"]), f(t["pnl"]), f(t["costs"]), f(t["r"]), t["reason"]]
                   for t in e.trades],
        "refused": [[str(s["date"]), s["symbol"], s["dir"], s["kind"], s["reason"]] for s in e.skips],
        "rolls": [[str(r["date"]), r["symbol"], r["from"], r["to"], r["taken"]] for r in e.rolls],
        "sizes": [[str(s["date"]), f(s["notional"]), s["kind"]] for s in e.stepdowns],
        "days": days}


def case(seed, symbols, equity, start, every_day=False):
    ms = [made_up_market(s, seed) for s in symbols]
    uni = Universe(ms)
    return {"seed": seed, "markets": symbols, "startEquity": equity, "start": start, "checksum": checksum(ms),
            "answers": [answer(uni, s, equity, start, every_day) for s in ("S1", "S2")]}


def wide_case(seed):
    """(seed, markets, start equity, first session the account acts on)"""
    k = seed % 4
    return (seed, ALL if k < 2 else ALL[seed % 13:seed % 13 + 6], (1_000_000, 150_000, 40_000, 1_000_000)[k],
            "2010-07-14" if seed % 3 == 0 else None)


if __name__ == "__main__":
    kind, path = sys.argv[1:3]
    cases = [wide_case(s) for s in (FIXTURE if kind == "fixture" else range(int(sys.argv[3]), int(sys.argv[4])))]
    got = [case(*c, every_day=kind == "wide") for c in cases]
    with open(path, "w") as fh:
        if kind == "wide":
            json.dump(got, fh)
        else:                                                       # one line a trade, so a change can be read
            fh.write("[" + ",".join("\n" + json.dumps({k: v for k, v in c.items() if k != "answers"})[:-1] + ', "answers": ['
                     + ",".join('{"system": ' + json.dumps(a["system"]) + "".join(
                         f',\n"{k}": [\n' + ",\n".join(json.dumps(r, separators=(",", ":")) for r in a[k]) + "]"
                         for k in ("closed", "refused", "rolls", "sizes", "days")) + "}" for a in c["answers"]) + "]}"
                     for c in got) + "]\n")
