"""PLAN 7.5 capacity table (Chuck's rulings 2026-12-17 6:35 and 6:58 PM ET).

Development window only, fixed $100,000 equity, capacity_mode on (no P&L, no step-down, no financing,
no dividends). Arms: S2 as is; "S1 skip-off (bound), not the real arm" (the skip filter disabled, so no win/loss
sign is used); the mix built from those two halves in one account. Not counted as a look.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import sys
from collections import defaultdict

import numpy as np

from .engine import DEV_END, Config, run_dev
from .data import load_dev

ETFS = "SPTL TLH FXE FXB FXY FXF FXC SPY GLD SLV CPER USO UGA CANE".split()
CLOSE = {"SPTL": "rates", "TLH": "rates", "FXE": "eurchf", "FXF": "eurchf", "GLD": "prec", "SLV": "prec",
         "USO": "energy", "UGA": "energy"}
LOOSE = {"SPTL": "rates", "TLH": "rates", "FXE": "fx", "FXF": "fx", "FXB": "fx", "FXY": "fx", "FXC": "fx",
         "SPY": "equity", "GLD": "metals", "SLV": "metals", "CPER": "metals", "USO": "energy", "UGA": "energy",
         "CANE": "softs"}
CAPS = (1.0, 1.5, 2.0, 3.0)
ARMS = {"S2": dict(system="S2"),
        "S1 skip-off (bound), not the real arm": dict(system="S1", s1_filter=False),
        "Mix (S2 + S1 skip-off halves)": dict(mix=True, s1_filter=False)}


def run(data_dir: str, out_dir: str):
    data = load_dev(data_dir, ETFS)
    res = {"generated_et": None, "arms": {}, "unit_notional": {}}
    for arm, kw in ARMS.items():
        res["arms"][arm] = {}
        for cap in CAPS:
            cfg = Config(exposure_cap=cap, capacity_mode=True, warmup=100, not_before=dt.date(2004, 1, 2),
                         end=DEV_END, close_groups=CLOSE, loose_groups=LOOSE, **kw)
            e = run_dev(data, cfg)
            assert all(t["pnl"] is None for t in e.trades) and {r["equity"] for r in e.daily} == {100_000.0}
            assert e.last_breakout_winner == {} and e.phantom == {}
            att = defaultdict(int)
            # attempts per ETF = filled units + skipped orders (entries, adds)
            for t in e.trades:
                att[t["symbol"]] += 1
            for (b, s), p in e.pos.items():
                att[s] += len(p.units)
            sk = defaultdict(lambda: defaultdict(int))
            for k in e.skips:
                if k["reason"] != "s1_filter_last_winner":
                    sk[k["symbol"]][k["reason"]] += 1
                    att[k["symbol"]] += 1
            per = {}
            for s in ETFS:
                n = att[s]
                per[s] = {"orders": n, "exposure_cap_skipped": sk[s]["exposure_cap"],
                          "share_skipped_by_cap": (sk[s]["exposure_cap"] / n) if n else None,
                          "other_skips": {r: c for r, c in sk[s].items() if r != "exposure_cap"}}
            tot = sum(att.values())
            totcap = sum(sk[s]["exposure_cap"] for s in ETFS)
            res["arms"][arm][str(cap)] = {"orders": tot, "exposure_cap_skipped": totcap,
                                          "share_skipped_by_cap": totcap / tot if tot else None,
                                          "same_day_stopouts": e.same_day_stopouts, "per_etf": per}
            if arm == "S2" and cap == CAPS[0]:
                for s in ETFS:
                    v = np.array([r["unit_notional"] for r in e.capacity if r["symbol"] == s])
                    sh = np.array([r["shares"] for r in e.capacity if r["symbol"] == s])
                    res["unit_notional"][s] = {
                        "weeks": int(len(v)), "first_week": str(min(r["date"] for r in e.capacity if r["symbol"] == s)),
                        "p10": float(np.percentile(v, 10)), "median": float(np.median(v)),
                        "p90": float(np.percentile(v, 90)), "median_shares": float(np.median(sh)),
                        "units_allowed_by_cap_at_median": {str(c): int(np.floor(c * 100_000 / np.median(v)))
                                                           for c in CAPS}}
    from zoneinfo import ZoneInfo
    res["generated_et"] = dt.datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d %I:%M:%S %p ET")
    os.makedirs(out_dir, exist_ok=True)
    jp = os.path.join(out_dir, "capacity.json")
    with open(jp, "w") as f:
        json.dump(res, f, indent=1, sort_keys=True)
    return res


if __name__ == "__main__":
    run(sys.argv[1], sys.argv[2])
