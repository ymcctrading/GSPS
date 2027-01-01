"""The test of the swing against System 1 and against chance. Nothing runs on import. ref: SRC-047-S, test plan of 2026-12-30.

Chance: every trade the account made is kept with its market, side and holding time; each random run deals them onto that
market's sessions in random order with random gaps. Size, 2N stop, adds, limits, rolls and costs stay the engine's."""
from __future__ import annotations

import datetime as dt
import math
from collections import Counter, defaultdict

import numpy as np

from src047p import engine as control
from src047p.market import SIDES, Ready

from . import engine as swing

RANDOM_RUNS, RANDOM_POSITION = 10_000, 9917          # 0.05 / 6 looks
BOOTSTRAP_RUNS, BOOTSTRAP_SEED = 10_000, 20261230
MIN_QUARTERS = 30


# ---- chance --------------------------------------------------------------------------------------------------------
class PlainReady(Ready):
    """The control's contract without a price exit: only the 2N stop and the clock end a random trade."""

    def exit_level(self, system, side, i):
        return float("-inf")


class RandomUniverse(control.Universe):
    def __init__(self, markets, slippage=True):
        super().__init__(markets, slippage)
        for rm in self.m.values():
            for r in rm.contracts:
                r.__class__ = PlainReady

    def side_at(self, r, system, d):
        return self.wanted_side                        # always rolls when the new month can be traded


class RandomEngine(control.Engine):
    """schedule: {symbol: {date: (side, last date or None to leave at that day's close)}}. In and out at the first price of the
    day, one tick worse on each."""

    def __init__(self, uni, cfg, schedule):
        super().__init__(uni, cfg)
        self.schedule, self.due = schedule, {}

    def _live(self, d):
        out = {}
        for sym, rm in self.u.m.items():
            held = self.held.get(sym)
            if held is not None:
                i = held.idx.get(d)
                if i is None:
                    continue
                self.pos[sym].refresh(held.week_n[i])
                if self._touched(sym, held, i):
                    out[sym] = [(held, i, [])]
                continue
            want = self.schedule.get(sym, {}).get(d)
            r = None if want is None else rm.pick[want[0]][rm.day[d]]
            if r is not None:
                out[sym] = [(r, r.idx[d], [want[0]])]
        return out

    def _wanted(self, sym, r, i, k, d, blocked, sides, closed):
        if k or not sides or closed is not None or sides[0] in blocked:
            return None
        return sides[0], math.nextafter(r.bars(i, sides[0])[0][1], math.inf)      # a hair past the open: pays the tick

    def _enter(self, sym, r, i, bar, side, level, d):
        done = super()._enter(sym, r, i, bar, side, level, d)
        if done:
            self.due[sym] = self.schedule[sym][d][1]
        return done

    def _roll_all(self, d):
        for sym in list(self.pos):                     # one market at a time, so the roll keeps that position's side
            others = {s: p for s, p in self.pos.items() if s != sym}
            self.u.wanted_side = self.pos[sym].side
            mine = self.pos[sym]
            self.pos = {sym: mine}
            super()._roll_all(d)
            self.pos = {**others, **self.pos}

    def day(self, d, last=False):
        for sym in list(self.pos):
            due, r = self.due[sym], self.held[sym]
            i = r.idx.get(d)
            if due is not None and d >= due and i is not None and r.bars(i, 0):
                self._new_year(d)
                p = self.pos[sym]
                for u in p.units:
                    self._close_unit(sym, p, u, r.bars(i, p.side)[0][1] - self._tick(r), "time", d)
                p.units = []
                self._drop_if_done(sym)
        self._new_year(d)
        self._walk_day(d)
        for sym in list(self.pos):
            if self.due[sym] is None:
                self._force_close(sym, d, "time")
        self._roll_all(d)
        if last:
            for sym in list(self.pos):
                self._force_close(sym, d, "end_of_window")
        self._stepdown(d)
        gross = self._mark(d)
        self.daily.append({"date": d, "equity": self.equity, "closed": self.closed, "notional": self.notional,
                           "gross": gross, "units": sum(len(p.units) for p in self.pos.values())})


def positions(e) -> list:
    """One row per trade, first fill to last exit, all units, after costs. r = net result in N of one unit."""
    out: dict = {}
    for t in e.trades:
        p = out.setdefault(t["pos_id"], {"symbol": t["symbol"], "side": 0 if t["dir"] > 0 else 1, "entry": t["pos_entry_date"],
                                         "exit": t["exit_date"], "units": 0, "pnl": 0.0, "r": 0.0})
        p["exit"] = max(p["exit"], t["exit_date"])
        p["units"] += 1
        p["pnl"] += t["pnl"]
        p["r"] += t["pnl"] / (t["contracts"] * t["n"] * e.u.m[t["symbol"]].spec.point)
    return list(out.values())


def held_for(pos: list, cals: dict) -> dict:
    """{symbol: [(side, sessions held)]} on that market's tradable sessions."""
    out = defaultdict(list)
    for p in pos:
        c = cals[p["symbol"]]
        out[p["symbol"]].append((p["side"], sum(p["entry"] < d <= p["exit"] for d in c)))
    return dict(out)


def random_schedule(held: dict, cals: dict, seed: int) -> dict:
    rng = np.random.default_rng(seed)
    out = {}
    for sym in sorted(held):
        cal, rows = cals[sym], [held[sym][j] for j in rng.permutation(len(held[sym]))]
        free = len(cal) - sum(max(1, h) for _, h in rows)
        cuts = np.sort(rng.integers(0, max(0, free) + 1, len(rows)))               # sessions left empty before each trade
        at, used, days = 0, 0, {}
        for (side, h), c in zip(rows, cuts):
            at += int(c) - used
            used = int(c)
            if at >= len(cal):
                break
            days[cal[at]] = (side, None if h == 0 else cal[at + h] if at + h < len(cal) else dt.date.max)
            at += max(1, h)
        out[sym] = days
    return out


def tradable(uni, start, end) -> dict:
    return {s: [d for d, a in zip(rm.dates, rm.active) if a is not None and start <= d <= end] for s, rm in uni.m.items()}


# ---- measures ------------------------------------------------------------------------------------------------------
def curve(e):
    first = e.daily[0]["date"] - dt.timedelta(days=1)
    return [first] + [x["date"] for x in e.daily], np.array([e.cfg.start_equity] + [x["equity"] for x in e.daily])


def drawdown(eq) -> float:
    peak = np.maximum.accumulate(eq)
    return float(((eq - peak) / peak).min())


def romdd(dates, eq) -> float:
    """Annual return over the largest drawdown. An account that is wiped out has no annual return: the worst value."""
    if eq[-1] <= 0 or eq.min() <= 0:
        return float("-inf")
    growth = float((eq[-1] / eq[0]) ** (365.25 / (dates[-1] - dates[0]).days) - 1)
    dd = drawdown(eq)
    return growth / -dd if dd < 0 else float("inf") if growth > 0 else 0.0


def threshold(values) -> float:
    v = np.sort(np.asarray(values, float))
    return float(v[math.ceil(RANDOM_POSITION / RANDOM_RUNS * len(v) - 1e-9) - 1])


def weekly_difference(a: list, b: list, n=BOOTSTRAP_RUNS, seed=BOOTSTRAP_SEED) -> dict:
    """Mean result per trade in N, a minus b, with a 95% range from drawing whole calendar weeks (by entry) for both."""
    week = lambda p: p["entry"].isocalendar()[:2]
    keys = {w: j for j, w in enumerate(sorted({week(p) for p in a + b}))}
    tab = np.zeros((len(keys), 4))
    for col, rows in ((0, a), (2, b)):
        for p in rows:
            tab[keys[week(p)], col] += p["r"]
            tab[keys[week(p)], col + 1] += 1
    rng = np.random.default_rng(seed)
    draws = []
    for _ in range(n):
        s = tab[rng.integers(0, len(tab), len(tab))].sum(axis=0)
        if s[1] and s[3]:
            draws.append(s[0] / s[1] - s[2] / s[3])
    s = tab.sum(axis=0)
    return {"difference": float(s[0] / s[1] - s[2] / s[3]), "low": float(np.percentile(draws, 2.5)),
            "high": float(np.percentile(draws, 97.5)), "weeks": len(tab)}


def summary(e) -> dict:
    dates, eq = curve(e)
    pos = positions(e)
    pnl, r = np.array([p["pnl"] for p in pos]), np.array([p["r"] for p in pos])
    group = lambda key: {str(k): {"trades": len(x), "pnl": float(sum(p["pnl"] for p in x)), "mean_r": float(np.mean([p["r"] for p in x]))}
                         for k in sorted({key(p) for p in pos}) for x in [[p for p in pos if key(p) == k]]}
    ends = {d.isocalendar()[:2]: v for d, v in zip(dates, eq)}
    week = np.diff(np.array([eq[0]] + list(ends.values())))
    loss = -pnl[pnl < 0].sum()
    return {
        "net_profit": float(eq[-1] - eq[0]), "net_return": float(eq[-1] / eq[0] - 1), "max_drawdown": drawdown(eq),
        "return_over_maxdd": romdd(dates, eq), "trades": len(pos), "profitable": int((pnl > 0).sum()),
        "profitable_share": float((pnl > 0).mean()), "mean_pnl": float(pnl.mean()), "median_pnl": float(np.median(pnl)),
        "mean_r": float(r.mean()), "median_r": float(np.median(r)), "profit_factor": float(pnl[pnl > 0].sum() / loss) if loss else None,
        "weeks": len(week), "weeks_up": int((week > 0).sum()), "mean_week": float(week.mean()), "worst_week": float(week.min()),
        "week_t": float(week.mean() / (week.std(ddof=1) / math.sqrt(len(week)))),
        "sides": group(lambda p: "long" if p["side"] == 0 else "short"), "markets": group(lambda p: p["symbol"]),
        "years": group(lambda p: p["entry"].year), "quarters": len({(p["exit"].year, (p["exit"].month - 1) // 3) for p in pos}),
        "exits": dict(Counter(t["reason"] for t in e.trades)), "commissions": float(sum(t["costs"] for t in e.trades)),
        "refused": dict(Counter(f"{s['kind']}|{s['reason']}" for s in e.skips)), "account_cuts": sum(s["kind"] == "cut" for s in e.stepdowns),
        "rolls": len([x for x in e.rolls if x["taken"]]),
    }


def verdict(s: dict, values, diff: dict) -> dict:
    """The four tests fixed in the plan. Every one is strict; a tie or a missing value fails."""
    t = {"1_beats_9917_of_10000_random_runs": bool(s["return_over_maxdd"] > threshold(values)), "2_net_profit_above_zero": bool(s["net_profit"] > 0),
         "3_better_per_trade_than_system_1": bool(diff["low"] > 0), "4_quarters_with_trades": bool(s["quarters"] >= MIN_QUARTERS)}
    return {"label": "suggestive" if all(t.values()) else "no edge shown", "tests": t}


def accounts(markets, start, end) -> tuple:
    """(System 1, the swing), each run once over [start, end]."""
    if any(c.dates[-1] > end for m in markets for c in m.contracts):
        raise AssertionError("a bar is dated after the window's end")
    a = control.Engine(control.Universe(markets), control.Config(system="S1", start=start, end=end)).run()
    b = swing.Engine(swing.Universe(markets), swing.Config(start=start, end=end)).run()
    return a, b


def random_value(uni, held, cals, start, end, seed) -> tuple:
    """(return over largest drawdown, trades made)."""
    e = RandomEngine(uni, control.Config(system="S2", start=start, end=end), random_schedule(held, cals, seed)).run()
    return romdd(*curve(e)), len({t["pos_id"] for t in e.trades})
