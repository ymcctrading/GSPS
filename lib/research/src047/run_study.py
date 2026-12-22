"""PREREG v1 runner: dev arms, baselines and report for "Turtle-style rules on ETF proxies, risk fraction 0.1%
(adaptation forced by ETF units)". Nothing here runs on import. The dev run needs Chuck's freeze; the holdout run
needs his written go (load_holdout). Every run starts from a clean commit whose SHA it records.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
from collections import Counter, defaultdict
from zoneinfo import ZoneInfo

import numpy as np

from .capacity import CLOSE, ETFS, LOOSE
from .costs import CostModel
from .data import load_dev, load_holdout
from .engine import DEV_END, HOLDOUT_START, Config, Engine, run_dev
from .report import avg_gross_exposure, cagr, decompose, return_over_maxdd
from . import stats

RISK = 0.001
CAP = 2.0
START = dt.date(2004, 1, 2)
BREAKS = {"USO": dt.date(2020, 4, 17), "CPER": dt.date(2020, 12, 31)}
ARMS = {"S1": dict(system="S1"), "S2": dict(system="S2"), "Mix": dict(mix=True),
        "Whipsaw (S1 base)": dict(system="S1", whipsaw=True)}
LABEL = "Turtle-style rules on ETF proxies, risk fraction 0.1% (adaptation forced by ETF units)"
NOTES = ["MODELED. $100,000 modeling scale, not the live account.",
         "Market-list note: the market list is the source's list as recalled; it has not been verified against the "
         "source document.",
         "Borrow cost UNMEASURED: flat 0.5%/yr assumed; real per-ETF borrow history not available.",
         "INTERPRETATIONS (accepted 2026-12-17): S1 loser = 2N stop hit or 10-day exit at no profit; whipsaw re-entry "
         "at the stopped unit's original fill while the system exit is not hit; adds before new entries; a bar "
         "crossing both entry triggers takes the one nearer the open; the mix is one account with two half books.",
         "Survivorship: only ETFs alive today; delisted proxies are missing.",
         "USO results split at 2020-04-17 and CPER at 2020-12-31 (fund structure changes)."]


def _clean_sha(repo):
    if repo is None:
        return "NO-COMMIT (unit test only)"
    if subprocess.run(["git", "-C", repo, "status", "--porcelain"], capture_output=True, text=True).stdout.strip():
        raise AssertionError("working tree not clean")
    return subprocess.run(["git", "-C", repo, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()


def irx_map(series) -> dict:
    """^IRX close by date, nulls already dropped; every calendar day carries the last known value forward."""
    out, last = {}, None
    m = {d: float(c) for d, c in zip(series.dates, series.close)}
    d, end = series.dates[0], series.dates[-1]
    while d <= end:
        last = m.get(d, last)
        out[d] = last if last is not None else 0.0
        d += dt.timedelta(days=1)
    return out


def config(arm_kw, irx, end=DEV_END, not_before=START, **extra):
    return Config(exposure_cap=CAP, risk_frac=RISK, warmup=100, not_before=not_before, end=end, irx=irx,
                  close_groups=CLOSE, loose_groups=LOOSE, structure_breaks=BREAKS, costs=CostModel(),
                  close_all_at_end=True, **arm_kw, **extra)


def per_etf_buy_and_hold(data, start, end) -> dict:
    out = {}
    for s in data:
        d = data[s]
        idx = [i for i, x in enumerate(d.dates) if start <= x <= end and i >= 100]
        if len(idx) < 2:
            continue
        tr = np.cumprod([1.0] + [(d.close[i] + d.div[i]) / d.close[i - 1] for i in idx[1:]])
        out[s] = {"cagr": cagr([d.dates[idx[0]], d.dates[idx[-1]]], [tr[0], tr[-1]]),
                  "return_over_maxdd": return_over_maxdd([d.dates[idx[0]], d.dates[idx[-1]]], tr)
                  if len(tr) > 2 else None}
    return out


def monthly_scaled_buy_and_hold(data, calendar, g, cash_daily, margin_daily) -> np.ndarray:
    """PREREG v2 baseline 2. At the close of the first day and of each month's last trading day, equity is reset to
    g in an equal-weight basket of the ETFs tradable at that date (past warm-up, bar that day) and 1 - g in cash
    (borrowed at the margin rate if negative); the new weights apply from the next trading day. Between resets the
    holdings drift with total return (dividends included). Returns the equity path from 1.0."""
    idx = {s: {x: i for i, x in enumerate(data[s].dates)} for s in data}
    hold, cash, eq = {}, 1.0, [1.0]

    def reset(k, total):
        nonlocal hold, cash
        tr = [s for s in data if idx[s].get(calendar[k]) is not None and idx[s][calendar[k]] >= 100]
        hold = {s: g * total / len(tr) for s in tr} if tr else {}
        cash = total - sum(hold.values())

    reset(0, 1.0)
    for k in range(1, len(calendar)):
        for s in list(hold):
            i = idx[s].get(calendar[k])
            if i is not None and idx[s].get(calendar[k - 1]) == i - 1:
                d = data[s]
                hold[s] *= (d.close[i] + d.div[i]) / d.close[i - 1]
        cash *= (1.0 + cash_daily[k - 1]) if cash >= 0 else (1.0 + margin_daily[k - 1])
        total = sum(hold.values()) + cash
        eq.append(total)
        last_of_month = k == len(calendar) - 1 or calendar[k + 1].month != calendar[k].month
        if last_of_month:
            reset(k, total)
    return np.array(eq)


def financing_daily(calendar, irx):
    """Per-step cash yield and margin rate between consecutive calendar days, at the prior day's ^IRX."""
    c, m = [], []
    for k in range(1, len(calendar)):
        days = (calendar[k] - calendar[k - 1]).days
        y = irx.get(calendar[k - 1], 0.0) / 100.0
        c.append(max(0.0, y - 0.005) * days / 360.0)
        m.append((y + 0.015) * days / 360.0)
    return c, m


def summarize(eng, data) -> dict:
    dates = [r["date"] for r in eng.daily]
    eq = np.array([r["equity"] for r in eng.daily])
    tr = eng.trades
    pnl = np.array([t["pnl"] for t in tr]) if tr else np.array([])
    top3 = np.sort(pnl)[-3:].sum() / pnl[pnl > 0].sum() if (pnl > 0).any() else None
    by_year, by_etf = defaultdict(float), defaultdict(float)
    for t in tr:
        by_year[t["exit_date"].year] += t["pnl"]
        by_etf[t["symbol"] + (" (post-change)" if t["structure_flag"] else "")] += t["pnl"]
    rets = np.diff(eq) / eq[:-1]
    return {"net_return": float(eq[-1] / eq[0] - 1), "cagr": cagr(dates, eq), "max_drawdown": stats.max_drawdown(eq),
            "return_over_maxdd": return_over_maxdd(dates, eq), "trades": len(tr),
            "win_rate": float((pnl > 0).mean()) if len(pnl) else None, "profit_factor": stats.profit_factor(pnl),
            "top3_share_of_profit": None if top3 is None else float(top3),
            "mean_r": float(np.nanmean([t["r"] for t in tr])) if tr else None,
            "long_pnl": float(sum(t["pnl"] for t in tr if t["dir"] > 0)),
            "short_pnl": float(sum(t["pnl"] for t in tr if t["dir"] < 0)),
            "decomposition": decompose(eng), "avg_gross_exposure": avg_gross_exposure(eng),
            "same_day_stopouts": eng.same_day_stopouts,
            "refused_orders_by_reason": dict(Counter(k["reason"] for k in eng.skips)),
            "refused_orders_by_reason_and_kind": {f"{r}|{k}": n for (r, k), n in
                                                  Counter((x["reason"], x["kind"]) for x in eng.skips).items()},
            "exdate_diagnostic": eng.diag,
            "portfolio_quarters": stats.independent_quarters(tr),
            "group_quarters_info_only": stats.group_quarters(tr, CLOSE),
            "bootstrap": stats.block_bootstrap(dates[1:], rets, tr),
            "by_year": dict(by_year), "by_etf": dict(by_etf)}


def run_window(data, irx, end, not_before, repo, out_path, n_random=10000, holdout=False):
    res = {"label": LABEL, "notes": NOTES, "commit": _clean_sha(repo),
           "started_et": dt.datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d %I:%M:%S %p ET"),
           "window": [str(not_before), str(end)], "arms": {}}
    cash = Engine(data, config({"system": "S1"}, irx, end, not_before, entry_schedule={})).run()
    cash_total = cash.daily[-1]["equity"] / cash.daily[0]["equity"] - 1.0
    res["cash_only"] = {"end_equity": cash.daily[-1]["equity"], "total_return": cash_total,
                        "cagr": cagr([r["date"] for r in cash.daily], [r["equity"] for r in cash.daily])}
    res["buy_and_hold_per_etf"] = per_etf_buy_and_hold(data, not_before, end)
    cals = {s: [d for d in data[s].dates if not_before <= d <= end] for s in data}
    cal = cash.calendar
    cy, mr = financing_daily(cal, irx)
    for name, kw in ARMS.items():
        eng = Engine(data, config(kw, irx, end, not_before)).run()
        if end <= DEV_END:
            assert eng.calendar[-1] <= DEV_END
        summ = summarize(eng, data)
        g = summ["avg_gross_exposure"]
        bh = monthly_scaled_buy_and_hold(data, cal, g, cy, mr)
        summ["buy_and_hold_scaled_to_gross"] = {"g": g, "cagr": cagr([cal[0], cal[-1]], [bh[0], bh[-1]]),
                                                 "return_over_maxdd": return_over_maxdd(cal, bh)}
        rnd = []
        for seed in stats.RANDOM_ENTRY_SEEDS[:n_random]:
            sch = stats.random_entry_schedule(eng.trades, cals, seed)
            r = Engine(data, config(kw, irx, end, not_before, entry_schedule=sch)).run()
            rnd.append(return_over_maxdd([x["date"] for x in r.daily], [x["equity"] for x in r.daily]))
        summ["random_entries_return_over_maxdd"] = {
            "n": len(rnd), "threshold_9875": stats.random_threshold(rnd),
            "share_at_or_above_arm": float(np.mean(np.array(rnd) >= summ["return_over_maxdd"]))}
        summ["section9"] = stats.section9_label(summ["return_over_maxdd"], rnd,
                                                summ["buy_and_hold_scaled_to_gross"]["return_over_maxdd"],
                                                summ["net_return"], cash_total, summ["portfolio_quarters"],
                                                holdout=holdout)
        res["arms"][name] = summ
    res["finished_et"] = dt.datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d %I:%M:%S %p ET")
    with open(out_path, "w") as f:
        json.dump(res, f, indent=1, sort_keys=True, default=str)
    return res


def run_dev_study(data_dir, repo, out_path):
    data = load_dev(data_dir, ETFS + ["^IRX"])
    irx = irx_map(data.pop("^IRX"))
    return run_window(data, irx, DEV_END, START, repo, out_path)


def run_holdout_study(data_dir, repo, out_path, hash_file, approval):
    data = load_holdout(data_dir, ETFS + ["^IRX"], hash_file, approval)
    irx = irx_map(data.pop("^IRX"))
    end = max(max(s.dates) for s in data.values())
    return run_window(data, irx, end, HOLDOUT_START, repo, out_path, holdout=True)
