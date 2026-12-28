"""Contracts, market specs and per-contract levels. ref: SRC-047 (PLAN-FUTURES-v2 sections 2 to 4).

Prices are handled in "signed space": for a short, every price is negated and high/low swap, so a short is a long.
SIDES = (+1, -1); arrays indexed [side] with side 0 = long, 1 = short.
Every level for day i is built from bars before day i. Only the day's own bars are used for fills.
"""
from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field

import numpy as np

SIDES = (1, -1)
MIN_BARS = 64          # 55-day channel, N seed, and the 63-bar strength lookback must all exist
EPOCH = dt.date(1970, 1, 1).toordinal()
VOLUME_DAYS = 5        # active month = highest volume over the last 5 sessions up to the day before
LIQUID_SHARE = 0.5      # "sufficient volume": at least this share of the most active month's volume over those days


@dataclass(frozen=True)
class Spec:
    symbol: str
    point: float              # dollars per 1.00 of quoted price
    tick: float
    close_group: str
    loose_group: str


@dataclass
class Contract:
    """One contract month. Daily arrays share one length. bars[i] = array of rows (t, open, high, low), t = hours since
    1970 UTC, ascending; None means only the daily bar is known. close = settlement."""
    name: str
    dates: list
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    volume: np.ndarray
    last_trade: dt.date
    first_notice: dt.date | None = None
    bars: list | None = None
    tick: float | None = None            # this month's own tick, where the exchange changed it; else the market's

    def __post_init__(self):
        for f in ("open", "high", "low", "close", "volume"):
            setattr(self, f, np.asarray(getattr(self, f), float))
        n = len(self.dates)
        if any(len(getattr(self, f)) != n for f in ("open", "high", "low", "close", "volume")):
            raise ValueError(f"{self.name}: arrays differ in length")
        if any(b <= a for a, b in zip(self.dates, self.dates[1:])):
            raise ValueError(f"{self.name}: dates not ascending")
        px = np.array([self.open, self.high, self.low, self.close])
        if not np.isfinite(px).all():
            raise ValueError(f"{self.name}: missing price")
        if (self.low > self.high).any() or (self.open > self.high).any() or (self.open < self.low).any():
            raise ValueError(f"{self.name}: open/high/low inconsistent")

    @property
    def deadline(self) -> dt.date:
        """Earlier of first notice day and last trading day."""
        return self.last_trade if self.first_notice is None else min(self.first_notice, self.last_trade)


@dataclass
class Market:
    spec: Spec
    contracts: list = field(default_factory=list)


def true_range(high, low, close):
    tr = np.array(high - low, float)
    if len(tr) > 1:
        pc = close[:-1]
        tr[1:] = np.maximum.reduce([high[1:] - low[1:], high[1:] - pc, pc - low[1:]])
    return tr


def n_series(tr, seed_len: int = 20):
    """20-day simple average to start, then (19 x previous + TR) / 20."""
    n = np.full(len(tr), np.nan)
    if len(tr) >= seed_len:
        n[seed_len - 1] = np.mean(tr[:seed_len])
        for i in range(seed_len, len(tr)):
            n[i] = (19.0 * n[i - 1] + tr[i]) / 20.0
    return n


def _prior_max(x, k):
    out = np.full(len(x), np.nan)
    if len(x) > k:
        out[k:] = np.lib.stride_tricks.sliding_window_view(x, k)[:-1].max(axis=1)
    return out


def unit_contracts(notional: float, n: float, point: float, risk: float = 0.01) -> int:
    """Whole contracts: 1% of notional / (N x dollars per point), rounded down."""
    if not np.isfinite(n) or n <= 0 or notional <= 0:
        return 0
    return int(np.floor(risk * notional / (n * point) + 1e-9))


class Ready:
    """A contract with its levels, S1 filter state and intraday bars, all fixed before any account runs."""

    def __init__(self, c: Contract, spec: Spec):
        self.c, self.spec, self.name = c, spec, c.name
        self.dates = c.dates
        self.idx = {d: i for i, d in enumerate(c.dates)}
        self.close = c.close.tolist()
        n = n_series(true_range(c.high, c.low, c.close))
        self.n = n.tolist()
        self.week_n = self._weekly(n)
        st = np.full(len(n), np.nan)
        with np.errstate(divide="ignore", invalid="ignore"):
            if len(n) > 63:
                st[63:] = (c.close[63:] - c.close[:-63]) / n[63:]
        self.strength = np.where(np.isfinite(st), st, 0.0).tolist()
        self.tick = t = spec.tick if c.tick is None else c.tick
        self.hi, self.lo, self.op = [], [], []
        self.e20, self.e55, self.x10, self.x20 = [], [], [], []
        for s in SIDES:
            h, l = (c.high, c.low) if s > 0 else (-c.low, -c.high)
            self.hi.append(h.tolist())
            self.lo.append(l.tolist())
            self.op.append((s * c.open).tolist())
            self.e20.append((_prior_max(h, 20) + t).tolist())
            self.e55.append((_prior_max(h, 55) + t).tolist())
            self.x10.append((-_prior_max(-l, 10) - t).tolist())
            self.x20.append((-_prior_max(-l, 20) - t).tolist())
        self._bars_cache: dict = {}
        self.winner_at = self._filter_states()

    def _weekly(self, n):
        """Monday rule: every session of a week uses N at the last close before that week began."""
        out, key, cur = [], None, float("nan")
        for i, d in enumerate(self.dates):
            wk = d.isocalendar()[:2]
            if wk != key:
                key, cur = wk, (float(n[i - 1]) if i else float("nan"))
            out.append(cur)
        return out

    def bars(self, i, side):
        """[(t, open, high, low)] for day i in signed space, oldest first."""
        got = self._bars_cache.get((i, side))
        if got is None:
            raw = None if self.c.bars is None else self.c.bars[i]
            if raw is None or len(raw) == 0:
                d = self.dates[i]
                raw = [((d.toordinal() - EPOCH) * 24, self.c.open[i], self.c.high[i], self.c.low[i])]
            if side == 0:
                got = [(int(t), float(o), float(h), float(l)) for t, o, h, l in raw]
            else:
                got = [(int(t), -float(o), -float(l), -float(h)) for t, o, h, l in raw]
            self._bars_cache[(i, side)] = got
        return got

    def exit_level(self, book, side, i):
        return (self.x10 if book == "S1" else self.x20)[side][i]

    # ---- S1 filter -----------------------------------------------------------------------------------------
    def _filter_states(self):
        """winner_at[i] = [(bar number, last finished 20-day breakout was a winner)], steps in force from that bar.
        The state read at a bar is before any breakout made in that same bar. A breakout is one hypothetical unit:
        loser if price goes 2N against it before its 10-day exit, or if that exit makes no profit."""
        won, ph, out = False, None, []
        for i in range(len(self.dates)):
            steps = [(0, won)]
            n = self.n[i - 1] if i else float("nan")
            touched = ph is not None and (self.lo[ph[0]][i] <= max(ph[2], self._x(ph[0], i)))
            fresh = ph is None and any(self.hi[s][i] >= self.e20[s][i] for s in (0, 1))      # NaN compares False
            if touched or fresh:
                both = (self.bars(i, 0), self.bars(i, 1))
                for k in range(len(both[0])):
                    if ph is not None:
                        s, entry, stop = ph
                        _, o, _, l = both[s][k]
                        x = self._x(s, i)
                        if l <= max(stop, x):
                            won = bool(x > stop and min(o, x) > entry)       # the higher level is met first
                            ph = None
                            if steps[-1][1] != won:
                                steps.append((k, won))
                    if ph is None:
                        hits = [s for s in (0, 1) if both[s][k][2] >= self.e20[s][i]]
                        if hits and np.isfinite(n):
                            s = min(hits, key=lambda q: abs(self.e20[q][i] - both[q][k][1]))
                            e = self.e20[s][i]
                            stop = e - 2.0 * n
                            if both[s][k][3] <= stop:                         # same bar: worse case, a loser
                                won = False
                                if k + 1 < len(both[0]) and steps[-1][1] != won:
                                    steps.append((k + 1, won))
                            else:
                                ph = (s, e, stop)
            out.append(steps)
        return out

    def _x(self, s, i):
        x = self.x10[s][i]
        return x if x == x else float("-inf")

    def last_won(self, i, k) -> bool:
        state = False
        for b, w in self.winner_at[i]:
            if b <= k:
                state = w
        return state

    def entry_level(self, book, side, i, k):
        """Price that triggers an entry on this contract at bar k of day i."""
        if book == "S2" or self.last_won(i, k):
            return self.e55[side][i]
        return self.e20[side][i]


class ReadyMarket:
    """A market's contracts plus, per session, the active month chosen from volume up to the day before."""

    def __init__(self, m: Market):
        self.spec = m.spec
        self.contracts = sorted((Ready(c, m.spec) for c in m.contracts), key=lambda r: (r.c.deadline, r.name))
        self.dates = sorted({d for r in self.contracts for d in r.dates})
        self.day = {d: i for i, d in enumerate(self.dates)}
        nd = len(self.dates)
        vol = np.zeros((len(self.contracts), nd))
        for j, r in enumerate(self.contracts):
            for d, v in zip(r.dates, r.c.volume):
                vol[j, self.day[d]] = v
        cs = np.concatenate([np.zeros((len(self.contracts), 1)), np.cumsum(vol, axis=1)], axis=1)
        self.recent = np.zeros_like(vol)                                       # sums days i-5 .. i-1
        for i in range(nd):
            self.recent[:, i] = cs[:, i] - cs[:, max(0, i - VOLUME_DAYS)]
        self.active = [self._best(i, d, None) for i, d in enumerate(self.dates)]
        self.pick = [[self._pick(i, d, s) for i, d in enumerate(self.dates)] for s in (0, 1)]

    def _best(self, i, d, after, min_left=4):
        best, bv = None, 0.0
        for j, r in enumerate(self.contracts):
            if after is not None and r.c.deadline <= after:
                continue
            k = r.idx.get(d)
            if k is None or k < MIN_BARS or days_left(d, r.c.deadline) < min_left:
                continue
            if self.recent[j, i] > bv:
                best, bv = r, self.recent[j, i]
        return best

    def _pick(self, i, d, side):
        """Month a new trade uses: the strongest for a buy, the weakest for a sale, by strength at the close before,
        among months with at least LIQUID_SHARE of the most active month's recent volume. Ties: the more active."""
        top = self.active[i]
        if top is None:
            return None
        floor = LIQUID_SHARE * self.recent[self.contracts.index(top), i]
        best = None
        for j, r in enumerate(self.contracts):
            k = r.idx.get(d)
            if k is None or k < MIN_BARS or days_left(d, r.c.deadline) < 4 or self.recent[j, i] < floor:
                continue
            key = (SIDES[side] * r.strength[k - 1], self.recent[j, i])
            if best is None or key > best[0]:
                best = (key, r)
        return best[1]

    def next_active(self, d, held: Ready):
        """Most active month expiring after the held one."""
        i = self.day.get(d)
        return None if i is None else self._best(i, d, held.c.deadline, min_left=16)


def days_left(d: dt.date, deadline: dt.date) -> int:
    """Weekdays from d to the deadline (holidays not removed: the count must be knowable in advance)."""
    return int(np.busday_count(d, deadline))
