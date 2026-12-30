"""One practice account running one system on futures, from the approved table of 2026-12-30. ref: SRC-047.

System 1 and System 2 are two separate accounts: run two engines. Events are placed in order by intraday bar. Inside
one bar the order is unknown, so exits come first, then adds, then new entries (both strongest first), then any unit whose
stop or system exit lies inside the bar leaves. No collateral interest and no margin model. Trading size follows the
notional account, which is measured on CLOSED equity; total equity is marked at settlement for reporting only.
"""
from __future__ import annotations

import datetime as dt
from bisect import bisect_right
from dataclasses import dataclass

from .market import LAST_HOLD, ROLL_WINDOW, SIDES, Ready, ReadyMarket, days_left, unit_contracts
from .position import MAX_UNITS, Position, bar_adds, bar_exits, bar_worst_case, buy_fill, sell_fill

CLOSE_CAP, LOOSE_CAP, DIRECTION_CAP = 6, 10, 12


@dataclass
class Config:
    system: str                        # "S1" or "S2"
    start_equity: float = 1_000_000.0
    risk: float = 0.01
    commission: float = 3.0            # dollars per contract per side
    slippage: bool = True              # one tick per side on trigger, stop and roll fills; none at an open
    start: dt.date | None = None
    end: dt.date | None = None

    def __post_init__(self):
        if self.system not in ("S1", "S2"):
            raise ValueError(f"unknown system {self.system!r}")


# ---- the system run alone on one contract, for the roll test -------------------------------------------------
def _shadow_bar(r, p, system, bar, i, slip, opened_now=False):
    """One bar of an uncapped one-lot-per-unit position. Returns False once it is over."""
    _, o, h, l = bar
    ch = r.exit_level(system, p.side, i)
    if not opened_now:
        bar_exits(p, o, l, ch, slip)

    def order(level):
        p.add(buy_fill(o, level, slip), 1)
        return True

    bar_adds(p, h, order)
    bar_worst_case(p, l, ch, slip)
    return bool(p.units)


def system_sides(r: Ready, system, slip) -> list:
    """The system run alone on one contract's own prices: side held at each close (0, 1, or None)."""
    out, p = [], None
    for i in range(len(r.dates)):
        if p is None and not any(r.hi[s][i] >= r.e20[s][i] for s in (0, 1)):
            out.append(None)
            continue
        if p is not None:
            p.refresh(r.week_n[i])
        for k in range(len(r.bars(i, 0))):
            closed = None
            if p is not None:
                if _shadow_bar(r, p, system, r.bars(i, p.side)[k], i, slip):
                    continue
                closed, p = p.side, None
            if r.week_n[i] != r.week_n[i]:
                continue
            hits = [(abs(r.entry_level(system, s, i, k) - r.bars(i, s)[k][1]), s) for s in (0, 1)
                    if s != closed and r.bars(i, s)[k][2] >= r.entry_level(system, s, i, k)]
            if hits:
                s = min(hits)[1]
                b = r.bars(i, s)[k]
                p = Position(side=s, n=r.week_n[i], tick=r.tick)
                p.add(buy_fill(b[1], r.entry_level(system, s, i, k), slip), 1)
                if not _shadow_bar(r, p, system, b, i, slip, opened_now=True):
                    p = None
        out.append(None if p is None else p.side)
    return out


class Universe:
    """Prepared markets plus the cached "system run alone" result that the roll rule reads."""

    def __init__(self, markets: list, slippage: bool = True):
        self.m = {m.spec.symbol: ReadyMarket(m) for m in markets}
        self.slippage = slippage
        self._sides: dict = {}
        self.dates = sorted({d for rm in self.m.values() for d in rm.dates})

    def side_at(self, r: Ready, system, d):
        key = (r.spec.symbol, r.name, system)
        if key not in self._sides:
            self._sides[key] = system_sides(r, system, r.tick if self.slippage else 0.0)
        i = r.idx.get(d)
        return None if i is None else self._sides[key][i]


class Engine:
    def __init__(self, uni: Universe, cfg: Config):
        if cfg.slippage != uni.slippage:
            raise ValueError("slippage setting differs between universe and account")
        self.u, self.cfg, self.system = uni, cfg, cfg.system
        self.cal = [d for d in uni.dates if (cfg.start is None or d >= cfg.start) and (cfg.end is None or d <= cfg.end)]
        self.closed = cfg.start_equity         # start + closed P&L - commissions paid
        self.equity = cfg.start_equity         # closed + open P&L
        self.notional = self.year_start = cfg.start_equity
        self.next_cut = 0.9 * cfg.start_equity
        self.year = None
        self.pos: dict = {}                    # symbol -> Position
        self.held: dict = {}                   # symbol -> Ready contract it sits in
        self.trades, self.skips, self.daily, self.rolls, self.stepdowns = [], [], [], [], []
        self._id = 0

    # ---- size, limits, money -------------------------------------------------------------------------------
    def _tick(self, r):
        return r.tick if self.cfg.slippage else 0.0

    def _cap(self, sym, side):
        spec, p = self.u.m[sym].spec, self.pos.get(sym)
        if p is not None and len(p.units) >= MAX_UNITS:
            return "cap_market"
        close = loose = total = 0
        for s, q in self.pos.items():
            if q.side != side:
                continue
            k, sp = len(q.units), self.u.m[s].spec
            total += k
            close += k if sp.close_group == spec.close_group else 0
            loose += k if sp.loose_group == spec.loose_group else 0
        if close >= CLOSE_CAP:
            return "cap_close"
        if loose >= LOOSE_CAP:
            return "cap_loose"
        return "cap_direction" if total >= DIRECTION_CAP else None

    def _size(self, r, i):
        return unit_contracts(self.notional, r.week_n[i], r.spec.point, self.cfg.risk)

    def _refuse(self, d, sym, side, reason, kind):
        self.skips.append({"date": d, "symbol": sym, "system": self.system, "dir": SIDES[side], "reason": reason,
                           "kind": kind})

    def _permit(self, sym, side, d, kind, r):
        """Contracts allowed for one unit, or 0 with the refusal logged."""
        why, size = self._cap(sym, side), self._size(r, r.idx[d])
        if why is None and size <= 0:
            why = "zero_contracts"
        if why is not None:
            self._refuse(d, sym, side, why, kind)
            return 0
        return size

    def _pay(self, u, size):
        c = self.cfg.commission * size
        u.costs += c
        self.closed -= c

    def _close_unit(self, sym, p, u, fill, why, d):
        pt = self.u.m[sym].spec.point
        self._pay(u, u.size)
        move = fill - u.fill
        self.closed += move * pt * u.size
        moved = u.realized + move
        self.trades.append({
            "symbol": sym, "system": self.system, "dir": SIDES[p.side], "pos_id": p.pos_id,
            "pos_entry_date": p.entry_date, "entry_date": u.date, "exit_date": d,
            "entry": SIDES[p.side] * u.first_fill, "exit": SIDES[p.side] * fill, "contracts": u.size, "n": u.n,
            "pnl": moved * pt * u.size - u.costs, "costs": u.costs, "r": moved / u.n, "reason": why})

    def _drop_if_done(self, sym):
        if sym in self.pos and not self.pos[sym].units:
            del self.pos[sym], self.held[sym]

    def _new_year(self, d):
        """Each January the account is set to closed equity."""
        if self.year != d.year:
            self.year = d.year
            self.year_start = self.notional = self.closed
            self.next_cut = 0.9 * self.year_start

    def _stepdown(self, d):
        """Each closed loss of 10% OF THE CURRENT NOTIONAL SIZE cuts that size by 20%; the full size returns once closed
        equity is back at its start-of-year level. $1,000,000: cuts at losses of 100,000, 180,000, 244,000, ..."""
        if self.closed >= self.year_start:
            if self.notional != self.year_start:
                self.stepdowns.append({"date": d, "notional": self.year_start, "kind": "restored"})
            self.notional = self.year_start
            self.next_cut = 0.9 * self.year_start
            return
        while self.notional > 1.0 and self.closed <= self.next_cut + 1e-6:
            self.notional *= 0.8
            self.next_cut -= 0.10 * self.notional
            self.stepdowns.append({"date": d, "notional": self.notional, "kind": "cut"})

    # ---- one day -------------------------------------------------------------------------------------------
    def _touched(self, sym, r, i):
        p, s = self.pos[sym], self.pos[sym].side
        if r.lo[s][i] <= r.exit_level(self.system, s, i) or any(r.lo[s][i] <= p.stop_price(u) for u in p.units):
            return True
        return p.can_add() and r.hi[s][i] >= p.add_trigger()

    def _live(self, d):
        """{symbol: [(contract, day number, sides a new trade may take on it)]} for markets whose day needs its
        intraday bars walked. The held contract comes first; new trades use the month picked for each side."""
        out = {}
        for sym, rm in self.u.m.items():
            t = rm.day.get(d)
            if t is None:
                continue
            held = self.held.get(sym)
            if held is not None:
                if d not in held.idx:
                    continue
                self.pos[sym].refresh(held.week_n[held.idx[d]])
                if not self._touched(sym, held, held.idx[d]):
                    continue
            rows, wake = [] if held is None else [(held, held.idx[d], [])], held is not None
            for s in (0, 1):
                r = rm.pick[s][t]
                if r is None:
                    continue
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

    def _wanted(self, sym, r, i, k, d, blocked, sides, closed):
        """Entry this bar: (side, level) or None. closed = the side that left in this bar, which can't re-enter in it."""
        hits = []
        for s in sides:
            if s in blocked or s == closed:
                continue
            hour, o, h, _ = r.bars(i, s)[k]
            if h < r.e20[s][i]:
                continue
            lv = r.e55[s][i]
            if self.system == "S1":
                last = self.u.m[sym].last_breakout(d, hour)
                why = "no_finished_breakout" if last is None else "last_breakout_won" if last[1] else None
                if why is not None and (why, s) not in blocked:
                    blocked.add((why, s))
                    self._refuse(d, sym, s, why, "entry")
                if last is None:
                    continue
                if not last[1]:
                    lv = r.e20[s][i]
            if h >= lv:
                hits.append((abs(lv - o), s, lv))
        return min(hits)[1:] if hits else None

    def _enter(self, sym, r, i, bar, side, level, d):
        size = self._permit(sym, side, d, "entry", r)
        if not size:
            return False
        self._id += 1
        p = Position(side=side, n=r.week_n[i], pos_id=self._id, tick=r.tick)
        self.pos[sym], self.held[sym] = p, r
        self._pay(p.add(buy_fill(bar[1], level, self._tick(r)), size, d), size)
        return True

    def _adds(self, sym, bar, d):
        p, r = self.pos[sym], self.held[sym]

        def order(level):
            size = self._permit(sym, p.side, d, "add", r)
            if size:
                self._pay(p.add(buy_fill(bar[1], level, self._tick(r)), size, d), size)
            return bool(size)

        bar_adds(p, bar[2], order)

    def _walk_day(self, d):
        live = self._live(d)
        at: dict = {}
        for sym, rows in live.items():
            for r, i, sides in rows:
                for k, b in enumerate(r.bars(i, 0)):
                    at.setdefault(b[0], []).append((sym, r, i, k, sides))
        blocked = {sym: set() for sym in live}
        for t in sorted(at):
            here = at[t]
            closed: dict = {}
            for sym, r, i, k, _ in here:                                               # 1. exits
                p = self.pos.get(sym)
                if p is None or self.held[sym] is not r:
                    continue
                _, o, _, l = r.bars(i, p.side)[k]
                for u, fill, why in bar_exits(p, o, l, r.exit_level(self.system, p.side, i), self._tick(r)):
                    self._close_unit(sym, p, u, fill, why, d)
                self._drop_if_done(sym)
                if sym not in self.pos:
                    closed[sym] = p.side
            self._stepdown(d)                                                          # a cut counts at once
            adds = []
            for sym, r, i, k, _ in here:                                               # 2. adds, strongest first
                if sym in self.pos and self.held[sym] is r:
                    s = self.pos[sym].side
                    adds.append((s, -r.strength[i - 1] * SIDES[s], sym, r.bars(i, s)[k]))
            for _, _, sym, bar in sorted(adds, key=lambda x: x[:3]):
                self._adds(sym, bar, d)
            want: dict = {}
            for sym, r, i, k, sides in here:                                           # 3. new entries
                if sym in self.pos:
                    continue
                w = self._wanted(sym, r, i, k, d, blocked[sym], sides, closed.get(sym))
                if w is not None:
                    far = abs(w[1] - r.bars(i, w[0])[k][1]) / r.week_n[i]
                    if sym not in want or far < want[sym][0]:   # a buy on one month, a sale on another: the nearer one
                        want[sym] = (far, (w[0], -r.strength[i - 1] * SIDES[w[0]], sym), r, i, k, w[1])
            for _, (s, _, sym), r, i, k, lv in sorted(want.values(), key=lambda x: x[1]):
                bar = r.bars(i, s)[k]                            # strongest first, then the next, until the limits fill
                if self._enter(sym, r, i, bar, s, lv, d):
                    self._adds(sym, bar, d)
                else:
                    blocked[sym].add(s)                                                # one try a day
            for sym, r, i, k, _ in here:                                               # 4. worse case inside the bar
                p = self.pos.get(sym)
                if p is None or self.held[sym] is not r:
                    continue
                ch = r.exit_level(self.system, p.side, i)
                for u, fill, why in bar_worst_case(p, r.bars(i, p.side)[k][3], ch, self._tick(r)):
                    self._close_unit(sym, p, u, fill, why, d)
                self._drop_if_done(sym)

    # ---- close of day --------------------------------------------------------------------------------------
    def _roll_all(self, d):
        """Rolls and expiry closes are done at the settlement. A month whose last hour is locked, or that did not trade,
        can't be sold or bought: it is tried again the next day, until the deadline itself."""
        for sym in list(self.pos):
            p, old = self.pos[sym], self.held[sym]
            left = days_left(d, old.c.deadline)
            if left > ROLL_WINDOW:
                continue
            i, new = old.idx.get(d), self.u.m[sym].next_active(d, old)
            free = i is not None and old.trades_at_close(i)
            if free and new is not None and new.trades_at_close(new.idx[d]) \
                    and self.u.side_at(new, self.system, d) == p.side:
                sg = SIDES[p.side]
                a, b = sg * old.close[i], sg * new.close[new.idx[d]]
                for u in p.units:
                    move = (a - self._tick(old)) - u.fill
                    self.closed += move * old.spec.point * u.size
                    u.realized += move
                    u.fill = b + self._tick(new)
                    self._pay(u, 2 * u.size)
                p.shift(b - a)
                p.tick, self.held[sym] = new.tick, new
                self.rolls.append({"date": d, "symbol": sym, "from": old.name, "to": new.name, "taken": True})
                continue
            self.rolls.append({"date": d, "symbol": sym, "from": old.name, "to": None if new is None else new.name,
                               "taken": False})
            if left <= 0 or (left <= LAST_HOLD and free):
                self._force_close(sym, d, "expiry_not_rolled")

    def _force_close(self, sym, d, why):
        p, r = self.pos[sym], self.held[sym]
        j = bisect_right(r.dates, d) - 1                       # no bar today: last known settlement
        for u in p.units:
            self._close_unit(sym, p, u, SIDES[p.side] * r.close[j] - self._tick(r), why, d)
        p.units = []
        self._drop_if_done(sym)

    def _mark(self, d):
        eq, gross = self.closed, 0.0
        for sym, p in self.pos.items():
            r = self.held[sym]
            c, pt, s = r.close[bisect_right(r.dates, d) - 1], r.spec.point, SIDES[p.side]
            for u in p.units:
                eq += (s * c - u.fill) * pt * u.size
                gross += abs(c) * pt * u.size
        self.equity = eq
        return gross

    def day(self, d, last=False):
        self._new_year(d)
        self._walk_day(d)
        self._roll_all(d)
        if last:
            for sym in list(self.pos):
                self._force_close(sym, d, "end_of_window")
        self._stepdown(d)
        gross = self._mark(d)
        self.daily.append({"date": d, "equity": self.equity, "closed": self.closed, "notional": self.notional,
                           "gross": gross, "units": sum(len(p.units) for p in self.pos.values())})

    def run(self):
        for k, d in enumerate(self.cal):
            self.day(d, last=k == len(self.cal) - 1)
        return self
