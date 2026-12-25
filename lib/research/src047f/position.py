"""One position's units, adds, stops and exits, in signed space (a short is a long on negated prices).
Shared by the account engine and by the "would the new month hold this position?" check. ref: SRC-047."""
from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class Unit:
    fill: float                  # actual fill, slippage included; moves with a roll
    stop: float
    size: int
    date: object = None
    first_fill: float = 0.0
    realized: float = 0.0        # price units banked at rolls, net of roll slippage
    costs: float = 0.0           # commissions in dollars
    reentry: bool = False
    origin: float = 0.0          # whipsaw: the unit's original entry price, kept through every re-entry


@dataclass
class Position:
    side: int                    # 0 long, 1 short
    n: float                     # N from when the trade was put on
    book: str
    whipsaw: bool = False
    units: list = field(default_factory=list)
    last_fill: float = 0.0
    pending: list = field(default_factory=list)     # whipsaw: original entry prices waiting for re-entry
    entry_date: object = None
    pos_id: int = 0
    add_blocked: object = None                      # day on which an add was refused (one try a day)

    def add_trigger(self) -> float:
        return self.last_fill + 0.5 * self.n        # 1/2 N from the ACTUAL fill of the previous order

    def add(self, fill: float, size: int, date=None, reentry=False, origin=None) -> Unit:
        dist = 0.5 * self.n if self.whipsaw else 2.0 * self.n
        if not self.whipsaw:
            for u in self.units:
                u.stop += 0.5 * self.n
        u = Unit(fill=fill, stop=fill - dist, size=size, date=date, first_fill=fill, reentry=reentry,
                 origin=fill if origin is None else origin)
        self.units.append(u)
        if not reentry:
            self.last_fill = fill
        if self.entry_date is None:
            self.entry_date = date
        return u

    def shift(self, gap: float):
        """A roll moves stops, add levels and waiting re-entries by the price gap between the two months."""
        for u in self.units:
            u.stop += gap
            u.origin += gap
        self.last_fill += gap
        self.pending = [p + gap for p in self.pending]


def buy_fill(o: float, level: float, tick: float) -> float:
    """Signed-space entry: the open if it is already beyond the level, else the level plus one tick."""
    return o if o >= level else level + tick


def sell_fill(o: float, level: float, tick: float) -> float:
    return o if o <= level else level - tick


def bar_exits(p: Position, o, l, channel, tick):
    """Units that leave in this bar, as [(unit, fill, why)]. Whichever of stop and channel is met first."""
    out = []
    for u in p.units:
        eff = max(u.stop, channel)
        if l <= eff:
            out.append((u, sell_fill(o, eff, tick), "channel" if channel >= u.stop else "stop"))
    if out:
        gone = {id(u) for u, _, _ in out}
        p.units = [u for u in p.units if id(u) not in gone]
        if p.whipsaw and l > channel:
            p.pending += [u.origin for u, _, w in out if w == "stop"]
    if l <= channel:
        p.pending = []
    return out


def bar_adds(p: Position, o, h, max_units, order):
    """Re-entries (whipsaw) then 1/2 N adds. order(level, reentry) places it and returns True when filled."""
    for lv in sorted(p.pending):
        if h >= lv and len(p.units) < max_units:
            if order(lv, True):
                p.pending.remove(lv)
    if not p.units:
        return
    while len(p.units) + len(p.pending) < max_units and h >= p.add_trigger():
        if not order(p.add_trigger(), False):
            return


def bar_worst_case(p: Position, l, tick):
    """Units whose stop lies inside the bar they were filled (or their stop was raised) in: the order inside one
    bar is unknown, so the stop is taken as hit. ("Stop first", now at bar level.)"""
    out = [(u, u.stop - tick, "stop_same_bar") for u in p.units if l <= u.stop]
    if out:
        gone = {id(u) for u, _, _ in out}
        p.units = [u for u in p.units if id(u) not in gone]
        if p.whipsaw:
            p.pending += [u.origin for u, _, _ in out]
    return out
