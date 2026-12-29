"""Account engine for the forum variant on futures. ref: SRC-048; PREREG-FUTURES-v4 section 6.

A list a member posted on a public forum, whose management declined to endorse it. It is NOT the source document's
rules (ref: SRC-047) and not from its authors. Separately labelled variant only; the main arm is src047f.

The owner's numbers of 2026-12-28 are in: E4 and A3 (sideways: 20-day efficiency ratio 0.15 or lower), M3 (half now,
half at the add), M6 (sizing only) and M2, M4 (each market on its own). M2 and M4 hold by construction: a market
carries one piece until that piece's stop is at breakeven, and then at most one more.

Prices are in signed space (a short is a long on negated prices). A bar is a trading day; intraday rows are hours.
Inside one hour the order is unknown: stops first, then re-entries, adds and new entries, then a unit filled in that
hour whose stop lies inside it is stopped out. A stop moved by that hour's high counts from the next hour.
"""
from __future__ import annotations

import datetime as dt
from bisect import bisect_right
from dataclasses import dataclass, field

import numpy as np

from src047f.market import LAST_HOLD, ROLL_WINDOW, SIDES, Market, Ready, ReadyMarket, days_left, unit_contracts
from src047f.position import buy_fill, sell_fill

CLOSE_CAP, LOOSE_CAP, SIDE_CAP = 6, 10, 12     # the source document's unit limits, restored; one piece = one unit
SIDEWAYS_DAYS, SIDEWAYS_MAX = 20, 0.15  # E4, A3
FIRST_PIECE = 0.5                      # M3


@dataclass
class Config:
    start_equity: float = 1_000_000.0
    risk: float = 0.01                 # M1: per piece, at its 2 ATR stop
    unit: float = 0.01                 # M6: full size = this share of equity / (ATR x dollars per point)
    commission: float = 3.0
    slippage: bool = True
    start: dt.date | None = None
    end: dt.date | None = None
    schedule: dict | None = None       # {("ALL", symbol, date): side}: random entries


@dataclass
class Unit:
    base: float                        # actual fill; moves with a roll; every stop is measured from it
    n: float
    size: int
    day: dt.date                       # day of the latest fill (S1 applies on it)
    first_day: dt.date
    peak: float
    cost_base: float = 0.0             # price the open profit is counted from
    first_fill: float = 0.0
    realized: float = 0.0              # price made or lost by earlier fills and rolls
    costs: float = 0.0
    live: bool = True                  # False: stopped on its entry day, waiting for a new day extreme (S1)
    fresh: bool = True                 # filled in the current hour

    @property
    def stage(self):
        """0 at risk; 1 has been 2.5 ATR ahead (S4, S5); 2 has been 10 ATR ahead (S6)."""
        gain = (self.peak - self.base) / self.n + 1e-9
        return 2 if gain >= 10 else 1 if gain >= 2.5 else 0


@dataclass
class Trade:
    side: int
    pos_id: int
    entry_date: dt.date
    units: list = field(default_factory=list)
    added: bool = False                # A1 is one add a trade
    best_r: float = float("-inf")      # best finished unit, in ATR


def pivots(low) -> list:
    """Per day i, the latest 3-bar pivot low known before day i: a low under the lows on both sides (S6)."""
    out, cur = [], float("-inf")
    for i in range(len(low)):
        j = i - 2
        if j >= 1 and low[j] < low[j - 1] and low[j] < low[j + 1]:
            cur = low[j]
        out.append(cur)
    return out


def stop_level(u: Unit, r: Ready, side: int, i: int, d: dt.date) -> float:
    """Where unit u is stopped on day i of contract r."""
    if u.day == d:
        return u.base if u.stage else u.base - 0.5 * u.n                          # S1 (S4 also holds on day one)
    if u.stage == 0:
        return max(u.base - 2.0 * u.n, _num(r.x10[side][i]))                      # S3, S2
    lv = max(u.base, _num(r.x20[side][i]))                                        # S4, S5
    return max(lv, r.pivot[side][i] - r.tick) if u.stage == 2 else lv             # S6


def sideways(close) -> list:
    """Per day i, was the market sideways at the close of day i-1? Net change over 20 days against the sum of the daily
    changes; no movement at all counts as sideways (E4, A3)."""
    out = [False] * len(close)
    for i in range(SIDEWAYS_DAYS + 1, len(close)):
        w = close[i - 1 - SIDEWAYS_DAYS:i]
        out[i] = bool(abs(w[-1] - w[0]) <= SIDEWAYS_MAX * np.abs(np.diff(w)).sum() + 1e-12)
    return out


def _num(x):
    return x if x == x else float("-inf")


class Universe:
    def __init__(self, markets: list, slippage: bool = True):
        self.m = {m.spec.symbol: ReadyMarket(m) for m in markets}
        self.slippage = slippage
        for rm in self.m.values():
            for r in rm.contracts:
                r.pivot = [pivots(r.lo[s]) for s in (0, 1)]
                r.sideways = sideways(r.close)
        self.dates = sorted({d for rm in self.m.values() for d in rm.dates})
        self._alone: dict = {}

    def related(self, a, b):
        """The same complex: closely or loosely correlated."""
        x, y = self.m[a].spec, self.m[b].spec
        return x.close_group == y.close_group or x.loose_group == y.loose_group

    def side_alone(self, r: Ready, d, opened=None):
        """Side the rules, run alone on contract r, hold at the close of d. opened = (date, side): only that trade."""
        key = (r.spec.symbol, r.name, opened)
        if key not in self._alone:
            sch = None if opened is None else {("ALL", r.spec.symbol, opened[0]): opened[1]}
            e = Engine(self, Config(commission=0.0, slippage=self.slippage, schedule=sch), solo=r)
            self._alone[key] = e.run_alone()
        return self._alone[key].get(d)


class Engine:
    def __init__(self, uni: Universe, cfg: Config, solo: Ready | None = None):
        if cfg.slippage != uni.slippage:
            raise ValueError("slippage setting differs between universe and account")
        self.u, self.cfg, self.solo = uni, cfg, solo
        days = uni.dates if solo is None else solo.dates
        self.cal = [d for d in days if (cfg.start is None or d >= cfg.start) and (cfg.end is None or d <= cfg.end)]
        self.banked = self.equity = cfg.start_equity
        self.open: dict = {}                    # symbol -> Trade
        self.held: dict = {}                    # symbol -> contract
        self.ban: dict = {}                     # (symbol, side) -> market day number before which 20-bar is off (A2)
        self.trades, self.skips, self.daily, self.rolls, self.stepdowns = [], [], [], [], []
        self.zero_small = self.unit_orders = 0
        self._id = 0

    # ---- helpers -------------------------------------------------------------------------------------------
    def _tick(self, r):
        return r.tick if self.cfg.slippage else 0.0

    def _day_no(self, sym, d):
        return self.u.m[sym].day[d]

    def _month(self, sym, side, d):
        if self.solo is not None:
            i = self.solo.idx.get(d)
            return self.solo if i is not None and i > SIDEWAYS_DAYS else None
        t = self.u.m[sym].day.get(d)
        return None if t is None else self.u.m[sym].pick[side][t]

    def _skip(self, d, sym, reason, kind):
        self.skips.append({"date": d, "symbol": sym, "book": "ALL", "reason": reason, "kind": kind})

    def exposure(self, sym, d):
        """ATRs between fill and stop over the market's open pieces (M2). A piece on its entry day, or waiting to
        re-enter, counts as the 2 ATR it carries from the next day."""
        t, r = self.open[sym], self.held[sym]
        i, out = bisect_right(r.dates, d) - 1, 0.0
        for u in t.units:
            if u.stage == 0:
                out += 2.0 if u.day == d else max(0.0, (u.base - stop_level(u, r, t.side, i, d)) / u.n)
        return out

    def _strongest(self, sym, side, d):
        """M5: the complex's strongest market for a buy, weakest for a short, at the close before."""
        mine = None
        rest = []
        for s in self.u.m:
            if s != sym and not self.u.related(s, sym):
                continue
            r = self._month(s, side, d)
            if r is None:
                continue
            v = SIDES[side] * r.strength[r.idx[d] - 1]
            if s == sym:
                mine = v
            else:
                rest.append(v)
        return all(mine >= v for v in rest)

    def _permit(self, sym, side, d, kind, r, i):
        """Contracts for one unit, or 0 with the refusal logged."""
        why, n, size = None, r.n[i - 1], 1
        if self.solo is None:
            if kind == "entry" and self.cfg.schedule is None and not self._strongest(sym, side, d):
                why = "not_strongest_in_complex"                                  # M5
            why = why or self._capped(sym, side)
            pt = r.spec.point
            size = min(unit_contracts(self.equity * FIRST_PIECE, n, pt, self.cfg.unit),                 # M6, M3
                       unit_contracts(self.equity, 2.0 * n, pt, self.cfg.risk))                         # M1
            if kind == "add":
                size = min(self.open[sym].units[0].size,                          # M3: the other half
                           unit_contracts(self.equity, 2.0 * n, pt, self.cfg.risk))
        if why is None and size <= 0:
            why = "zero_contracts"
        if why is not None:
            self._skip(d, sym, why, kind)
            return 0
        self.unit_orders += 1
        self.zero_small += unit_contracts(self.equity / 10.0, 2.0 * n, r.spec.point, self.cfg.risk) <= 0
        return size

    def _pay(self, u, sides=1):
        c = self.cfg.commission * u.size * sides
        u.costs += c
        self.banked -= c

    # ---- opening and closing -------------------------------------------------------------------------------
    def _add_unit(self, sym, r, i, fill, size, d):
        u = Unit(base=fill, n=r.n[i - 1], size=size, day=d, first_day=d, peak=fill, cost_base=fill, first_fill=fill)
        self.open[sym].units.append(u)
        self._pay(u)

    def _leave(self, sym, u, fill):
        """Sell the unit's contracts and bank the move."""
        move = fill - u.cost_base
        u.realized += move
        self.banked += move * self.u.m[sym].spec.point * u.size
        self._pay(u)

    def _finish(self, sym, u, fill, why, d):
        """The unit is over: write its line."""
        t, pt = self.open[sym], self.u.m[sym].spec.point
        pnl = u.realized * pt * u.size - u.costs
        t.units.remove(u)
        t.best_r = max(t.best_r, u.realized / u.n)
        self.trades.append({
            "symbol": sym, "system": "ALL", "dir": SIDES[t.side], "pos_id": t.pos_id, "pos_entry_date": t.entry_date,
            "entry_date": u.first_day, "exit_date": d, "entry": SIDES[t.side] * u.first_fill,
            "exit": SIDES[t.side] * fill, "contracts": u.size, "n": u.n, "pnl": pnl, "costs": u.costs,
            "r": u.realized / u.n, "reason": why, "reentry": False})
        if not t.units:
            if t.best_r >= 10.0 - 1e-9:                                           # A2
                self.ban[(sym, 1 - t.side)] = self._day_no(sym, d) + 45
            del self.open[sym], self.held[sym]

    def _last(self, sym, d, hour):
        """The market's last finished 20-day breakout, traded or not: (side, won) or None (E2, E5)."""
        if self.solo is None:
            return self.u.m[sym].last_breakout(d, hour)
        if getattr(self.solo, "alone", None) is None:
            self.solo.alone = ReadyMarket(Market(self.solo.spec, [self.solo.c]))
        return self.solo.alone.last_breakout(d, hour)

    def _capped(self, sym, side):
        """6 units closely correlated, 10 loosely, 12 one way. Four in one market can't be reached: A1 adds once."""
        close = loose = total = 0
        spec = self.u.m[sym].spec
        for s, t in self.open.items():
            if t.side == side:
                k, sp = len(t.units), self.u.m[s].spec
                total += k
                close += k if sp.close_group == spec.close_group else 0
                loose += k if sp.loose_group == spec.loose_group else 0
        return "cap_close" if close >= CLOSE_CAP else "cap_loose" if loose >= LOOSE_CAP else \
            "cap_direction" if total >= SIDE_CAP else None

    def _twenty_ok(self, sym, side, d, r, i, hour):
        """May this side use the 20-bar breakout? None if so, else the reason. E4, A3, E2, E5 and A2.
        The 55-bar breakout never asks (E3)."""
        if r.sideways[i]:
            return "sideways_market"
        if self._day_no(sym, d) <= self.ban.get((sym, side), -1):
            return "within_45_bars_of_10_atr_win"
        last = self._last(sym, d, hour)
        if last is not None and last[0] != side and last[1]:
            return "no_losing_trade_before_reversal"
        return None

    # ---- one day -------------------------------------------------------------------------------------------
    def _rows(self, d):
        """{symbol: [(contract, day number, sides a new trade may take on it)]} for markets that can act today."""
        out = {}
        for sym in ([self.solo.spec.symbol] if self.solo is not None else self.u.m):
            held = self.held.get(sym)
            rows, wake = [], held is not None and d in held.idx
            if held is not None and not wake:
                continue
            if wake:
                rows.append((held, held.idx[d], []))
            for s in (0, 1):
                r = self._month(sym, s, d)
                if r is None:
                    continue
                if self.cfg.schedule is not None:
                    if self.cfg.schedule.get(("ALL", sym, d)) != s:
                        continue
                    wake = True
                i = r.idx[d]
                wake = wake or r.hi[s][i] >= r.e20[s][i]
                same = next((x for x in rows if x[0] is r), None)
                if same is None:
                    rows.append((r, i, [s]))
                else:
                    same[2].append(s)
            if wake and rows:
                out[sym] = rows
        return out

    def _wanted(self, sym, r, i, k, d, sides, blocked):
        """(side, level) of a new trade in this hour, or None."""
        if self.cfg.schedule is not None:
            s = self.cfg.schedule.get(("ALL", sym, d))
            return (s, r.op[s][i]) if s in sides and k == 0 else None
        hits = []
        for s in sides:
            hour, o, h, _ = r.bars(i, s)[k]
            if s in blocked or not h >= r.e20[s][i]:
                continue
            why = self._twenty_ok(sym, s, d, r, i, hour)
            if why is not None and (s, why) not in blocked:
                blocked.add((s, why))
                self._skip(d, sym, why, "entry")
            lv = r.e20[s][i] if why is None else r.e55[s][i]                      # E1, E3
            if h >= lv:
                hits.append((abs(lv - o), s, lv))
        return min(hits)[1:] if hits else None

    def _walk_day(self, d):
        live = self._rows(d)
        at: dict = {}
        for sym, rows in live.items():
            for r, i, sides in rows:
                for k, b in enumerate(r.bars(i, 0)):
                    at.setdefault(b[0], []).append((sym, r, i, k, sides))
        blocked = {s: set() for s in live}
        for t in sorted(at):
            here, closed = at[t], set()
            for sym, r, i, k, _ in here:
                if sym in self.open and self.held[sym] is r:
                    side = self.open[sym].side
                    self._manage(sym, r, i, k, d, blocked[sym])
                    if sym not in self.open:
                        closed.add((sym, side))
            want = {}
            for sym, r, i, k, sides in here:
                tr = self.open.get(sym)
                if tr is not None and any(u.live for u in tr.units):
                    continue
                w = self._wanted(sym, r, i, k, d, sides, blocked[sym])
                if w is None or (sym, w[0]) in closed or (tr is not None and w[0] == tr.side):
                    continue
                far = abs(w[1] - r.bars(i, w[0])[k][1]) / r.n[i - 1]
                if sym not in want or far < want[sym][0]:
                    want[sym] = (far, w[0], w[1], r, i, k)
            force = {s: SIDES[w[1]] * w[3].strength[w[4] - 1] for s, w in want.items()}
            order = sorted(want, key=lambda s: (want[s][1], -force[s], s))
            for sym in order:                                                     # strongest first (M5)
                _, side, lv, r, i, k = want[sym]
                if sym in self.open:                                              # was waiting to re-enter: a loss
                    self._give_up(sym, d)
                    late = self.cfg.schedule is None and lv == r.e55[side][i]
                    if late and self._twenty_ok(sym, side, d, r, i, t) is None:
                        lv = r.e20[side][i]
                size = self._permit(sym, side, d, "entry", r, i)
                if not size:
                    blocked[sym].add(side)                                        # one try a day
                    continue
                self._id += 1
                self.open[sym], self.held[sym] = Trade(side, self._id, d), r
                self._add_unit(sym, r, i, buy_fill(r.bars(i, side)[k][1], lv, self._tick(r)), size, d)
            for sym, r, i, k, _ in here:
                if sym in self.open and self.held[sym] is r:
                    self._end_of_hour(sym, r, i, k, d)
        for sym in list(self.open):                                               # S1 re-entry is for that day only
            self._give_up(sym, d)

    def _give_up(self, sym, d):
        for u in [u for u in self.open[sym].units if not u.live]:
            self._finish(sym, u, u.first_fill + u.realized, "stop_day_one", d)

    def _manage(self, sym, r, i, k, d, blocked):
        """Stops, then S1 re-entries, then the A1 add, for a trade that was open before this hour."""
        t, tick = self.open[sym], self._tick(r)
        _, o, h, l = r.bars(i, t.side)[k]
        for u in list(t.units):
            if not u.live:
                continue
            lv = stop_level(u, r, t.side, i, d)
            if l <= lv:
                fill = sell_fill(o, lv, tick)
                self._leave(sym, u, fill)
                if u.day == d and u.stage == 0:
                    u.live = False                                                # may re-enter from the next hour
                    u.fresh = True
                else:
                    self._finish(sym, u, fill, ("stop", "trail_20", "trail_pivot_or_20")[u.stage], d)
        if sym not in self.open:
            return
        prior = max((b[2] for b in r.bars(i, t.side)[:k]), default=None)
        for u in t.units:
            if not u.live and not u.fresh and prior is not None and h >= prior + r.tick:                # S1 re-entry
                u.base = u.cost_base = u.peak = buy_fill(o, prior + r.tick, tick)
                u.live = u.fresh = True
                self._pay(u)
        first = t.units[0]
        if not t.added and "add" not in blocked and first.live and first.stage and not first.fresh:
            if h >= r.e55[t.side][i]:                                             # A1
                size = self._permit(sym, t.side, d, "add", r, i)
                if size:
                    self._add_unit(sym, r, i, buy_fill(o, r.e55[t.side][i], tick), size, d)
                    t.added = True
                else:
                    blocked.add("add")

    def _end_of_hour(self, sym, r, i, k, d):
        """A unit filled this hour whose stop lies inside the hour is stopped; then the hour's high counts."""
        t, tick = self.open[sym], self._tick(r)
        _, _, h, l = r.bars(i, t.side)[k]
        for u in t.units:
            if u.live and u.fresh and l <= u.base - 0.5 * u.n:
                self._leave(sym, u, u.base - 0.5 * u.n - tick)
                u.live = False
            elif u.live:
                u.peak = max(u.peak, h)
            u.fresh = False

    # ---- close of day --------------------------------------------------------------------------------------
    def _roll_all(self, d):
        for sym in list(self.open):
            t, old = self.open[sym], self.held[sym]
            left = days_left(d, old.c.deadline)
            if left > ROLL_WINDOW:
                continue
            i, new = old.idx.get(d), self.u.m[sym].next_active(d, old)
            opened = None if self.cfg.schedule is None else (t.entry_date, t.side)
            if i is not None and new is not None and self.u.side_alone(new, d, opened) == t.side:
                sg = SIDES[t.side]
                a, b = sg * old.close[i], sg * new.close[new.idx[d]]
                for u in t.units:
                    move = a - self._tick(old) - u.cost_base
                    u.realized += move
                    self.banked += move * old.spec.point * u.size
                    u.cost_base = b + self._tick(new)
                    u.base += b - a
                    u.peak += b - a
                    self._pay(u, 2)
                self.held[sym] = new
            self.rolls.append({"date": d, "symbol": sym, "book": "ALL", "from": old.name,
                               "to": None if new is None else new.name, "taken": self.held[sym] is not old})
            if self.held[sym] is old and left <= LAST_HOLD:
                self._force_close(sym, d, "expiry_not_rolled")

    def _force_close(self, sym, d, why):
        t, r = self.open[sym], self.held[sym]
        fill = SIDES[t.side] * r.close[bisect_right(r.dates, d) - 1] - self._tick(r)
        for u in list(t.units):
            self._leave(sym, u, fill)
            self._finish(sym, u, fill, why, d)

    def _mark(self, d):
        eq, gross = self.banked, 0.0
        for sym, t in self.open.items():
            r = self.held[sym]
            c, pt = r.close[bisect_right(r.dates, d) - 1], r.spec.point
            for u in t.units:
                eq += (SIDES[t.side] * c - u.cost_base) * pt * u.size
                gross += abs(c) * pt * u.size
        self.equity = eq
        return gross

    def run(self, close=True):
        for k, d in enumerate(self.cal):
            self._walk_day(d)
            self._roll_all(d)
            if close and k == len(self.cal) - 1:
                for sym in list(self.open):
                    self._force_close(sym, d, "end_of_window")
            gross = self._mark(d)
            self.daily.append({"date": d, "equity": self.equity, "notional": self.equity, "gross": gross,
                               "units": sum(len(t.units) for t in self.open.values())})
        return self

    def run_alone(self) -> dict:
        out = {}
        for d in self.cal:
            self._walk_day(d)
            out[d] = next((t.side for t in self.open.values()), None)
        return out
