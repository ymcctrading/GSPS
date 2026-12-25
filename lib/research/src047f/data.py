"""Hourly rows and settlements to contract sessions, and the development / holdout split. No network here."""
from __future__ import annotations

import datetime as dt
from bisect import bisect_left
from zoneinfo import ZoneInfo

import numpy as np

from .market import Contract, Market

NY = ZoneInfo("America/New_York")


def trade_date(ts: int) -> dt.date:
    """Exchange trade date of an hour that starts at UTC second ts: hours from 6 PM ET belong to the next day."""
    d = (dt.datetime.fromtimestamp(ts, NY).replace(tzinfo=None) + dt.timedelta(hours=6)).date()
    return d + dt.timedelta(days={5: 2, 6: 1}.get(d.weekday(), 0))


def build_contract(name, rows, settlements: dict, last_trade, first_notice=None) -> tuple:
    """rows: (UTC second of the hour's start, open, high, low, close, volume). A session exists only on a date with
    an official settlement; hours on a date without one (an early-close holiday) join the next settled date.
    Returns (Contract, notes) where notes counts what was left out."""
    days = sorted(settlements)
    by: dict = {}
    notes = {"hours": 0, "hours_after_last_settlement": 0, "settled_days_without_trades": 0, "bad_hours": 0}
    for ts, o, h, l, c, v in sorted(rows):
        notes["hours"] += 1
        if not all(np.isfinite(x) for x in (o, h, l, c)) or h < max(o, c, l) or l > min(o, c):
            notes["bad_hours"] += 1
            continue
        j = bisect_left(days, trade_date(ts))
        if j == len(days):
            notes["hours_after_last_settlement"] += 1
            continue
        by.setdefault(days[j], []).append((int(ts) // 3600, float(o), float(h), float(l), float(v)))
    notes["settled_days_without_trades"] = len(days) - len(by)
    ds = sorted(by)
    bars = [np.array([b[:4] for b in by[d]], float) for d in ds]
    return Contract(name=name, dates=ds, open=[b[0, 1] for b in bars], high=[b[:, 2].max() for b in bars],
                    low=[b[:, 3].min() for b in bars], close=[settlements[d] for d in ds],
                    volume=[sum(x[4] for x in by[d]) for d in ds], last_trade=last_trade, first_notice=first_notice,
                    bars=bars), notes


def split_date(first: dt.date, last: dt.date) -> dt.date:
    """Last development day: the final third of the calendar span is the holdout. Uses dates only."""
    return first + dt.timedelta(days=(last - first).days * 2 // 3)


def until(markets: list, end: dt.date) -> list:
    """The same markets with every bar after `end` removed, before anything is computed from them."""
    out = []
    for m in markets:
        cs = []
        for c in m.contracts:
            k = sum(d <= end for d in c.dates)
            if k:
                cs.append(Contract(c.name, c.dates[:k], c.open[:k], c.high[:k], c.low[:k], c.close[:k], c.volume[:k],
                                   c.last_trade, c.first_notice, None if c.bars is None else c.bars[:k], c.tick))
        out.append(Market(m.spec, cs))
    return out
