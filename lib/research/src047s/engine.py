"""One practice account trading the swing. Size, 2N stop, adds, limits, account cuts, costs and rolls are the control's own
code (src047p); only the entry and the exit level differ. ref: SRC-047-S, approved table of 2026-12-30."""
from __future__ import annotations

from dataclasses import dataclass

from src047p import engine as control
from src047p.market import days_left

from .swing import SwingReady


@dataclass
class Config(control.Config):
    system: str = "SW"

    def __post_init__(self):
        if self.system != "SW":
            raise ValueError(f"unknown system {self.system!r}")


class Universe(control.Universe):
    def __init__(self, markets: list, slippage: bool = True):
        super().__init__(markets, slippage)
        for rm in self.m.values():
            for r in rm.contracts:
                SwingReady.convert(r)

    def side_at(self, r, system, d):
        """The roll test: the new month's own trend at that close (A-10)."""
        i = r.idx.get(d)
        return None if i is None else r.trend[i]


class Engine(control.Engine):
    def __init__(self, uni: Universe, cfg: Config):
        super().__init__(uni, cfg)
        self._left: dict = {}                      # symbol -> contract its last closed unit sat in

    def _close_unit(self, sym, p, u, fill, why, d):
        self._left[sym] = self.held[sym]
        super()._close_unit(sym, p, u, fill, why, d)

    def _wanted(self, sym, r, i, k, d, blocked, sides, closed):
        """Entry this bar: only the hour the trend turns (A-01, A-07). The trade that turns a position round goes on the
        month that was held (A-03, A-04); any other uses the month the control would pick for that side. A side refused earlier the same day may be tried again:
        a new trend change is a new signal, so `blocked` isn't read."""
        at = (d, r.bars(i, 0)[k][0])
        held = None if closed is None else self._left[sym]
        if held is not None and (at in held.both or held.turns.get(at) == 1 - closed):
            if r is not held:
                return None
            sides = (1 - closed,)
        if at in r.both and sides:
            self._refuse(d, sym, sides[0], "both_levels_same_hour", "entry")
            return None
        s = r.turns.get(at)
        if s is None or s not in sides or s == closed:
            return None
        if days_left(d, r.c.deadline) < 4:                                    # the control opens nothing this late
            self._refuse(d, sym, s, "month_ending", "entry")
            return None
        return s, r.e20[s][i]
