"""One position's units, adds, stops and exits, in signed space (a short is a long on negated prices).
Shared by the account engine and by the "would the new month hold this position?" check. ref: SRC-047."""
from __future__ import annotations

from dataclasses import dataclass, field

MAX_UNITS = 4


@dataclass
class Unit:
    fill: float                  # actual fill, slippage included; moves with a roll
    stop: float
    size: int
    n: float                     # N on the day this unit was bought
    date: object = None
    first_fill: float = 0.0
    realized: float = 0.0        # price units banked at rolls, net of roll slippage
    costs: float = 0.0           # commissions in dollars


@dataclass
class Position:
    side: int                    # 0 long, 1 short
    n: float                     # Monday's N, refreshed each week: it sizes the next add, its stop and the stop moves
    units: list = field(default_factory=list)
    last_fill: float = 0.0       # where the next 1/2 N is measured from: the last actual fill, or a skipped level
    skipped: int = 0             # adds a limit or the size refused; gone for this trade
    entry_date: object = None
    pos_id: int = 0

    def refresh(self, n: float):
        if n == n and n > 0:
            self.n = n

    def can_add(self) -> bool:
        return bool(self.units) and len(self.units) + self.skipped < MAX_UNITS

    def add_trigger(self) -> float:
        return self.last_fill + 0.5 * self.n

    def add(self, fill: float, size: int, date=None) -> Unit:
        for u in self.units:
            u.stop += 0.5 * self.n
        u = Unit(fill=fill, stop=fill - 2.0 * self.n, size=size, n=self.n, date=date, first_fill=fill)
        self.units.append(u)
        self.last_fill = fill
        if self.entry_date is None:
            self.entry_date = date
        return u

    def skip(self, level: float):
        """A refused add: stops stay, and the next add is 1/2 N past the level that was missed."""
        self.skipped += 1
        self.last_fill = level

    def shift(self, gap: float):
        """A roll moves stops and the add level by the price gap between the two months."""
        for u in self.units:
            u.stop += gap
        self.last_fill += gap


def buy_fill(o: float, level: float, tick: float) -> float:
    """Signed-space entry: the open if it is already beyond the level, else the level plus one tick."""
    return o if o >= level else level + tick


def sell_fill(o: float, level: float, tick: float) -> float:
    return o if o <= level else level - tick


def _leave(p: Position, l, channel, fill, tags):
    out = []
    for u in p.units:
        eff = max(u.stop, channel)                               # whichever of stop and channel is met first
        if l <= eff:
            out.append((u, fill(eff), tags[0] if channel >= u.stop else tags[1]))
    gone = {id(u) for u, _, _ in out}
    p.units = [u for u in p.units if id(u) not in gone]
    return out


def bar_exits(p: Position, o, l, channel, tick):
    """Units that leave in this bar, as [(unit, fill, why)]."""
    return _leave(p, l, channel, lambda eff: sell_fill(o, eff, tick), ("channel", "stop"))


def bar_adds(p: Position, h, order):
    """1/2 N adds. order(level) places one and returns True when it is filled."""
    while p.can_add() and h >= p.add_trigger():
        level = p.add_trigger()
        if not order(level):
            p.skip(level)


def bar_worst_case(p: Position, l, channel, tick):
    """Units whose stop or system exit lies inside the bar they were filled (or their stop was raised) in: the order
    inside one bar is unknown, so the exit is taken as hit."""
    return _leave(p, l, channel, lambda eff: eff - tick, ("channel_same_bar", "stop_same_bar"))
