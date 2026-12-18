"""Capacity rerun (RERUN-PLAN.md): per-episode metric over risk fractions x caps. Not a look; no P&L.

Selection rule (Chuck, quoted in RERUN-PLAN.md): the largest risk fraction for which, at a 200% cap, at most 25% of
episodes in S2, S1 skip-off and the mix go unfilled because of the cap.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys
from zoneinfo import ZoneInfo

import numpy as np

from .capacity import ARMS, CLOSE, ETFS, LOOSE
from .data import load_dev
from .engine import DEV_END, Config, run_dev

RISKS = (0.01, 0.005, 0.0025, 0.001)
CAPS = (1.0, 1.5, 2.0)
THRESHOLD = 0.25


def _now():
    return dt.datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d %I:%M:%S %p ET")


def run(data_dir, out_dir, repo_dir):
    sha = subprocess.run(["git", "-C", repo_dir, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    dirty = subprocess.run(["git", "-C", repo_dir, "status", "--porcelain"], capture_output=True, text=True).stdout
    if dirty.strip():
        raise AssertionError("working tree not clean: runs start from a clean commit")
    res = {"started_et": _now(), "commit": sha, "grid": {}, "unit_median": {}}
    data = load_dev(data_dir, ETFS)
    for r in RISKS:
        for arm, kw in ARMS.items():
            for cap in CAPS:
                cfg = Config(exposure_cap=cap, capacity_mode=True, risk_frac=r, warmup=100,
                             not_before=dt.date(2004, 1, 2), end=DEV_END, close_groups=CLOSE, loose_groups=LOOSE, **kw)
                e = run_dev(data, cfg)
                assert all(t["pnl"] is None for t in e.trades) and {x["equity"] for x in e.daily} == {100_000.0}
                assert e.last_breakout_winner == {} and e.phantom == {}
                summ = e.episode_summary()
                per = {}
                for s in ETFS:
                    eps = [x for x in e.episodes if x["symbol"] == s]
                    byc = sum(1 for x in eps if x["how"] != "filled" and "exposure_cap" in x["refusals"])
                    per[s] = {"episodes": len(eps), "unfilled_by_cap": byc}
                summ["per_etf"] = per
                summ["same_day_stopouts"] = e.same_day_stopouts
                res["grid"][f"{r}|{arm}|{cap}"] = summ
                if arm.startswith("S2") and cap == CAPS[0]:
                    res["unit_median"][str(r)] = {
                        s: float(np.median([x["unit_notional"] for x in e.capacity if x["symbol"] == s])) for s in ETFS}
    chosen = None
    for r in RISKS:                      # largest first
        ok = all(res["grid"][f"{r}|{arm}|2.0"]["share_unfilled_by_cap"] <= THRESHOLD for arm in ARMS)
        if ok:
            chosen = r
            break
    res["selection"] = {"rule": "largest r with share_unfilled_by_cap <= 25% at cap 200% in all three arms",
                        "chosen_risk_fraction": chosen}
    res["finished_et"] = _now()
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "capacity-grid.json"), "w") as f:
        json.dump(res, f, indent=1, sort_keys=True)
    return res


if __name__ == "__main__":
    run(*sys.argv[1:4])


REASONS = {"cap_market": "4 per ETF", "cap_close": "6 closely correlated", "cap_loose": "10 loosely correlated",
           "cap_direction": "12 per direction", "zero_shares": "zero shares"}


def breakdown(data_dir, out_dir, repo_dir, risk=0.001, cap=2.0):
    """Capacity only (not a look): unit-cap and zero-share refusals by reason at the chosen risk and cap."""
    sha = subprocess.run(["git", "-C", repo_dir, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    if subprocess.run(["git", "-C", repo_dir, "status", "--porcelain"], capture_output=True, text=True).stdout.strip():
        raise AssertionError("working tree not clean: runs start from a clean commit")
    res = {"started_et": _now(), "commit": sha, "risk": risk, "cap": cap, "arms": {}}
    data = load_dev(data_dir, ETFS)
    for arm, kw in ARMS.items():
        cfg = Config(exposure_cap=cap, capacity_mode=True, risk_frac=risk, warmup=100,
                     not_before=dt.date(2004, 1, 2), end=DEV_END, close_groups=CLOSE, loose_groups=LOOSE, **kw)
        e = run_dev(data, cfg)
        assert all(t["pnl"] is None for t in e.trades) and e.phantom == {}
        unf = [x for x in e.episodes if x["how"] != "filled" and x["refusals"] and "exposure_cap" not in x["refusals"]]
        orders = {k: 0 for k in REASONS}
        orders["exposure_cap"] = 0
        for k in e.skips:
            if k["reason"] in orders:
                orders[k["reason"]] += 1
        res["arms"][arm] = {
            "episodes": len(e.episodes), "unfilled_non_cap": len(unf),
            "episodes_with_reason": {REASONS[k]: sum(1 for x in unf if k in x["refusals"]) for k in REASONS},
            "episodes_sole_reason": {REASONS[k]: sum(1 for x in unf if x["refusals"] == [k]) for k in REASONS},
            "refused_orders_by_reason": {REASONS.get(k, "exposure cap"): v for k, v in orders.items()},
            "attempts": e.attempts}
    res["finished_et"] = _now()
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "refusal-breakdown.json"), "w") as f:
        json.dump(res, f, indent=1, sort_keys=True)
    return res
