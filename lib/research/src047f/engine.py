"""Account engine for the SRC-047 rules on futures. ref: SRC-047; PLAN-FUTURES-v2.

Events are placed in order by intraday bar. Inside one bar the order is unknown, so exits come first, then adds and
re-entries, then new entries (strongest first), then any unit whose stop lies inside the bar is stopped out.
No collateral interest and no margin model. Trading size is set by the notional account; equity is marked at settlement.
"""
from __future__ import annotations

import datetime as dt
from bisect import bisect_right
from dataclasses import dataclass, field

import numpy as np

from .market import SIDES, Ready, ReadyMarket, days_left, unit_contracts
from .position import Position, bar_adds, bar_exits, bar_worst_case, buy_fill, sell_fill

ROLL_WINDOW = 15       # weekdays before the deadline from which a roll is checked each close
LAST_HOLD = 3          # weekdays before the deadline at which an unrolled position is closed


@dataclass
class Config:
    system: str = "S1"
    mix: bool = False
    whipsaw: bool = False
    start_equity: float = 1_000_000.0
    risk: float = 0.01
    max_units: int = 4
    close_cap: int = 6
    loose_cap: int = 10
    dir_cap: int = 12
    commission: float = 3.0            # dollars per contract per side
    slippage: bool = True              # one tick per side on trigger, stop and roll fills
    start: dt.date | None = None
    end: dt.date | None = None
    schedule: dict | None = None       # {(book, symbol, date): side index}: the random-entry baseline

    @property
    def books(self):
        return ("S1", "S2") if self.mix else (self.system,)


def holds_from(r: Ready, book, whipsaw, side, i0, i1, entry_at_open, slip) -> bool:
    """Would a trade opened on contract r on day i0 (at its open) still be held at the close of day i1?"""
    p = _open_shadow(r, book, whipsaw, side, r.op[side][i0], i0, slip) if entry_at_open else None
    for i in range(i0, i1 + 1):
        if not _shadow_day(r, p, i, 0 if i > i0 else -1, slip):
            return False
    return True


def _open_shadow(r, book, whipsaw, side, fill, i, slip):
    p = Position(side=side, n=r.week_n[i], book=book, whipsaw=whipsaw)
    p.add(fill, 1)
    return p


def _shadow_bar(r, p, bar, i, slip, opened_now=False):
    """One bar of an uncapped one-lot-per-unit position. Returns False once it is over."""
    _, o, h, l = bar
    ch = r.exit_level(p.book, p.side, i)
    if not opened_now:
        bar_exits(p, o, l, ch, slip)
        if not p.units and not p.pending:
            return False

    def order(level, reentry):
        p.add(buy_fill(o, level, slip), 1, reentry=reentry, origin=level if reentry else None)
        return True

    bar_adds(p, o, h, 4, order)
    bar_worst_case(p, l, slip)
    return bool(p.units or p.pending)


def _shadow_day(r, p, i, opened_bar, slip):
    s = p.side
    if opened_bar == 0 and not p.pending and r.lo[s][i] > max(max(u.stop for u in p.units), r.exit_level(p.book, s, i)) \
            and (len(p.units) >= 4 or r.hi[s][i] < p.add_trigger()):
        return True
    for k, b in enumerate(r.bars(i, s)):
        if not _shadow_bar(r, p, b, i, slip, opened_now=(opened_bar == -1 and k == 0)):
            return False
    return True


def system_sides(r: Ready, book, whipsaw, slip) -> list:
    """The system run alone on one contract's own prices: side held at each close (0, 1, or None). One simplification: a
    second entry on the same side on the day a position closed is left out; it can matter only on that one day."""
    out, p = [], None
    for i in range(len(r.dates)):
        if not np.isfinite(r.week_n[i]):
            out.append(None)
            continue
        if p is not None and _shadow_day(r, p, i, 0, slip):
            out.append(p.side)
            continue
        last_side, p = (p.side if p is not None else None), None
        if any(r.hi[s][i] >= r.e20[s][i] for s in (0, 1)):
            for k in range(len(r.bars(i, 0))):
                if p is not None:
                    if not _shadow_bar(r, p, r.bars(i, p.side)[k], i, slip):
                        p = None
                    continue
                hits = [(abs(r.entry_level(book, s, i, k) - r.bars(i, s)[k][1]), s) for s in (0, 1)
                        if s != last_side and r.bars(i, s)[k][2] >= r.entry_level(book, s, i, k)]
                if hits:
                    s = min(hits)[1]
                    b = r.bars(i, s)[k]
                    p = _open_shadow(r, book, whipsaw, s, buy_fill(b[1], r.entry_level(book, s, i, k), slip), i, slip)
                    if not _shadow_bar(r, p, b, i, slip, opened_now=True):
                        p = None
        out.append(p.side if p is not None else None)
    return out


class Universe:
    """Prepared markets plus the cached "system run alone" result that the roll rule reads."""

    def __init__(self, markets: list, slippage: bool = True):
        self.m = {m.spec.symbol: ReadyMarket(m) for m in markets}
        self.slippage = slippage
        self._sides: dict = {}
        self.dates = sorted({d for rm in self.m.values() for d in rm.dates})

    def side_at(self, r: Ready, book, whipsaw, d):
        key = (r.spec.symbol, r.name, book, whipsaw)
        if key not in self._sides:
            self._sides[key] = system_sides(r, book, whipsaw, r.tick if self.slippage else 0.0)
        i = r.idx.get(d)
        return None if i is None else self._sides[key][i]


class Engine:
    def __init__(self, uni: Universe, cfg: Config):
        if cfg.slippage != uni.slippage:
            raise ValueError("slippage setting differs between universe and account")
        self.u, self.cfg = uni, cfg
        self.cal = [d for d in uni.dates if (cfg.start is None or d >= cfg.start) and (cfg.end is None or d <= cfg.end)]
        self.banked = cfg.start_equity         # start + closed P&L - commissions
        self.equity = self.notional = self.year_start = self.next_cut = cfg.start_equity
        self.year = None
        self.pos: dict = {}                    # (book, symbol) -> Position
        self.held: dict = {}                   # (book, symbol) -> Ready contract it sits in
        self.trades, self.skips, self.daily, self.rolls, self.stepdowns = [], [], [], [], []
        self.zero_small = self.unit_orders = 0
        self._id = 0

    # ---- size, caps, money ---------------------------------------------------------------------------------
    def _tick(self, r):
        return r.tick if self.cfg.slippage else 0.0

    def _cap(self, book, sym, side):
        spec = self.u.m[sym].spec
        p = self.pos.get((book, sym))
        if p is not None and len(p.units) >= self.cfg.max_units:
            return "cap_market"
        close = loose = total = 0
        for (b, s), q in self.pos.items():
            if b != book or q.side != side:
                continue
            k, sp = len(q.units), self.u.m[s].spec
            total += k
            close += k if sp.close_group == spec.close_group else 0
            loose += k if sp.loose_group == spec.loose_group else 0
        if close >= self.cfg.close_cap:
            return "cap_close"
        if loose >= self.cfg.loose_cap:
            return "cap_loose"
        return "cap_direction" if total >= self.cfg.dir_cap else None

    def _related(self, a, b):
        """Closely or loosely correlated markets, as grouped for the unit limits."""
        x, y = self.u.m[a].spec, self.u.m[b].spec
        return x.close_group == y.close_group or x.loose_group == y.loose_group

    def _size(self, r, i):
        base = self.notional * (0.5 if self.cfg.mix else 1.0)
        return unit_contracts(base, r.week_n[i], r.spec.point, self.cfg.risk), \
            unit_contracts(base / 10.0, r.week_n[i], r.spec.point, self.cfg.risk)

    def _permit(self, book, sym, side, d, kind, r):
        """Contracts allowed for one unit, or 0 with the refusal logged."""
        why = self._cap(book, sym, side)
        size, small = self._size(r, r.idx[d])
        if why is None and size <= 0:
            why = "zero_contracts"
        if why is not None:
            self.skips.append({"date": d, "symbol": sym, "book": book, "reason": why, "kind": kind})
            return 0
        self.unit_orders += 1
        self.zero_small += small <= 0
        return size

    def _pay(self, u, size):
        c = self.cfg.commission * size
        u.costs += c
        self.banked -= c

    def _close_unit(self, book, sym, p, u, fill, why, d):
        pt = self.u.m[sym].spec.point
        self._pay(u, u.size)
        move = fill - u.fill
        self.banked += move * pt * u.size
        moved = u.realized + move
        self.trades.append({
            "symbol": sym, "system": book, "dir": SIDES[p.side], "pos_id": p.pos_id, "pos_entry_date": p.entry_date,
            "entry_date": u.date, "exit_date": d, "entry": SIDES[p.side] * u.first_fill, "exit": SIDES[p.side] * fill,
            "contracts": u.size, "n": p.n, "pnl": moved * pt * u.size - u.costs, "costs": u.costs,
            "r": moved / p.n, "reason": why, "reentry": u.reentry})

    def _drop_if_done(self, key):
        p = self.pos.get(key)
        if p is not None and not p.units and not p.pending:
            del self.pos[key], self.held[key]

    # ---- one day -------------------------------------------------------------------------------------------
    def _new_year(self, d):
        if self.year != d.year:
            self.year = d.year
            self.year_start = self.notional = self.equity
            self.next_cut = self.equity - 0.10 * self.notional

    def _stepdown(self, d):
        """Each loss of 10% OF THE CURRENT NOTIONAL SIZE cuts that size by 20%; the full size returns once equity
        is back at its start-of-year level. $1,000,000: cuts at losses of 100,000, 180,000, 244,000, ..."""
        if self.equity >= self.year_start:
            if self.notional != self.year_start:
                self.stepdowns.append({"date": d, "notional": self.year_start, "kind": "restored"})
            self.notional = self.year_start
            self.next_cut = self.year_start - 0.10 * self.notional
            return
        while self.notional > 1.0 and self.equity <= self.next_cut + 1e-6:
            self.notional *= 0.8
            self.next_cut -= 0.10 * self.notional
            self.stepdowns.append({"date": d, "notional": self.notional, "kind": "cut"})

    def _touched(self, key, r, i):
        p, s = self.pos[key], self.pos[key].side
        if r.lo[s][i] <= r.exit_level(p.book, s, i) or any(r.lo[s][i] <= u.stop for u in p.units):
            return True
        if any(r.hi[s][i] >= x for x in p.pending):
            return True
        return bool(p.units) and len(p.units) + len(p.pending) < self.cfg.max_units and r.hi[s][i] >= p.add_trigger()

    def _live_keys(self, d):
        """{(book, symbol): [(contract, day number, sides a new trade may take on it)]} for pairs whose day needs its
        intraday bars walked. The held contract comes first; new trades use the month picked for each side."""
        out = {}
        for sym, rm in self.u.m.items():
            t = rm.day.get(d)
            if t is None:
                continue
            for b in self.cfg.books:
                key = (b, sym)
                held = self.held.get(key)
                if held is not None and (d not in held.idx or not self._touched(key, held, held.idx[d])):
                    continue
                rows = [] if held is None else [(held, held.idx[d], [])]
                wake = held is not None
                for s in (0, 1):
                    r = rm.pick[s][t]
                    if r is None:
                        continue
                    i = r.idx[d]
                    if self.cfg.schedule is not None:
                        if self.cfg.schedule.get((b, sym, d)) != s:
                            continue
                        wake = True
                    wake = wake or r.hi[s][i] >= r.e20[s][i]
                    same = next((x for x in rows if x[0] is r), None)
                    if same is None:
                        rows.append((r, i, [s]))
                    else:
                        same[2].append(s)
                if wake and rows:
                    out[key] = rows
        return out

    def _wanted(self, key, r, i, k, d, blocked, sides):
        """Entry this bar: (side, level) or None."""
        book, sym = key
        if self.cfg.schedule is not None:
            s = self.cfg.schedule.get((book, sym, d))
            return (s, r.op[s][i]) if s in sides and k == 0 else None
        hits = []
        for s in sides:
            if s in blocked:
                continue
            _, o, h, _ = r.bars(i, s)[k]
            if h < r.e20[s][i]:
                continue
            if book == "S1" and r.last_won(i, k) and ("skip", s) not in blocked:
                blocked.add(("skip", s))
                self.skips.append({"date": d, "symbol": sym, "book": book, "reason": "s1_filter_last_winner",
                                   "kind": "entry"})
            lv = r.entry_level(book, s, i, k)
            if h >= lv:
                hits.append((abs(lv - o), s, lv))
        return min(hits)[1:] if hits else None

    def _enter(self, key, r, i, bar, side, level, d):
        book, sym = key
        size = self._permit(book, sym, side, d, "entry", r)
        if not size:
            return False
        self._id += 1
        p = Position(side=side, n=r.week_n[i], book=book, whipsaw=self.cfg.whipsaw, pos_id=self._id)
        self.pos[key], self.held[key] = p, r
        self._pay(p.add(buy_fill(bar[1], level, self._tick(r)), size, d), size)
        return True

    def _adds(self, key, bar, d):
        p, (book, sym) = self.pos[key], key
        if p.add_blocked == d:
            return

        def order(level, reentry):
            size = self._permit(book, sym, p.side, d, "reentry" if reentry else "add", self.held[key])
            if not size:
                p.add_blocked = d
                return False
            u = p.add(buy_fill(bar[1], level, self._tick(self.held[key])), size, d, reentry, level if reentry else None)
            self._pay(u, size)
            return True

        bar_adds(p, bar[1], bar[2], self.cfg.max_units, order)

    def _walk_day(self, d):
        live = self._live_keys(d)
        if not live:
            return
        at: dict = {}
        for key, rows in live.items():
            for r, i, sides in rows:
                for k, b in enumerate(r.bars(i, 0)):
                    at.setdefault(b[0], []).append((key, r, i, k, sides))
        blocked = {key: set() for key in live}
        for t in sorted(at):
            here = at[t]
            just_closed = set()
            for key, r, i, k, _ in here:                                               # 1. exits
                p = self.pos.get(key)
                if p is None or self.held[key] is not r:
                    continue
                _, o, _, l = r.bars(i, p.side)[k]
                for u, fill, why in bar_exits(p, o, l, r.exit_level(p.book, p.side, i), self._tick(r)):
                    self._close_unit(*key, p, u, fill, why, d)
                self._drop_if_done(key)
                if key not in self.pos:
                    just_closed.add((key, p.side))                                     # no same-side entry in this bar
            for key, r, i, k, _ in here:                                               # 2. re-entries, adds
                if key in self.pos and self.held[key] is r:
                    self._adds(key, r.bars(i, self.pos[key].side)[k], d)
            want = []
            for key, r, i, k, sides in here:                                           # 3. new entries
                if key in self.pos:
                    continue
                w = self._wanted(key, r, i, k, d, blocked[key], sides)
                if w is not None and (key, w[0]) not in just_closed:
                    st = r.strength[i - 1] * SIDES[w[0]]
                    row = (self.cfg.books.index(key[0]), w[0], -st, key[1], key, r, i, k, w[1])
                    far = abs(w[1] - r.bars(i, w[0])[k][1]) / r.week_n[i]
                    old = next((n for n, (x, _) in enumerate(want) if x[4] == key), None)
                    if old is None:
                        want.append((row, far))
                    elif far < want[old][1]:       # a buy on one month and a sale on another: the one nearer the open
                        want[old] = (row, far)
            taken = []                           # signals that come together: one market per related group and side
            for _, s, _, _, key, r, i, k, lv in sorted((x for x, _ in want), key=lambda x: x[:4]):
                if self.cfg.schedule is None and any(b == key[0] and q == s and self._related(x, key[1])
                                                     for b, x, q in taken):
                    self.skips.append({"date": d, "symbol": key[1], "book": key[0], "reason": "weaker_in_group",
                                       "kind": "entry"})
                    blocked[key].add(s)
                    continue
                bar = r.bars(i, s)[k]
                if self._enter(key, r, i, bar, s, lv, d):
                    taken.append((key[0], key[1], s))
                    self._adds(key, bar, d)
                else:
                    blocked[key].add(s)                                                # one try a day
            for key, r, i, k, _ in here:                                               # 4. worse case inside the bar
                p = self.pos.get(key)
                if p is None or self.held[key] is not r:
                    continue
                for u, fill, why in bar_worst_case(p, r.bars(i, p.side)[k][3], self._tick(r)):
                    self._close_unit(*key, p, u, fill, why, d)
                self._drop_if_done(key)

    # ---- close of day --------------------------------------------------------------------------------------
    def _would_hold(self, key, p, new: Ready, d):
        if self.cfg.schedule is None:
            return self.u.side_at(new, p.book, p.whipsaw, d) == p.side
        i0, i1 = new.idx.get(p.entry_date), new.idx.get(d)
        if i0 is None or i1 is None or not np.isfinite(new.week_n[i0]):
            return False
        return holds_from(new, p.book, p.whipsaw, p.side, i0, i1, True, self._tick(new))

    def _roll_all(self, d):
        for key in list(self.pos):
            p, old = self.pos[key], self.held[key]
            left = days_left(d, old.c.deadline)
            if left > ROLL_WINDOW:
                continue
            i = old.idx.get(d)
            new = self.u.m[key[1]].next_active(d, old)
            if i is not None and new is not None and self._would_hold(key, p, new, d):
                sg = SIDES[p.side]
                a, b = sg * old.close[i], sg * new.close[new.idx[d]]
                for u in p.units:
                    move = (a - self._tick(old)) - u.fill
                    self.banked += move * old.spec.point * u.size
                    u.realized += move
                    u.fill = b + self._tick(new)
                    self._pay(u, 2 * u.size)
                p.shift(b - a)
                self.held[key] = new
                self.rolls.append({"date": d, "symbol": key[1], "book": key[0], "from": old.name, "to": new.name,
                                   "taken": True})
                continue
            self.rolls.append({"date": d, "symbol": key[1], "book": key[0], "from": old.name,
                               "to": None if new is None else new.name, "taken": False})
            if left <= LAST_HOLD:
                self._force_close(key, d, "expiry_not_rolled")

    def _force_close(self, key, d, why):
        p, r = self.pos[key], self.held[key]
        j = r.idx.get(d)
        if j is None:
            j = bisect_right(r.dates, d) - 1                   # no bar today: last known settlement
        for u in p.units:
            self._close_unit(*key, p, u, SIDES[p.side] * r.close[j] - self._tick(r), why, d)
        p.units, p.pending = [], []
        self._drop_if_done(key)

    def _mark(self, d):
        eq, gross = self.banked, 0.0
        for key, p in self.pos.items():
            r = self.held[key]
            i = r.idx.get(d)
            if i is None:
                i = bisect_right(r.dates, d) - 1
            c, pt = r.close[i], r.spec.point
            s = SIDES[p.side]
            for u in p.units:
                eq += (s * c - u.fill) * pt * u.size
                gross += abs(c) * pt * u.size
        self.equity = eq
        return gross

    def run(self):
        for k, d in enumerate(self.cal):
            self._new_year(d)
            self._walk_day(d)
            self._roll_all(d)
            if k == len(self.cal) - 1:
                for key in list(self.pos):
                    self._force_close(key, d, "end_of_window")
            gross = self._mark(d)
            self._stepdown(d)
            self.daily.append({"date": d, "equity": self.equity, "notional": self.notional, "gross": gross,
                               "units": sum(len(p.units) for p in self.pos.values())})
        return self
