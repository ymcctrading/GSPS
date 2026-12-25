"""Vendor files to markets. Reads saved files only; no network. ref: PLAN-FUTURES-v2 sections 1, 3 and 4.

Rows after `end` are dropped as each file is read, before anything is computed. Reading past the development window
needs the owner's words, passed in as `approval`.
"""
from __future__ import annotations

import csv
import datetime as dt
import io
import json
import os
from collections import Counter, defaultdict

import numpy as np

from .data import NY, trade_date
from .market import Contract, Market, Spec

APPROVAL = "read the futures holdout"
MISSING = 9e9                 # the vendor's "no price" marker is 2**63 - 1 billionths
OFF_MARKET = "98"             # the vendor's publisher number for privately negotiated softs trades, not made on the market
# a contract the vendor's definition file has no row for: tick and last trade day, from the exchange's rule
NO_DEFINITION = {("CL", 2012, 12): (0.01, dt.date(2012, 11, 16))}
CODES = "FGHJKMNQUVXZ"
SOFTS = ("KC", "CC", "SB", "CT")
#            dollars per 1.00 of the vendor's price, usual tick, closely correlated group, loosely correlated group
SPECS = {k: Spec(k, *v) for k, v in {
    "ZB": (1000.0, 0.03125, "rates", "ZB"), "ZN": (1000.0, 0.015625, "rates", "ZN"), "GE": (2500.0, 0.005, "GE", "GE"),
    "6E": (125000.0, 0.00005, "eurchf", "6E"), "6S": (125000.0, 0.0001, "eurchf", "6S"),
    "6B": (62500.0, 0.0001, "6B", "6B"), "6J": (12500000.0, 0.0000005, "6J", "6J"), "6C": (100000.0, 0.00005, "6C", "6C"),
    "ES": (50.0, 0.25, "ES", "ES"),
    "GC": (100.0, 0.10, "precious", "metals"), "SI": (5000.0, 0.005, "precious", "metals"),
    "HG": (25000.0, 0.0005, "HG", "metals"),
    "CL": (1000.0, 0.01, "energy", "CL"), "HO": (42000.0, 0.0001, "energy", "HO"), "RB": (42000.0, 0.0001, "energy", "RB"),
    "KC": (375.0, 0.05, "KC", "KC"), "CC": (10.0, 1.0, "CC", "CC"), "SB": (1120.0, 0.01, "SB", "SB"),
    "CT": (500.0, 0.01, "CT", "CT")}.items()}


def _read(path):
    import zstandard
    with open(path, "rb") as f:
        text = zstandard.ZstdDecompressor().stream_reader(f).read().decode()
    return csv.DictReader(io.StringIO(text))


def contract_key(symbol: str, window_end: dt.date) -> tuple:
    """("CL", 2020, 12) from CLZ0 in an order whose window ends 2021-01-01, or from "KC  FMH0024!"."""
    if symbol.endswith("!"):
        root, m, y = symbol[:4].strip(), symbol[6], 2000 + int(symbol[9:11])
        return root, y, CODES.index(m) + 1
    root, m, digit = symbol[:-2], symbol[-2], int(symbol[-1])
    near = window_end.year
    y = min((c for c in range(near - 5, near + 6) if c % 10 == digit), key=lambda c: abs(c - near))
    return root, y, CODES.index(m) + 1


def settlements_by_day(rows) -> dict:
    """{date: price}: for each trade date the last settlement published within 30 hours of that date's midnight UTC;
    if every one came later, the first published."""
    got = defaultdict(list)
    for r in rows:
        if r["stat_type"] == "3" and int(r["ts_ref"]) < 2 ** 62 and int(r["price"]) < 2 ** 62:
            got[int(r["ts_ref"]) // 10 ** 9].append((int(r["ts_event"]) // 10 ** 9, int(r["price"]) / 1e9))
    out = {}
    for ref, xs in got.items():
        xs.sort()
        intime = [p for t, p in xs if t <= ref + 30 * 3600]
        out[dt.datetime.fromtimestamp(ref, dt.timezone.utc).date()] = intime[-1] if intime else xs[0][1]
    return out


def _mend(px):
    """A softs bar with a missing open or low: the close stands in for the open, the lower of the two for the low."""
    o, h, l, c = px
    if min(h, c) <= 0 or max(px) > MISSING:
        raise ValueError(f"no high or close: {px}")
    o = o if o > 0 else c
    return [o, h, l if l > 0 else min(o, c), c]


def business_day(days: list, month_start: dt.date, n: int) -> dt.date:
    """n = 1: first business day of the month; n = 0: the one before it; n = -4: five before the first."""
    from bisect import bisect_left
    if month_start > days[-1]:                                    # beyond the data: weekdays
        return np.busday_offset(np.busday_offset(month_start, 0, roll="forward"), n - 1).astype(object)
    return days[max(0, bisect_left(days, month_start) + n - 1)]


def first_notice(root, y, m, days) -> dt.date | None:
    """Exchange rules. Treasuries and metals: last business day of the month before. Coffee: 7 business days before the
    first business day of the month. Cotton: 5. Cocoa: 10 before the sixth. Sugar and the rest: none before last trade."""
    first = dt.date(y, m, 1)
    n = {"ZB": 0, "ZN": 0, "GC": 0, "SI": 0, "HG": 0, "KC": -6, "CT": -4, "CC": -4}.get(root)
    return None if n is None else business_day(days, first, n)


def _hours_to_days(hours, market_days):
    """Group hours by session. A date outside `market_days` joins the next one (an
    early-close holiday). Returns {date: rows}."""
    from bisect import bisect_left
    out = defaultdict(list)
    for r in sorted(hours):
        d = trade_date(r[0])
        if market_days is not None:
            j = bisect_left(market_days, d)
            if j == len(market_days):
                continue
            d = market_days[j]
        out[d].append(r)
    return out


def load_markets(folder: str, end: dt.date, dev_end: dt.date, approval: str | None = None) -> tuple:
    """(markets, notes). folder holds pull/plan.json, pull/definitions.csv and raw/NNNN.csv.zst."""
    if end > dev_end and approval != APPROVAL:
        raise PermissionError("bars after the development window need the owner's written go")
    with open(os.path.join(folder, "pull", "plan.json")) as f:
        plan = json.load(f)
    hours, daily, settle = defaultdict(dict), defaultdict(dict), defaultdict(dict)
    notes = Counter()
    last_ts = int(dt.datetime.combine(end, dt.time(18), NY).timestamp())          # the session of `end` closes by then
    for o in plan:
        wend = dt.date.fromisoformat(o["end"])
        if dt.date.fromisoformat(o["start"]) > end:
            continue
        rows = _read(os.path.join(folder, "raw", f"{o['id']:04d}.csv.zst"))
        if o["schema"] == "statistics":
            by = defaultdict(list)
            for r in rows:
                if int(r["ts_event"]) // 10 ** 9 < last_ts + 12 * 3600:
                    by[r["symbol"]].append(r)
            for s, rs in by.items():
                settle[contract_key(s, wend)].update({d: p for d, p in settlements_by_day(rs).items() if d <= end})
            continue
        for r in rows:
            t = int(r["ts_event"]) // 10 ** 9
            if t >= last_ts:
                continue
            if r["publisher_id"] == OFF_MARKET:
                notes["off_market_rows_left_out"] += 1
                continue
            key = contract_key(r["symbol"], wend)
            px = [int(r[k]) / 1e9 for k in ("open", "high", "low", "close")]
            if min(px) > MISSING:                                                   # volume without any price
                notes["rows_with_no_price"] += 1
                continue
            if key[0] in SOFTS and min(px) <= 0:                                    # the vendor writes a missing price as 0
                px = _mend(px)
                notes["soft_rows_with_a_missing_price"] += 1
            to = daily if o["schema"] == "ohlcv-1d" else hours
            if t in to[key]:
                raise ValueError(f"two bars for {key} at {t}")
            to[key][t] = (t, *px, int(r["volume"]))
    ticks, last_trade = _definitions(os.path.join(folder, "pull", "definitions.csv"))
    # an exchange day: one on which at least one market settled. Markets that traded that day without a settlement in
    # the vendor's file still had a session (close = last trade); on a holiday no market settles.
    traded = defaultdict(set)
    for k, bars in hours.items():
        traded[k[0]].update(trade_date(t) for t in bars)
    exchange_days = {d for k, by in settle.items() for d in by if d in traded[k[0]]}
    markets = []
    for root, spec in SPECS.items():
        keys = sorted(k for k in set(hours) | set(daily) if k[0] == root)
        soft = root in SOFTS
        mdays = None if soft else sorted(traded[root] & exchange_days)
        if not soft:
            settled = {d for k in keys for d in settle.get(k, {})}
            notes["settled_dates_without_any_trade"] += len(settled - traded[root])       # a repeat on a holiday
            notes["sessions_without_any_settlement"] += len(set(mdays) - settled)
            for k in keys:
                settle[k] = {d: p for d, p in settle.get(k, {}).items() if d in traded[root]}
        busy = mdays if not soft else sorted({trade_date(t) for k in keys for t in list(daily[k]) + list(hours[k])})
        cs = []
        for k in keys:
            by = _hours_to_days(hours[k].values(), mdays)
            sessions = {d: ([(r[0] // 3600, r[1], r[2], r[3]) for r in rs], rs[-1][4], sum(r[5] for r in rs))
                        for d, rs in by.items()}
            if soft:
                for t, r in daily[k].items():
                    d = dt.datetime.fromtimestamp(t, dt.timezone.utc).date()
                    if d not in sessions:
                        sessions[d] = (None, r[4], r[5], r)
                        notes["soft_sessions_daily_bar_only"] += 1
            c = _contract(k, sessions, settle.get(k, {}), soft, notes, ticks, last_trade, busy)
            if c is not None:
                cs.append(c)
        markets.append(Market(spec, cs))
    return markets, dict(notes)


def _contract(k, sessions, settled, soft, notes, ticks, last_trade, busy):
    root, y, m = k
    if k not in last_trade:
        notes["contracts_without_definition"] += 1
        return None
    if not soft:                                   # settled but not traded: a flat bar at the settlement, no volume
        for d in settled:
            if d not in sessions:
                p = settled[d]
                sessions[d] = (None, p, 0, (None, p, p, p, p, 0))
                notes["sessions_settled_without_a_trade"] += 1
    ds = sorted(d for d in sessions if d <= last_trade[k])
    if not ds:
        return None
    o, h, l, c, v, bars = [], [], [], [], [], []
    for d in ds:
        s = sessions[d]
        if s[0] is None:
            _, a, b, e, _, _ = s[3]
            bars.append(None)
        else:
            a, b, e = s[0][0][1], max(x[2] for x in s[0]), min(x[3] for x in s[0])
            bars.append(np.array(s[0], float))
        if soft or d not in settled:
            c.append(s[1])
            notes["closes_from_last_trade"] += 1
        else:
            c.append(settled[d])
            notes["closes_from_settlement"] += 1
        o.append(a), h.append(b), l.append(e), v.append(s[2])
        notes["sessions"] += 1
    return Contract(f"{root}{CODES[m - 1]}{y}", ds, o, h, l, c, v, last_trade[k], first_notice(root, y, m, busy), bars,
                    ticks[k])


def _definitions(path) -> tuple:
    ticks, last = ({k: v[i] for k, v in NO_DEFINITION.items()} for i in (0, 1))
    with open(path) as f:
        for r in csv.DictReader(f):
            day = dt.datetime.fromtimestamp(int(r["ts_recv"]) // 10 ** 9, dt.timezone.utc).date()
            k = contract_key(r["symbol"], day + dt.timedelta(days=60))
            ticks[k] = int(r["min_price_increment"]) / 1e9
            last[k] = dt.datetime.fromtimestamp(int(r["expiration"]) // 10 ** 9, NY).date()
    return ticks, last
