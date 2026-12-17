"""Pyramid and stop arithmetic for one position. ref: SRC-047 R5, R6, R10.

Prices here are raw fills; slippage is applied by the engine before a fill reaches this class.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional


@dataclass
class Unit:
    fill: float
    shares: int
    stop: float
    date: object = None
    reentry: bool = False


@dataclass
class Position:
    direction: int            # +1 long, -1 short
    n: float                  # N frozen at entry (R6)
    system: str               # "S1" or "S2"
    exit_len: int             # 10 (S1) or 20 (S2)
    whipsaw: bool = False
    units: list = field(default_factory=list)
    last_fill: Optional[float] = None
    entry_date: object = None
    # whipsaw: original fill prices of units stopped out and waiting for re-entry
    pending_reentry: list = field(default_factory=list)

    @property
    def stop_dist(self) -> float:
        return (0.5 if self.whipsaw else 2.0) * self.n

    def next_add_trigger(self) -> float:
        """Price 1/2 N beyond the last actual fill (R5)."""
        return self.last_fill + self.direction * 0.5 * self.n

    def add_unit(self, fill: float, shares: int, date=None, reentry: bool = False) -> Unit:
        """Add a unit at `fill`. Standard rules: earlier stops move 1/2 N in favour; the new unit's
        stop is 2N from its own fill, so a gap fill keeps its own stop (R6). Whipsaw: stops never move."""
        if self.units and not self.whipsaw:
            for u in self.units:
                u.stop += self.direction * 0.5 * self.n
        u = Unit(fill=fill, shares=shares, stop=fill - self.direction * self.stop_dist, date=date, reentry=reentry)
        self.units.append(u)
        self.last_fill = fill
        if self.entry_date is None:
            self.entry_date = date
        return u

    @property
    def shares(self) -> int:
        return sum(u.shares for u in self.units)

    def stops(self) -> list:
        return [u.stop for u in self.units]
