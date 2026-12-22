"""Statistics preregistered in PREREG v2 section 9. Seeds fixed here (bootstrap 20261217; random entries 1-10,000)."""
from __future__ import annotations

import datetime as dt
from collections import defaultdict

import numpy as np

BOOTSTRAP_SEED = 20261217
RANDOM_ENTRY_SEEDS = tuple(range(1, 10001))


def quarter(d: dt.date) -> tuple:
    return (d.year, (d.month - 1) // 3 + 1)


def independent_quarters(trades: list) -> int:
    """Portfolio quarters: calendar quarters with at least one closed trade (dev condition (d))."""
    return len({quarter(t["exit_date"]) for t in trades})


def group_quarters(trades: list, close_groups: dict) -> int:
    """INFORMATION ONLY (gates nothing): (correlated group, quarter) pairs with a closed trade."""
    return len({(close_groups.get(t["symbol"], t["symbol"]), quarter(t["exit_date"])) for t in trades})


LABEL_POSITIVE = "suggestive-positive"
LABEL_NONE = "no edge shown"
THRESHOLD_POSITION = 9875          # 1-based position in 10,000 sorted random-entry values (0.05 / 4 arms)
MIN_DEV_QUARTERS = 30


def random_threshold(values) -> float:
    """PREREG v2 9(a): sort the random-entry values ascending (NaN counts as -inf) and take the value at 1-based
    position ceil(0.9875 x n); with n = 10,000 that is the 9,875th. The arm must exceed it strictly."""
    v = np.asarray(values, float)
    v = np.where(np.isnan(v), -np.inf, v)
    v = np.sort(v)
    pos = int(np.ceil(0.9875 * len(v) - 1e-9))
    return float(v[pos - 1])


HOLDOUT_SUFFIX = " (holdout: confirmation, not independent proof)"
HOLDOUT_LABEL_POSITIVE = LABEL_POSITIVE + HOLDOUT_SUFFIX
HOLDOUT_LABEL_NONE = LABEL_NONE + HOLDOUT_SUFFIX
ALL_LABELS = (LABEL_POSITIVE, LABEL_NONE, HOLDOUT_LABEL_POSITIVE, HOLDOUT_LABEL_NONE)


def section9_label(arm_romdd, random_values, bh_romdd, arm_total_return, cash_total_return, quarters,
                   holdout=False) -> dict:
    """PREREG v3 section 9. Every test is strict. (c): the arm's total return on the full equity curve (its own cash
    interest included) must be strictly above the cash-only baseline's total return over the same window.
    Dev needs (a)-(d) and gets LABEL_POSITIVE or LABEL_NONE; the holdout is judged on (a)-(c) only and gets
    HOLDOUT_LABEL_POSITIVE or HOLDOUT_LABEL_NONE."""
    thr = random_threshold(random_values)
    tests = {"a_above_random_9875": bool(arm_romdd > thr), "b_above_scaled_bh": bool(arm_romdd > bh_romdd),
             "c_total_return_above_cash_only": bool(arm_total_return > cash_total_return)}
    if not holdout:
        tests["d_dev_quarters_30"] = bool(quarters >= MIN_DEV_QUARTERS)
    ok = all(tests.values())
    if holdout:
        label = HOLDOUT_LABEL_POSITIVE if ok else HOLDOUT_LABEL_NONE
    else:
        label = LABEL_POSITIVE if ok else LABEL_NONE
    return {"label": label, "tests": tests, "random_threshold": thr,
            "arm_total_return": float(arm_total_return), "cash_only_total_return": float(cash_total_return)}


def max_drawdown(equity: np.ndarray) -> float:
    eq = np.asarray(equity, float)
    peak = np.maximum.accumulate(eq)
    return float(((eq - peak) / peak).min()) if len(eq) else 0.0


def profit_factor(pnls) -> float:
    pnls = np.asarray(list(pnls), float)
    gain, loss = pnls[pnls > 0].sum(), -pnls[pnls < 0].sum()
    return float(gain / loss) if loss > 0 else (np.inf if gain > 0 else np.nan)


def _months(dates):
    keys, out = [], defaultdict(list)
    for i, d in enumerate(dates):
        k = (d.year, d.month)
        if k not in out:
            keys.append(k)
        out[k].append(i)
    return keys, out


def block_bootstrap(dates, daily_returns, trades=None, block_months: int = 3, n_boot: int = 10_000,
                    seed: int = BOOTSTRAP_SEED):
    """Moving-block bootstrap over calendar months: blocks of `block_months` consecutive months, start month drawn
    at random (circular), until as many months as the sample. Returns and drawdown come from daily
    mark-to-market returns; trades travel with the month they close in. Returns 2.5/50/97.5 percentiles."""
    rng = np.random.default_rng(seed)
    r = np.asarray(daily_returns, float)
    keys, idx = _months(dates)
    m = len(keys)
    tmonth = defaultdict(list)
    for t in trades or []:
        tmonth[(t["exit_date"].year, t["exit_date"].month)].append(t["pnl"])
    ann, mdd, pf = [], [], []
    for _ in range(n_boot):
        picked = []
        while len(picked) < m:
            st = int(rng.integers(m))
            picked.extend(keys[(st + j) % m] for j in range(block_months))
        picked = picked[:m]
        rr = np.concatenate([r[idx[k]] for k in picked])
        eq = np.cumprod(1.0 + rr)
        yrs = len(rr) / 252.0
        ann.append(eq[-1] ** (1.0 / yrs) - 1.0 if yrs > 0 else np.nan)
        mdd.append(max_drawdown(np.concatenate([[1.0], eq])))
        if trades is not None:
            pf.append(profit_factor([p for k in picked for p in tmonth.get(k, [])]))
    def q(a):
        a = np.asarray(a, float)
        if a.size == 0 or np.all(np.isnan(a)):
            return (float("nan"),) * 3
        return tuple(float(x) for x in np.nanpercentile(a, [2.5, 50, 97.5]))
    out = {"annual_return": q(ann), "max_drawdown": q(mdd)}
    if trades is not None:
        out["profit_factor"] = q([x for x in pf if np.isfinite(x)])
    return out


def random_entry_schedule(trades: list, calendars: dict, seed: int) -> dict:
    """Same number of entries per ETF and year (per book) as the arm, random date (within that ETF's tradable days of
    that year) and random side; exits, adds, stops, sizing and costs stay the engine's. Returns {(book, sym, date): +1/-1}."""
    rng = np.random.default_rng(seed)
    count = defaultdict(int)
    seen = set()
    for t in trades:
        # count positions, not units
        if t["pos_id"] in seen:
            continue
        seen.add(t["pos_id"])
        count[(t.get("system"), t["symbol"], t["pos_entry_date"].year)] += 1
    sched = {}
    for (book, sym, yr), k in sorted(count.items(), key=lambda x: (str(x[0][0]), x[0][1], x[0][2])):
        days = [d for d in calendars[sym] if d.year == yr]
        if not days:
            continue
        pick = rng.choice(len(days), size=min(k, len(days)), replace=False)
        for j in sorted(pick):
            sched[(book, sym, days[j])] = int(rng.choice([1, -1]))
    return sched
