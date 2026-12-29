"""Arms, baselines, statistics and report. ref: PLAN-FUTURES-v2 sections 7 and 8. Nothing runs on import.
Random-entry chunks are saved as they finish so a stopped run can resume; no value is printed before the end."""
from __future__ import annotations

import datetime as dt
import json
import multiprocessing as mp
import os
from collections import Counter, defaultdict
from zoneinfo import ZoneInfo

import numpy as np

from src047 import stats
from src047.report import cagr, return_over_maxdd

from .engine import Config, Engine, Universe

LAB = (Engine, Config, Universe)
ARMS = {"S1": dict(system="S1"), "S2": dict(system="S2"), "Mix": dict(mix=True),
        "W-S2": dict(system="S2", whipsaw=True)}
NOTES = [
    "MODELED on historical prices. $1,000,000 modeling scale, not a live account.",
    "One tick of slippage a side on trigger, stop and roll fills; $3.00 a contract a side. Fills at an open pay no "
    "slippage. Fill levels are not rounded to the tick grid.",
    "No interest on collateral, and no margin-call test: historical margin requirements are NOT MEASURED.",
    "Order inside one hour is unknown: the stop is taken as hit first.",
]
REQUIRED = (
    "net_return", "net_profit", "cagr", "max_drawdown", "longest_drawdown_days", "return_over_maxdd", "trades",
    "win_rate", "profit_factor", "top3_share_of_profit", "mean_r", "by_market", "by_year", "long_pnl", "short_pnl",
    "commissions", "equity_stepdowns", "stepdown_events", "same_bar_stopouts", "exit_reasons", "refusals_by_reason",
    "refusals_by_reason_and_kind", "zero_contract_units", "unit_orders", "units_a_100k_account_could_not_buy",
    "rolls_taken", "rolls_refused_positions", "closed_at_expiry", "avg_gross_exposure", "portfolio_quarters",
    "market_years_info_only", "setups", "bootstrap", "scaled_long_portfolio", "random_entries", "label")


def longest_drawdown_days(dates, equity) -> int:
    """Longest stretch in calendar days from an equity high until it is regained (or the window ends)."""
    peak, at, worst = -np.inf, dates[0], 0
    for d, e in zip(dates, equity):
        if e >= peak:
            worst = max(worst, (d - at).days)
            peak, at = e, d
    return max(worst, (dates[-1] - at).days)


def market_returns(uni: Universe, cal) -> dict:
    """Daily price change of the active month over its own previous settlement; a change of month adds no jump."""
    out = {}
    for sym, rm in uni.m.items():
        r = {}
        for d in cal:
            t = rm.day.get(d)
            c = None if t is None else rm.active[t]
            if c is None:
                continue
            i = c.idx[d]
            if c.close[i - 1] > 0:
                r[d] = c.close[i] / c.close[i - 1] - 1.0
        out[sym] = r
    return out


def long_portfolio(rets: dict, cal, g: float) -> np.ndarray:
    """Equal-weight long in every market with an active month, gross exposure reset to g x equity each month end."""
    eq, out, base, cum = 1.0, [1.0], 1.0, {}
    members = [s for s in rets if cal[0] in rets[s]]
    cum = {s: 1.0 for s in members}
    for k in range(1, len(cal)):
        for s in cum:
            cum[s] *= 1.0 + rets[s].get(cal[k], 0.0)
        eq = base * (1.0 + g * (np.mean([v - 1.0 for v in cum.values()]) if cum else 0.0))
        out.append(eq)
        if k + 1 < len(cal) and cal[k + 1].month != cal[k].month:
            base, cum = eq, {s: 1.0 for s in rets if cal[k] in rets[s]}
    return np.array(out)


def label(arm_romdd, random_values, long_romdd, net_profit, quarters, holdout=False) -> dict:
    """Every test is strict; a tie or an undefined value fails."""
    thr = stats.random_threshold(random_values)
    tests = {"a_above_random_9875": bool(arm_romdd > thr), "b_above_scaled_long": bool(arm_romdd > long_romdd),
             "c_net_profit_above_zero": bool(net_profit > 0)}
    if not holdout:
        tests["d_dev_quarters_30"] = bool(quarters >= stats.MIN_DEV_QUARTERS)
    ok = all(tests.values())
    pos, none = (stats.HOLDOUT_LABEL_POSITIVE, stats.HOLDOUT_LABEL_NONE) if holdout else \
        (stats.LABEL_POSITIVE, stats.LABEL_NONE)
    return {"label": pos if ok else none, "tests": tests, "random_threshold": thr}


def setups(e: Engine) -> dict:
    """The owner's two comparisons. A setup is one position, from its first fill to its last exit, all units, after
    costs. An executable entry is a signal that passed every rule and bought at least one contract."""
    pos: dict = {}
    for t in e.trades:
        p = pos.setdefault(t["pos_id"], {"symbol": t["symbol"], "system": t["system"], "side": t["dir"],
                                         "entry": str(t["pos_entry_date"]), "exit": "", "units": 0, "pnl": 0.0})
        p["exit"] = max(p["exit"], str(t["exit_date"]))
        p["units"] += 1
        p["pnl"] += t["pnl"]
    pnl = np.array([p["pnl"] for p in pos.values()])
    refused = Counter(s["reason"] for s in e.skips if s["kind"] == "entry")
    won = pnl[pnl > 0]
    return {
        "executable_entries": len(pos), "refused_entry_signals": sum(refused.values()),
        "refused_entry_signals_by_reason": dict(refused),
        "executable_share_of_signals": len(pos) / (len(pos) + sum(refused.values())) if pos or refused else None,
        "profitable_setups": len(won), "profitable_share": len(won) / len(pos) if pos else None,
        "mean_net_profit_per_setup": float(pnl.mean()) if len(pnl) else None,
        "median_net_profit_per_setup": float(np.median(pnl)) if len(pnl) else None,
        "mean_win": float(won.mean()) if len(won) else None,
        "mean_loss": float(pnl[pnl <= 0].mean()) if (pnl <= 0).any() else None, "positions": list(pos.values())}


def summarize(e: Engine, n_boot=10_000) -> dict:
    dates = [r["date"] for r in e.daily]
    eq = np.array([e.cfg.start_equity] + [r["equity"] for r in e.daily])          # the first day's result counts
    ed = [dates[0] - dt.timedelta(days=1)] + dates
    pnl = np.array([t["pnl"] for t in e.trades])
    wins = pnl[pnl > 0]
    by_y, by_m = defaultdict(float), defaultdict(float)
    for t in e.trades:
        by_y[str(t["exit_date"].year)] += t["pnl"]
        by_m[t["symbol"]] += t["pnl"]
    with np.errstate(divide="ignore", invalid="ignore"):
        rets = np.diff(eq) / eq[:-1]
    refusals = [s for s in e.skips]
    return {
        "net_return": float(eq[-1] / eq[0] - 1), "net_profit": float(eq[-1] - eq[0]), "cagr": cagr(ed, eq),
        "max_drawdown": stats.max_drawdown(eq), "longest_drawdown_days": longest_drawdown_days(ed, eq),
        "return_over_maxdd": return_over_maxdd(ed, eq), "trades": len(pnl),
        "win_rate": float((pnl > 0).mean()) if len(pnl) else None, "profit_factor": stats.profit_factor(pnl),
        "top3_share_of_profit": float(np.sort(wins)[-3:].sum() / wins.sum()) if len(wins) else None,
        "mean_r": float(np.mean([t["r"] for t in e.trades])) if len(pnl) else None,
        "by_market": dict(by_m), "by_year": dict(by_y),
        "long_pnl": float(sum(t["pnl"] for t in e.trades if t["dir"] > 0)),
        "short_pnl": float(sum(t["pnl"] for t in e.trades if t["dir"] < 0)),
        "commissions": float(sum(t["costs"] for t in e.trades)),
        "equity_stepdowns": sum(x["kind"] == "cut" for x in e.stepdowns), "stepdown_events": e.stepdowns,
        "same_bar_stopouts": sum(t["reason"] == "stop_same_bar" for t in e.trades),
        "exit_reasons": dict(Counter(t["reason"] for t in e.trades)),
        "refusals_by_reason": dict(Counter(s["reason"] for s in refusals)),
        "refusals_by_reason_and_kind": dict(Counter(f"{s['reason']}|{s['kind']}" for s in refusals)),
        "zero_contract_units": sum(s["reason"] == "zero_contracts" for s in refusals),
        "unit_orders": e.unit_orders, "units_a_100k_account_could_not_buy": e.zero_small,
        "rolls_taken": sum(r["taken"] for r in e.rolls),
        "rolls_refused_positions": len({(r["book"], r["symbol"], r["from"]) for r in e.rolls if not r["taken"]}),
        "closed_at_expiry": sum(t["reason"] == "expiry_not_rolled" for t in e.trades),
        "avg_gross_exposure": float(np.mean([r["gross"] / r["equity"] for r in e.daily if r["equity"] > 0])),
        "portfolio_quarters": stats.independent_quarters(e.trades),
        "market_years_info_only": len({(t["symbol"], t["exit_date"].year) for t in e.trades}),
        "setups": setups(e),
        "bootstrap": stats.block_bootstrap(dates, rets, e.trades, n_boot=n_boot),
    }


def missing_fields(summary: dict) -> list:
    return [k for k in REQUIRED if k not in summary]


_SHARED: dict = {}


def _random_value(seed: int) -> float:
    s = _SHARED
    sch = stats.random_entry_schedule(s["trades"], s["cals"], seed)
    sch = {k: 0 if v > 0 else 1 for k, v in sch.items()}
    make, conf, _ = s["lab"]
    e = make(s["uni"], conf(**s["kw"], start=s["start"], end=s["end"], schedule=sch)).run()
    d = [r["date"] for r in e.daily]
    return return_over_maxdd([d[0] - dt.timedelta(days=1)] + d, [e.cfg.start_equity] + [r["equity"] for r in e.daily])


def random_values(uni, arm, kw, start, end, n, chunk_dir, stamp, workers=1, chunk=250, lab=None) -> list:
    """Return over max drawdown of n random-entry runs, seeds 1..n. Chunks on disk are reused only when their stamp
    (code and data hashes) is the same."""
    _SHARED.update(lab=lab or LAB, uni=uni, trades=arm.trades, kw=kw, start=start, end=end,
                   cals={s: [d for d, a in zip(rm.dates, rm.active) if a is not None and start <= d <= end]
                         for s, rm in uni.m.items()})
    out, pool = [], mp.get_context("fork").Pool(workers) if workers > 1 else None
    try:
        for a in range(0, n, chunk):
            seeds = list(stats.RANDOM_ENTRY_SEEDS[a:min(n, a + chunk)])
            path = None if chunk_dir is None else os.path.join(chunk_dir, f"{stamp['arm']}-{seeds[0]:05d}.json")
            if path and os.path.exists(path):
                with open(path) as f:
                    got = json.load(f)
                if got["stamp"] != stamp or got["seeds"] != seeds:
                    raise AssertionError(f"{path}: made by other code or data")
                out += got["values"]
                continue
            vals = pool.map(_random_value, seeds, chunksize=5) if pool else [_random_value(s) for s in seeds]
            if path:
                with open(path + ".tmp", "w") as f:
                    json.dump({"stamp": stamp, "seeds": seeds, "values": vals}, f)
                os.replace(path + ".tmp", path)
            out += vals
    finally:
        if pool:
            pool.terminate()
    return out


def run_window(markets, start, end, stamp, n_random=10_000, n_boot=10_000, chunk_dir=None, workers=1,
               holdout=False, arms=None, lab=None) -> dict:
    """All arms over [start, end]. lab = (Engine, Config, Universe) of the rule set. Refuses data after `end`, so a development run can't see the holdout."""
    if any(c.dates[-1] > end for m in markets for c in m.contracts):
        raise AssertionError("a bar is dated after the window's end")
    now = lambda: dt.datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d %I:%M:%S %p ET")
    make, conf, universe = lab or LAB
    uni = universe(markets)
    cal = [d for d in uni.dates if start <= d <= end]
    rets = market_returns(uni, cal)
    res = {"started_et": now(), "notes": NOTES, "stamp": stamp, "window": [str(start), str(end)], "arms": {},
           "first_tradable": {s: str(next((d for d, a in zip(rm.dates, rm.active) if a is not None), None))
                              for s, rm in uni.m.items()},
           "buy_and_hold_per_market": {}}
    for s, r in rets.items():
        ds = sorted(r)
        if len(ds) > 1:
            path = np.cumprod([1.0] + [1.0 + r[d] for d in ds])
            dd = [ds[0] - dt.timedelta(days=1)] + ds
            res["buy_and_hold_per_market"][s] = {"cagr": cagr(dd, path), "return_over_maxdd": return_over_maxdd(dd, path)}
    for name, kw in (arms or ARMS).items():
        e = make(uni, conf(**kw, start=start, end=end)).run()
        out = summarize(e, n_boot)
        path = long_portfolio(rets, cal, out["avg_gross_exposure"])
        out["scaled_long_portfolio"] = {"gross": out["avg_gross_exposure"], "cagr": cagr(cal, path),
                                        "return_over_maxdd": return_over_maxdd(cal, path)}
        vals = random_values(uni, e, kw, start, end, n_random, chunk_dir, {**stamp, "arm": name}, workers,
                             lab=lab)
        out["random_entries"] = {"n": len(vals), "threshold_9875": stats.random_threshold(vals),
                                 "share_at_or_above_arm": float(np.mean(np.array(vals) >= out["return_over_maxdd"]))}
        out["label"] = label(out["return_over_maxdd"], vals, out["scaled_long_portfolio"]["return_over_maxdd"],
                             out["net_profit"], out["portfolio_quarters"], holdout)
        if missing_fields(out):
            raise AssertionError(f"report fields missing: {missing_fields(out)}")
        res["arms"][name] = out
    res["finished_et"] = now()
    return res
