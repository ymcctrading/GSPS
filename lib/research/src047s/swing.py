"""The swing, its two levels and the trend, for one contract month. ref: SRC-047-S; W, T and A numbers are the table's."""
from __future__ import annotations

import numpy as np

from src047p.market import Ready, _grid

NAN = float("nan")
UP, DOWN = 0, 1                 # the same numbers as the long and short sides


def swing_days(high, low):
    """Per day, after its close: (swing, last fixed peak, last fixed valley). swing is UP, DOWN or None."""
    out = []
    swing, peak, valley = None, NAN, NAN
    ups = downs = 0
    since = 0                                          # first day of the leg being measured
    for i in range(len(high)):
        if i:
            higher, lower = high[i] > high[i - 1], low[i] < low[i - 1]
            if higher and lower:
                pass                                   # W-04: an outside bar leaves the count where it was
            elif higher:
                ups, downs = ups + 1, 0                # W-01
            elif lower:
                ups, downs = 0, downs + 1              # W-02
            else:
                ups = downs = 0                        # W-03: an inside bar restarts the count
            if ups >= 2 and swing != UP:
                if swing == DOWN:                      # W-07: lowest low since the peak
                    j = min(range(since, i + 1), key=lambda q: low[q])
                    valley, since = low[j], j + 1
                swing = UP
            elif downs >= 2 and swing != DOWN:
                if swing == UP:                        # W-06: highest high since the valley
                    j = max(range(since, i + 1), key=lambda q: high[q])
                    peak, since = high[j], j + 1
                swing = DOWN
        out.append((swing, peak, valley))
    return out


class SwingReady(Ready):
    """A prepared contract whose entry and exit levels come from its own swings. Day i uses swings known at the close of
    day i-1. In signed space a short's peak is the valley and its valley is the peak."""

    @classmethod
    def convert(cls, r: Ready):
        r.__class__ = cls                              # keeps the control's N, strength and bars as they are
        r._swing()
        return r

    def _swing(self):
        known = [(None, NAN, NAN)] + swing_days(self.hi[0], [-x for x in self.hi[1]])[:-1]
        t = self.tick
        peak, valley = [k[1] for k in known], [k[2] for k in known]
        self.e20 = [self._up(peak, t), self._up([-v for v in valley], t)]                # T-01, T-02: one tick past
        self.exit = [[-x for x in self.e20[1 - s]] for s in (0, 1)]
        self.e55 = self.x10 = self.x20 = None                                            # the control's levels: not used
        self.turns, self.both, self.trend = {}, set(), []
        now = None
        for i, d in enumerate(self.dates):
            up, down = self.e20[0][i], self.exit[0][i]
            if up == up and down == down and (self.hi[0][i] >= up or self.lo[0][i] <= down):     # T-04: both fixed
                now = self._walk(d, i, up, down, now)
            self.trend.append(now)

    @staticmethod
    def _up(levels, t):
        return _grid(np.asarray(levels, float) + t)

    def _walk(self, d, i, up, down, now):
        """T-01 to T-04. An hour that reaches both levels hides their order: a trend that was running ends, and no new
        trade is taken from it (A-09)."""
        for hour, _, h, l in self.bars(i, 0):
            above, below = h >= up, l <= down
            if above and below:
                self.both.add((d, hour))
                now = None if now is None else 1 - now
            elif above and now != UP:
                now = self.turns[(d, hour)] = UP
            elif below and now != DOWN:
                now = self.turns[(d, hour)] = DOWN
        return now

    def exit_level(self, system, side, i):
        return self.exit[side][i]                                                        # A-02
