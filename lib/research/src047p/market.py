"""Contracts, market specs and per-contract levels. ref: SRC-047, approved table of 2026-12-30.

Prices are handled in "signed space": for a short, every price is negated and high/low swap, so a short is a long.
SIDES = (+1, -1); arrays indexed [side] with side 0 = long, 1 = short.
Every level for day i is built from bars before day i. Only the day's own bars are used for fills.
"""
from __future__ import annotations

import datetime as dt
from bisect import bisect_left
from dataclasses import dataclass, field

import numpy as np

SIDES = (1, -1)
MIN_BARS = 64          # 55-day channel, N seed, and the 63-bar strength lookback must all exist
EPOCH = dt.date(1970, 1, 1).toordinal()
VOLUME_DAYS = 5        # active month = highest volume over the last 5 sessions up to the day before
ROLL_WINDOW, LAST_HOLD = 15, 3     # weekdays before the deadline: roll checked from, unrolled trade closed at
LIQUID_SHARE = 0.5      # "sufficient volume": at least this share of the most active month's volume over those days


@dataclass(frozen=True)
class Spec:
    symbol: str
    point: float              # dollars per 1.00 of quoted price
    tick: float
    close_group: str
    loose_group: str


# dollars per 1.00 of quoted price, tick, closely correlated group, loosely correlated group. Ticks are the exchange's
# own contract records for 2026. SR3 months within four months of their end trade in 0.0025: set that on the contract.
SPECS = {k: Spec(k, *v) for k, v in {
    "ZB": (1000.0, 0.03125, "rates", "ZB"), "ZN": (1000.0, 0.015625, "rates", "ZN"),
    "SR3": (2500.0, 0.005, "SR3", "SR3"),
    "6E": (125000.0, 0.00005, "eurchf", "6E"), "6S": (125000.0, 0.00005, "eurchf", "6S"),
    "6B": (62500.0, 0.0001, "6B", "6B"), "6J": (12500000.0, 0.0000005, "6J", "6J"), "6C": (100000.0, 0.00005, "6C", "6C"),
    "ES": (50.0, 0.25, "ES", "ES"),
    "GC": (100.0, 0.10, "precious", "metals"), "SI": (5000.0, 0.005, "precious", "metals"),
    "HG": (25000.0, 0.0005, "HG", "metals"),
    "CL": (1000.0, 0.01, "energy", "CL"), "HO": (42000.0, 0.0001, "energy", "HO"), "RB": (42000.0, 0.0001, "energy", "RB"),
    "KC": (375.0, 0.05, "KC", "KC"), "CC": (10.0, 1.0, "CC", "CC"), "SB": (1120.0, 0.01, "SB", "SB"),
    "CT": (500.0, 0.01, "CT", "CT")}.items()}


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


def _grid(levels) -> list:
    """Price plus one tick, as the same number a quote at that price reads as. Without it 28.29 + 0.01 can come out a hair
    above 28.30, and a trade exactly one tick beyond would be missed."""
    return [round(x, 10) for x in levels.tolist()]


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
        self.hi, self.lo = [], []
        self.e20, self.e55, self.x10, self.x20 = [], [], [], []
        for s in SIDES:
            h, l = (c.high, c.low) if s > 0 else (-c.low, -c.high)
            self.hi.append(h.tolist())
            self.lo.append(l.tolist())
            self.e20.append(_grid(_prior_max(h, 20) + t))
            self.e55.append(_grid(_prior_max(h, 55) + t))
            self.x10.append(_grid(-_prior_max(-l, 10) - t))
            self.x20.append(_grid(-_prior_max(-l, 20) - t))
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
        """[(t, open, high, low)] for day i in signed space, oldest first. An hour with only one price counts as locked at
        its daily limit and is left out: nothing fills or is judged in it. The day's high and low still include it."""
        got = self._bars_cache.get((i, side))
        if got is None:
            raw = None if self.c.bars is None else self.c.bars[i]
            if raw is None or len(raw) == 0:
                d = self.dates[i]
                raw = [((d.toordinal() - EPOCH) * 24, self.c.open[i], self.c.high[i], self.c.low[i])]
            raw = [b for b in raw if b[2] > b[3]]
            if side == 0:
                got = [(int(t), float(o), float(h), float(l)) for t, o, h, l in raw]
            else:
                got = [(int(t), -float(o), -float(l), -float(h)) for t, o, h, l in raw]
            self._bars_cache[(i, side)] = got
        return got

    def trades_at_close(self, i) -> bool:
        """False when the day's last hour has one price only: locked, or no trade at all."""
        raw = None if self.c.bars is None else self.c.bars[i]
        if raw is None or len(raw) == 0:
            return bool(self.c.high[i] > self.c.low[i])
        return bool(raw[-1][2] > raw[-1][3])

    def exit_level(self, system, side, i):
        return (self.x10 if system == "S1" else self.x20)[side][i]

    # ---- S1 filter -----------------------------------------------------------------------------------------
    def _filter_states(self):
        """winner_at[i] = [(bar number, last finished 20-day breakout was a winner)], steps in force from that bar.
        The state read at a bar is before any breakout made in that same bar. A breakout is one hypothetical unit:
        loser if price goes 2N against it before its 10-day exit, or if that exit makes no profit. None = none has
        finished yet. This month alone: only the roll test reads it."""
        won, ph, out = None, None, []
        for i in range(len(self.dates)):
            steps = [(0, won)]
            n = self.week_n[i]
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
                            e = max(self.e20[s][i], both[s][k][1])            # the open, if price gapped past the level
                            stop = e - 2.0 * n
                            if both[s][k][3] <= max(stop, self._x(s, i)):     # same bar: worse case, a loser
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

    def last_won(self, i, k):
        """True, False, or None before any breakout has finished: this month read on its own. Only the roll test uses it;
        new trades read the whole market's record."""
        state = None
        for b, w in self.winner_at[i]:
            if b <= k:
                state = w
        return state

    def entry_level(self, system, side, i, k):
        """Price that triggers an entry on this contract at bar k of day i. System 1 waits for a finished breakout."""
        won = True if system == "S2" else self.last_won(i, k)
        return float("inf") if won is None else (self.e55 if won else self.e20)[side][i]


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
        self.breaks = self._breakout_record()

    def _best(self, i, d, after, min_left=4, min_bars=MIN_BARS):
        best, bv = None, 0.0
        for j, r in enumerate(self.contracts):
            if after is not None and r.c.deadline <= after:
                continue
            k = r.idx.get(d)
            if k is None or k < min_bars or days_left(d, r.c.deadline) < min_left:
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

    # ---- the last breakout in this market ------------------------------------------------------------------
    def _breakout_record(self):
        """breaks[t] = [(hour, last finished 20-day breakout or None)] in force from that hour; a breakout is (side, won).

        One record for the whole market, not one per month: every 20-day breakout on the month a new trade would use
        opens one hypothetical unit, whether the account took it or not. Loser: 2N against it before a profitable
        10-day exit. A 10-day exit without a profit is also a loser. It is judged like a real unit: Monday's N, the open
        on a gap, and an exit touched in the hour of entry counts. The unit follows the contract rolls by the price gap;
        if it can't move on, it is judged at the last close known. Whether a month trades again is never looked up."""
        last, ph, out = None, None, []
        for t, d in enumerate(self.dates):
            steps = [(float("-inf"), last)]
            out.append(steps)
            if ph is not None:
                s, entry, stop, r = ph
                i = r.idx.get(d)
                if i is None:
                    if d >= r.c.deadline:                                  # no trade today, and the month is over
                        last, ph = (s, bool(SIDES[s] * r.close[bisect_left(r.dates, d) - 1] > entry)), None
                        steps.append((float("inf"), last))
                    continue
                walk = r.lo[s][i] <= max(stop, r._x(s, i))
            else:
                walk = True
            if walk:
                last, ph = self._walk_breakouts(t, d, last, ph, steps)
            if ph is not None:
                last, ph = self._carry(d, last, ph, steps)
        return out

    def _walk_breakouts(self, t, d, last, ph, steps):
        months = [self.pick[s][t] or self._best(t, d, None, min_bars=21) for s in (0, 1)]
        fresh = [(s, r, r.idx[d]) for s, r in enumerate(months)
                 if r is not None and np.isfinite(r.week_n[r.idx[d]]) and r.hi[s][r.idx[d]] >= r.e20[s][r.idx[d]]]
        if ph is None and not fresh:
            return last, ph
        at: dict = {}
        for s, r, i in fresh + ([] if ph is None else [(ph[0], ph[3], ph[3].idx[d])]):
            for b in r.bars(i, s):
                at.setdefault(b[0], {})[(s, r.name)] = (r, i, b)
        for hour in sorted(at):
            if ph is not None:
                s, entry, stop, r = ph
                got = at[hour].get((s, r.name))
                if got is not None:
                    x, (_, o, _, l) = r._x(s, got[1]), got[2]
                    if l <= max(stop, x):
                        last, ph = (s, bool(x > stop and min(o, x) > entry)), None        # the higher level is met first
                        steps.append((hour, last))
            if ph is None:
                hits = [(abs(r.e20[s][i] - b[1]), s, r, i, b) for (s, _), (r, i, b) in at[hour].items()
                        if (s, r, i) in fresh and b[2] >= r.e20[s][i]]
                if hits:
                    _, s, r, i, b = min(hits, key=lambda q: q[:2])
                    entry = max(r.e20[s][i], b[1])                                    # the open on a gap
                    stop = entry - 2.0 * r.week_n[i]
                    if b[3] <= max(stop, r._x(s, i)):                                 # same hour: worse case, a loser
                        last = (s, False)
                        steps.append((hour + 1, last))
                    else:
                        ph = (s, entry, stop, r)
        return last, ph

    def _carry(self, d, last, ph, steps):
        s, entry, stop, r = ph
        left = days_left(d, r.c.deadline)
        if left > ROLL_WINDOW:
            return last, ph
        i, new = r.idx[d], self.next_active(d, r)
        if new is not None:
            gap = SIDES[s] * (new.close[new.idx[d]] - r.close[i])
            return last, (s, entry + gap, stop + gap, new)
        if left <= LAST_HOLD:
            last = (s, bool(SIDES[s] * r.close[i] > entry))
            steps.append((float("inf"), last))
            return last, None
        return last, ph

    def last_breakout(self, d, hour):
        """(side, won) of the last finished 20-day breakout in this market as known in that hour, or None."""
        got = None
        for h, b in self.breaks[self.day[d]]:
            if h <= hour:
                got = b
        return got

    def next_active(self, d, held: Ready):
        """Most active month expiring after the held one."""
        i = self.day.get(d)
        return None if i is None else self._best(i, d, held.c.deadline, min_left=16)


def days_left(d: dt.date, deadline: dt.date) -> int:
    """Weekdays from d to the deadline (holidays not removed: the count must be knowable in advance)."""
    return int(np.busday_count(d, deadline))
