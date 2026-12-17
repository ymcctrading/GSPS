"""Synthetic bars for unit tests only. No market data is read anywhere in the tests."""
import datetime as dt

import numpy as np

from src047.engine import Series


def weekdays(n, start=dt.date(2010, 1, 4)):
    out, d = [], start
    while len(out) < n:
        if d.weekday() < 5:
            out.append(d)
        d += dt.timedelta(days=1)
    return out


class Builder:
    """Append bars; flat bars have range +/-0.5 so TR = 1.0 and N settles at 1.0."""

    def __init__(self, start=dt.date(2010, 1, 4)):
        self.o, self.h, self.l, self.c, self.div = [], [], [], [], []
        self.start = start

    def bar(self, o, h, l, c, div=0.0):
        self.o.append(o); self.h.append(h); self.l.append(l); self.c.append(c); self.div.append(div)
        return self

    def flat(self, n, px=100.0):
        for _ in range(n):
            self.bar(px, px + 0.5, px - 0.5, px)
        return self

    def series(self):
        n = len(self.c)
        return Series(dates=weekdays(n, self.start), open=np.array(self.o), high=np.array(self.h),
                      low=np.array(self.l), close=np.array(self.c), div=np.array(self.div))
