"""Daily portfolio engine for the SRC-047 rules on ETF proxies. ref: SRC-047 R1-R10; PLAN v5.

Every bar is daily, split-adjusted OHLC. A decision on day d reads only bars before d (channels, N, strength)
plus day d's own open/high/low for fills. Nothing is read from later days.

Processing order each day (PLAN 3.3-3.4, worse case first):
  1. financing, borrow (prior state, prior day's rate);  2. new year: notional reset;
  3. dividends on ex-date;  4. exits (unit stops, channel exit);  5. adds on open positions, then new entries
  (longs strongest first, shorts weakest first), whipsaw re-entries;  6. any unit filled today whose stop lies
  inside today's range is stopped out today;  7. mark to market, drawdown step-down.
INTERPRETATIONS (source document unavailable, engineering choices; accepted by Chuck 2026-12-17 6:58 PM ET):
adds are processed before new entries; if one bar crosses both the long and short entry triggers, the trigger
nearer the open is taken.
Books: a single arm has one book ("S1" or "S2") sized on all of notional equity. The 50/50 mix (Chuck's ruling,
2026-12-17 6:58 PM ET) has two books, "S1" and "S2", each sized on half of notional equity, each with its own unit
caps; the exposure cap, cash, financing, borrow, dividends, equity and drawdown step-down are the combined account's.
Dividends (same ruling): a position held at the prior close receives (long) or pays (short) even if closed on the
ex-date; a position or unit opened on the ex-date neither receives nor pays.
"""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field
from typing import Optional

import numpy as np

from .costs import CostModel
from .indicators import n_series, prior_high, prior_low, strength, true_range, unit_shares
from .position import Position

DEV_END = dt.date(2020, 6, 30)        # PLAN section 5: development window ends here
HOLDOUT_START = dt.date(2020, 7, 1)


@dataclass
class Series:
    """One ETF. dates ascending (datetime.date); arrays same length; div = cash dividend per share on ex-date."""
    dates: list
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    div: Optional[np.ndarray] = None


@dataclass
class Config:
    system: str = "S1"                 # "S1" or "S2"
    whipsaw: bool = False
    start_equity: float = 100_000.0
    risk_frac: float = 0.01
    max_units: int = 4
    close_cap: int = 6
    loose_cap: int = 10
    dir_cap: int = 12
    close_groups: dict = field(default_factory=dict)   # sym -> group id
    loose_groups: dict = field(default_factory=dict)   # sym -> sector id
    exposure_cap: Optional[float] = None               # gross MV / equity; MUST be set (Chuck sets it)
    costs: CostModel = field(default_factory=CostModel)
    tick: float = 0.01
    warmup: int = 100
    not_before: Optional[dt.date] = None
    end: Optional[dt.date] = None
    irx: dict = field(default_factory=dict)            # date -> percent a year
    structure_breaks: dict = field(default_factory=dict)  # sym -> date (USO 2020-04-17, CPER 2020-12-31)
    capacity_mode: bool = False                        # fixed equity, no P&L, no step-down
    stepdown: bool = True
    entry_schedule: Optional[dict] = None              # {(sym, date): +1/-1}: random-entry baseline
    mix: bool = False                                  # 50/50 mix: books S1 and S2 in one account
    s1_filter: bool = True                             # False only for the capacity bound "S1 skip-off"
    close_all_at_end: bool = False                     # PLAN 5: dev read closes open units at the last close

    @property
    def books(self):
        return ("S1", "S2") if self.mix else (self.system,)

    @property
    def book_share(self):
        return 0.5 if self.mix else 1.0


class Engine:
    def __init__(self, data: dict, cfg: Config):
        if cfg.exposure_cap is None:
            raise ValueError("exposure_cap must be set explicitly (PLAN 3.7: Chuck sets it)")
        if cfg.system not in ("S1", "S2"):
            raise ValueError("system must be S1 or S2")
        self.cfg = cfg
        self.data = data
        self.ind = {}
        for s, d in data.items():
            tr = true_range(d.high, d.low, d.close)
            n = n_series(tr)
            self.ind[s] = {
                "idx": {x: i for i, x in enumerate(d.dates)},
                "n": n,
                "h20": prior_high(d.high, 20), "l20": prior_low(d.low, 20),
                "h55": prior_high(d.high, 55), "l55": prior_low(d.low, 55),
                "h10": prior_high(d.high, 10), "l10": prior_low(d.low, 10),
                "str": strength(d.close, n),
                "div": d.div if d.div is not None else np.zeros(len(d.dates)),
            }
        self.cash = cfg.start_equity
        self._today = None
        self.equity = cfg.start_equity
        self.pos: dict = {}
        self.week_n: dict = {}
        self.week_key: dict = {}
        self.last_breakout_winner: dict = {}
        self.phantom: dict = {}
        self.year = None
        self.year_start_equity = cfg.start_equity
        self.k_steps = 0
        self.notional = cfg.start_equity
        self.trades: list = []
        self.skips: list = []
        self.daily: list = []
        self.capacity: list = []
        self.attempts = 0
        self._pos_seq = 0
        self.episodes: list = []          # breakout episodes (capacity rerun definition, RERUN-PLAN.md)
        self._open_ep: dict = {}
        self.diag = {"exdate_events": 0, "exdate_dividend_caused": 0, "by_symbol": {}}
        self.fin_totals = {"margin": 0.0, "cash": 0.0, "borrow": 0.0, "dividends": 0.0}
        self.calendar = sorted({x for d in data.values() for x in d.dates
                                if (cfg.not_before is None or x >= cfg.not_before)
                                and (cfg.end is None or x <= cfg.end)})

    # ---------- helpers ----------
    def _close(self, s, i):
        return float(self.data[s].close[i])

    def _last_close(self, s, d):
        """Latest close at or before d (for marking ETFs with no bar today)."""
        idx = self.ind[s]["idx"]
        if d in idx:
            return self._close(s, idx[d])
        dates = self.data[s].dates
        j = int(np.searchsorted(np.array(dates, dtype=object), d, side="right")) - 1
        return self._close(s, j) if j >= 0 else np.nan

    def _mv(self, d):
        lm = sm = 0.0
        for (b, s), p in self.pos.items():
            px = self._last_close(s, d)
            v = p.shares * px
            if p.direction > 0:
                lm += v
            else:
                sm += v
        return lm, sm

    def _px_now(self, s):
        """Latest price known at today's open: today's open if it trades today, else the last close before today."""
        idx = self.ind[s]["idx"]
        if self._today in idx:
            return float(self.data[s].open[idx[self._today]])
        return self._last_close(s, self._today - dt.timedelta(days=1))

    def _intraday_mv(self, s_new=None, add_shares=0, px=0.0):
        """Gross MV at prices known at the open (no look-ahead) plus a proposed order (exposure cap)."""
        gross = sum(p.shares * self._px_now(s) for (b, s), p in self.pos.items())
        return gross + add_shares * px

    def _units_dir(self, book, direction, group_map=None, group=None):
        """Units in one direction within one book (caps are per half in the mix)."""
        tot = 0
        for (b, s), p in self.pos.items():
            if b != book or p.direction != direction:
                continue
            if group_map is not None and group_map.get(s, s) != group:
                continue
            tot += len(p.units)
        return tot

    def _caps_ok(self, book, s, direction):
        p = self.pos.get((book, s))
        if p is not None and len(p.units) >= self.cfg.max_units:
            return "cap_market"
        cg = self.cfg.close_groups.get(s, s)
        if self._units_dir(book, direction, self.cfg.close_groups, cg) >= self.cfg.close_cap:
            return "cap_close"
        lg = self.cfg.loose_groups.get(s, s)
        if self._units_dir(book, direction, self.cfg.loose_groups, lg) >= self.cfg.loose_cap:
            return "cap_loose"
        if self._units_dir(book, direction) >= self.cfg.dir_cap:
            return "cap_direction"
        return None

    def _week_roll(self, s, i, d):
        """Monday rule: the unit uses the N at the close before the ISO week's first bar. Logs the capacity row."""
        wk = d.isocalendar()[:2]
        if self.week_key.get(s) != wk:
            self.week_key[s] = wk
            self.week_n[s] = float(self.ind[s]["n"][i - 1]) if i >= 1 else np.nan
            if i >= self.cfg.warmup:
                notional = (self.cfg.start_equity if self.cfg.capacity_mode else self.notional) * self.cfg.book_share
                sh = unit_shares(notional, self.week_n[s], self.cfg.risk_frac)
                for b in self.cfg.books:
                    self.capacity.append({"date": d, "symbol": s, "book": b, "shares": sh,
                                          "unit_notional": sh * float(self.data[s].close[i - 1])})

    def _unit_size(self, s, i, d):
        self._week_roll(s, i, d)
        notional = (self.cfg.start_equity if self.cfg.capacity_mode else self.notional) * self.cfg.book_share
        return unit_shares(notional, self.week_n[s], self.cfg.risk_frac), self.week_n[s]

    def _flag(self, s, d):
        b = self.cfg.structure_breaks.get(s)
        return bool(b is not None and d >= b)

    def _diag(self, s, i, crossed_level, direction_of_move):
        """Ex-date trigger diagnostic: an event on an ex-date is dividend-caused if, with today's prices raised by
        the dividend (dividend-adjusted view), a downward trigger would not have fired."""
        div = float(self.ind[s]["div"][i])
        if div <= 0:
            return
        self.diag["exdate_events"] += 1
        b = self.diag["by_symbol"].setdefault(s, {"events": 0, "dividend_caused": 0})
        b["events"] += 1
        if direction_of_move < 0 and float(self.data[s].low[i]) + div > crossed_level:
            self.diag["exdate_dividend_caused"] += 1
            b["dividend_caused"] += 1

    def _fill(self, s, i, level, direction_of_order):
        """Order to buy (+1) at a stop above / sell (-1) at a stop below. Gap through -> open."""
        o = float(self.data[s].open[i])
        if direction_of_order > 0:
            raw = o if o >= level else level
        else:
            raw = o if o <= level else level
        return raw, self.cfg.costs.slipped(raw, direction_of_order)

    def _close_unit(self, s, i, d, p, u, raw, reason):
        side = -p.direction
        px = self.cfg.costs.slipped(raw, side)
        if not self.cfg.capacity_mode:
            self.cash += u.shares * px if p.direction > 0 else -u.shares * px
            self.cash -= self.cfg.costs.commission if self.cfg.costs.enabled else 0.0
            pnl = p.direction * (px - u.fill_slipped) * u.shares
            r = p.direction * (px - u.fill_slipped) / p.n if p.n > 0 else np.nan
        else:
            pnl = r = None
        self.trades.append({
            "symbol": s, "system": p.system, "dir": p.direction, "pos_id": p.pos_id,
            "pos_entry_date": p.entry_date, "entry_date": u.date, "exit_date": d,
            "entry": u.fill_slipped, "exit": px, "shares": u.shares, "n": p.n, "pnl": pnl, "r": r,
            "reason": reason, "reentry": u.reentry,
            "structure_flag": self._flag(s, u.date) or self._flag(s, d),
        })
        self._diag(s, i, raw, side)

    def _open_unit(self, book, s, i, d, direction, level, shares, p: Optional[Position], n_entry, reentry=False):
        raw, px = self._fill(s, i, level, direction)
        if p is None:
            exit_len = 10 if book == "S1" else 20
            p = Position(direction=direction, n=n_entry, system=book, exit_len=exit_len,
                         whipsaw=self.cfg.whipsaw)
            self._pos_seq += 1
            p.pos_id = self._pos_seq
            self.pos[(book, s)] = p
        u = p.add_unit(raw, shares, date=d, reentry=reentry)
        u.fill_slipped = px
        if not self.cfg.capacity_mode:
            self.cash -= shares * px if direction > 0 else -shares * px
            self.cash -= self.cfg.costs.commission if self.cfg.costs.enabled else 0.0
        self._touched.add((book, s))
        self._diag(s, i, level, direction)
        return p

    def _try_order(self, book, s, i, d, direction, level, p, reason, reentry=False):
        """Caps, unit size and exposure cap, then fill. Returns the position or None (skip logged)."""
        cap = self._caps_ok(book, s, direction)
        shares, nw = self._unit_size(s, i, d)
        n_entry = p.n if p is not None else nw
        raw_px = self._fill(s, i, level, direction)[0]
        self.attempts += 1
        if cap:
            self.skips.append({"date": d, "symbol": s, "book": book, "reason": cap, "kind": reason})
            return None
        if shares <= 0:
            self.skips.append({"date": d, "symbol": s, "book": book, "reason": "zero_shares", "kind": reason})
            return None
        eq = self.cfg.start_equity if self.cfg.capacity_mode else self.equity
        if self._intraday_mv(s, shares, raw_px) > self.cfg.exposure_cap * eq + 1e-9:
            self.skips.append({"date": d, "symbol": s, "book": book, "reason": "exposure_cap", "kind": reason})
            return None
        return self._open_unit(book, s, i, d, direction, level, shares, p, n_entry, reentry)

    # ---------- phantom (S1 filter, R3) ----------
    def _phantom_update(self, s, i):
        ph = self.phantom.get(s)
        if not self.cfg.s1_filter:
            return
        if not ph:
            return
        dd = self.data[s]
        lo, hi = float(dd.low[i]), float(dd.high[i])
        ind = self.ind[s]
        if ph["dir"] > 0:
            ex = ind["l10"][i] - self.cfg.tick
            stop_hit = lo <= ph["stop"]
            exit_hit = np.isfinite(ex) and lo <= ex
            if stop_hit and (not exit_hit or ph["stop"] >= ex):
                self.last_breakout_winner[s] = False
                self.phantom[s] = None
            elif exit_hit:
                px = min(float(dd.open[i]), ex)
                self.last_breakout_winner[s] = bool(px > ph["entry"])
                self.phantom[s] = None
        else:
            ex = ind["h10"][i] + self.cfg.tick
            stop_hit = hi >= ph["stop"]
            exit_hit = np.isfinite(ex) and hi >= ex
            if stop_hit and (not exit_hit or ph["stop"] <= ex):
                self.last_breakout_winner[s] = False
                self.phantom[s] = None
            elif exit_hit:
                px = max(float(dd.open[i]), ex)
                self.last_breakout_winner[s] = bool(px < ph["entry"])
                self.phantom[s] = None

    # ---------- main loop ----------
    def run(self):
        prev_d = None
        for d in self.calendar:
            self._today = d
            self._cur_px = {}
            self._touched = set()
            # 1. financing at the prior day's rate on the prior close state
            if prev_d is not None and not self.cfg.capacity_mode:
                days = (d - prev_d).days
                lm, sm = self._mv(prev_d)
                f = self.cfg.costs.financing(self.equity, lm, sm, self.cfg.irx.get(prev_d, 0.0), days)
                for k, v in f.items():
                    self.cash += v
                    self.fin_totals[k] += v
            # 2. new year
            self._new_year(d)
            todays = [s for s in self.data if d in self.ind[s]["idx"]]
            for s in todays:
                self._week_roll(s, self.ind[s]["idx"][d], d)
            # 3. dividends
            for s in todays:
                i = self.ind[s]["idx"][d]
                div = float(self.ind[s]["div"][i])
                if div > 0 and not self.cfg.capacity_mode:
                    for b in self.cfg.books:
                        p = self.pos.get((b, s))
                        if p is None:
                            continue
                        amt = p.direction * div * p.shares        # shares held at the prior close
                        self.cash += amt
                        self.fin_totals["dividends"] += amt
            # 4. exits and phantom
            for s in todays:
                i = self.ind[s]["idx"][d]
                self._phantom_update(s, i)
                for b in self.cfg.books:
                    p = self.pos.get((b, s))
                    if p is not None:
                        self._exits(b, s, i, d, p)
                    self._episode_channel_end(b, s, i, d)
            # 5. adds, re-entries, then new entries ranked by strength
            for b in self.cfg.books:
                for s in todays:
                    i = self.ind[s]["idx"][d]
                    if (b, s) in self.pos and i >= self.cfg.warmup:
                        self._adds(b, s, i, d, self.pos[(b, s)])
            for b in self.cfg.books:
                cands = []
                for s in todays:
                    i = self.ind[s]["idx"][d]
                    if (b, s) in self.pos or i < self.cfg.warmup:
                        continue
                    c = self._entry_candidate(b, s, i, d)
                    if c:
                        cands.append(c)
                longs = sorted([c for c in cands if c["dir"] > 0], key=lambda c: -c["str"])
                shorts = sorted([c for c in cands if c["dir"] < 0], key=lambda c: c["str"])
                for c in longs + shorts:
                    s, i = c["symbol"], c["i"]
                    ep = self._episode_for(b, s, c["dir"], d)
                    n_skips = len(self.skips)
                    p = self._try_order(b, s, i, d, c["dir"], c["level"], None, "entry")
                    if p is not None:
                        self._episode_close(b, s, d, "filled")
                        self._adds(b, s, i, d, p)
                    elif len(self.skips) > n_skips:
                        ep["refusals"].add(self.skips[-1]["reason"])
            # 6. worse case: units filled today whose stop lies inside today's range
            for (b, s) in sorted(self._touched):
                if (b, s) not in self.pos:
                    continue
                i = self.ind[s]["idx"][d]
                self._same_day_stops(b, s, i, d, self.pos[(b, s)])
            # 7. mark to market, step-down
            if not self.cfg.capacity_mode:
                lm, sm = self._mv(d)
                self.equity = self.cash + lm - sm
                if self.cfg.stepdown:
                    self._stepdown()
            lm_c, sm_c = self._mv(d)
            self.daily.append({"date": d, "equity": self.equity, "notional": self.notional, "gross": lm_c + sm_c,
                               "positions": {k: p.direction * p.shares for k, p in self.pos.items()}})
            prev_d = d
        if self.cfg.close_all_at_end and self.calendar and not self.cfg.capacity_mode:
            d = self.calendar[-1]
            for (b, s), p in list(self.pos.items()):
                i = int(np.searchsorted(np.array(self.data[s].dates, dtype=object), d, side="right")) - 1
                for u in list(p.units):
                    self._close_unit(s, i, d, p, u, float(self.data[s].close[i]), "end_of_window")
                del self.pos[(b, s)]
            self.equity = self.cash
            self.daily[-1]["equity"] = self.equity
            self.daily[-1]["gross"] = 0.0
        for (b, s) in list(self._open_ep):
            self._episode_close(b, s, self.calendar[-1] if self.calendar else None, "open_at_end")
        return self

    # ---------- breakout episodes (capacity metric) ----------
    def _episode_for(self, b, s, direction, d):
        ep = self._open_ep.get((b, s))
        if ep is not None and ep["dir"] != direction:
            self._episode_close(b, s, d, "opposite_breakout")
            ep = None
        if ep is None:
            ep = {"book": b, "symbol": s, "dir": direction, "start": d, "refusals": set()}
            self._open_ep[(b, s)] = ep
        return ep

    def _episode_close(self, b, s, d, how):
        ep = self._open_ep.pop((b, s), None)
        if ep is None:
            return
        ep["end"], ep["how"] = d, how
        ep["refusals"] = sorted(ep["refusals"])
        self.episodes.append(ep)

    def _episode_channel_end(self, b, s, i, d):
        ep = self._open_ep.get((b, s))
        if ep is None or (b, s) in self.pos:
            return
        ind, dd = self.ind[s], self.data[s]
        n = 10 if b == "S1" else 20
        if ep["dir"] > 0:
            lvl = ind[f"l{n}"][i] - self.cfg.tick
            if np.isfinite(lvl) and float(dd.low[i]) <= lvl:
                self._episode_close(b, s, d, "exit_channel")
        else:
            lvl = ind[f"h{n}"][i] + self.cfg.tick
            if np.isfinite(lvl) and float(dd.high[i]) >= lvl:
                self._episode_close(b, s, d, "exit_channel")

    def episode_summary(self) -> dict:
        """Share of episodes left unfilled because of the exposure cap (RERUN-PLAN.md definition)."""
        eps = self.episodes
        n = len(eps)
        unfilled = [e for e in eps if e["how"] != "filled"]
        by_cap = [e for e in unfilled if "exposure_cap" in e["refusals"]]
        other = [e for e in unfilled if e["refusals"] and "exposure_cap" not in e["refusals"]]
        return {"episodes": n, "filled": n - len(unfilled), "unfilled_by_cap": len(by_cap),
                "unfilled_other_refusal": len(other),
                "open_at_end": sum(1 for e in eps if e["how"] == "open_at_end"),
                "share_unfilled_by_cap": len(by_cap) / n if n else None}

    def _new_year(self, d):
        """R9: at each new year notional resets to that day's (prior close) equity."""
        if self.year != d.year:
            self.year = d.year
            self.year_start_equity = self.equity
            self.k_steps = 0
            self.notional = self.equity

    def _stepdown(self):
        """R9: each 10% loss from the year's starting equity cuts notional by 20% (compounding); notional
        returns to the year's starting level once equity regains it."""
        ys = self.year_start_equity
        if self.equity >= ys:
            self.k_steps = 0
        else:
            k_now = int(np.floor((1.0 - self.equity / ys) / 0.10 + 1e-12))
            self.k_steps = max(self.k_steps, k_now)
        self.notional = ys * (0.8 ** self.k_steps)

    def _exits(self, b, s, i, d, p):
        dd = self.data[s]
        o, hi, lo = float(dd.open[i]), float(dd.high[i]), float(dd.low[i])
        ind = self.ind[s]
        if p.direction > 0:
            ch = ind["l10" if p.exit_len == 10 else "l20"][i] - self.cfg.tick
        else:
            ch = ind["h10" if p.exit_len == 10 else "h20"][i] + self.cfg.tick
        ch_hit = np.isfinite(ch) and ((lo <= ch) if p.direction > 0 else (hi >= ch))
        keep = []
        for u in p.units:
            if p.direction > 0:
                eff = max(u.stop, ch) if np.isfinite(ch) else u.stop
                if o <= eff:
                    raw, why = o, ("channel" if np.isfinite(ch) and ch >= u.stop else "stop")
                elif lo <= eff:
                    raw, why = eff, ("channel" if np.isfinite(ch) and ch >= u.stop else "stop")
                else:
                    keep.append(u)
                    continue
            else:
                eff = min(u.stop, ch) if np.isfinite(ch) else u.stop
                if o >= eff:
                    raw, why = o, ("channel" if np.isfinite(ch) and ch <= u.stop else "stop")
                elif hi >= eff:
                    raw, why = eff, ("channel" if np.isfinite(ch) and ch <= u.stop else "stop")
                else:
                    keep.append(u)
                    continue
            self._close_unit(s, i, d, p, u, raw, why)
            if p.whipsaw and why == "stop" and not ch_hit:
                p.pending_reentry.append(u.fill)
        p.units = keep
        if ch_hit:
            p.pending_reentry = []
        if not p.units and not p.pending_reentry:
            del self.pos[(b, s)]

    def _adds(self, b, s, i, d, p):
        dd = self.data[s]
        hi, lo = float(dd.high[i]), float(dd.low[i])
        # whipsaw re-entries at the original fill price (R10)
        if p.whipsaw and p.pending_reentry:
            for orig in sorted(p.pending_reentry, reverse=(p.direction < 0)):
                hit = hi >= orig if p.direction > 0 else lo <= orig
                if hit and len(p.units) < self.cfg.max_units:
                    if self._try_order(b, s, i, d, p.direction, orig, p, "reentry", reentry=True) is not None:
                        p.pending_reentry.remove(orig)
            if not p.units:
                if not p.pending_reentry:
                    del self.pos[(b, s)]
                return
        while p.units and len(p.units) < self.cfg.max_units:
            trig = p.next_add_trigger()
            hit = hi >= trig if p.direction > 0 else lo <= trig
            if not hit:
                break
            if self._try_order(b, s, i, d, p.direction, trig, p, "add") is None:
                break

    def _entry_candidate(self, book, s, i, d):
        ind, dd = self.ind[s], self.data[s]
        o, hi, lo = float(dd.open[i]), float(dd.high[i]), float(dd.low[i])
        st = ind["str"][i - 1] if i >= 1 else np.nan
        st = 0.0 if not np.isfinite(st) else float(st)
        if self.cfg.entry_schedule is not None:
            dr = self.cfg.entry_schedule.get((book, s, d), self.cfg.entry_schedule.get((s, d)))
            return {"symbol": s, "i": i, "dir": dr, "level": o, "str": st} if dr else None
        def trig(length, direction):
            lvl = ind[f"h{length}"][i] + self.cfg.tick if direction > 0 else ind[f"l{length}"][i] - self.cfg.tick
            if not np.isfinite(lvl):
                return None
            return lvl if ((hi >= lvl) if direction > 0 else (lo <= lvl)) else None
        hits = []
        if book == "S2" or not self.cfg.s1_filter:
            # S2: every 55-day breakout. S1 skip-off (capacity bound only): every 20-day breakout, no phantom.
            length = 55 if book == "S2" else 20
            for dr in (1, -1):
                lv = trig(length, dr)
                if lv is not None:
                    hits.append((dr, lv))
        else:
            for dr in (1, -1):
                lv20 = trig(20, dr)
                lv55 = trig(55, dr)
                if lv20 is not None:
                    last_was_winner = self.last_breakout_winner.get(s) is True   # the PREVIOUS breakout
                    if not self.phantom.get(s):
                        ph_stop = lv20 - dr * 2.0 * float(ind["n"][i - 1])
                        self.phantom[s] = {"dir": dr, "entry": lv20, "stop": ph_stop}
                        if (dr > 0 and lo <= ph_stop) or (dr < 0 and hi >= ph_stop):   # worse case, same day
                            self.last_breakout_winner[s] = False
                            self.phantom[s] = None
                    if last_was_winner:
                        self.skips.append({"date": d, "symbol": s, "book": book, "reason": "s1_filter_last_winner",
                                           "kind": "entry"})
                        if lv55 is not None:
                            hits.append((dr, lv55))   # 55-day fail-safe
                    else:
                        hits.append((dr, lv20))
                elif lv55 is not None:
                    hits.append((dr, lv55))
        if not hits:
            return None
        dr, lv = min(hits, key=lambda h: abs(h[1] - o))   # nearer the open was hit first
        return {"symbol": s, "i": i, "dir": dr, "level": lv, "str": st}

    def _same_day_stops(self, b, s, i, d, p):
        dd = self.data[s]
        hi, lo = float(dd.high[i]), float(dd.low[i])
        keep = []
        for u in p.units:
            if (p.direction > 0 and lo <= u.stop) or (p.direction < 0 and hi >= u.stop):
                self._close_unit(s, i, d, p, u, u.stop, "stop_same_day")
                if p.whipsaw:
                    p.pending_reentry.append(u.fill)
            else:
                keep.append(u)
        p.units = keep
        if not p.units and not p.pending_reentry:
            del self.pos[(b, s)]

    @property
    def same_day_stopouts(self) -> int:
        """Units stopped out on the day they were filled (worse-case rule), reported in every result."""
        return sum(1 for t in self.trades if t["reason"] == "stop_same_day")


def run_dev(data: dict, cfg: Config) -> Engine:
    """Development-window run. Refuses any bar after DEV_END and any configured end after it."""
    for s, ser in data.items():
        if ser.dates and max(ser.dates) > DEV_END:
            raise AssertionError(f"{s}: bar dated {max(ser.dates)} is after the development window ({DEV_END})")
    if cfg.end is not None and cfg.end > DEV_END:
        raise AssertionError(f"cfg.end {cfg.end} is after the development window ({DEV_END})")
    eng = Engine(data, cfg).run()
    assert not eng.calendar or eng.calendar[-1] <= DEV_END
    return eng
