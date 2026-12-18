"""Report pieces preregistered in PREREG v1 (draft): P&L decomposition, scale-free metrics, risk-matched and
cash-only baselines. Pure functions; they read engine output only.
"""
from __future__ import annotations

import numpy as np

from .stats import max_drawdown


def decompose(eng) -> dict:
    """Equity change = trading P&L (fills, slippage, open marks) + dividends + cash interest + margin interest + borrow."""
    start = eng.cfg.start_equity
    end = eng.daily[-1]["equity"] if eng.daily else start
    f = eng.fin_totals
    trading = end - start - f["dividends"] - f["cash"] - f["margin"] - f["borrow"]
    long_closed = sum(t["pnl"] for t in eng.trades if t["dir"] > 0)
    short_closed = sum(t["pnl"] for t in eng.trades if t["dir"] < 0)
    return {"start": start, "end": end, "trading_pnl": trading, "dividends": f["dividends"],
            "cash_interest": f["cash"], "margin_interest": f["margin"], "borrow": f["borrow"],
            "closed_long_pnl": long_closed, "closed_short_pnl": short_closed,
            "open_mark_pnl": trading - long_closed - short_closed}


def cagr(dates, equity) -> float:
    eq = np.asarray(equity, float)
    yrs = (dates[-1] - dates[0]).days / 365.25
    return float((eq[-1] / eq[0]) ** (1 / yrs) - 1) if yrs > 0 and eq[0] > 0 else float("nan")


def return_over_maxdd(dates, equity) -> float:
    """Scale-free: annual return / |max drawdown| (MAR)."""
    dd = max_drawdown(equity)
    return cagr(dates, equity) / abs(dd) if dd < 0 else float("inf")


def avg_gross_exposure(eng) -> float:
    """Mean of daily gross market value / equity over the run."""
    return float(np.mean([r["gross"] / r["equity"] for r in eng.daily if r["equity"] > 0]))


def scaled_buy_and_hold(dates, ew_returns, g, cash_yield_daily, margin_rate_daily) -> np.ndarray:
    """Equal-weight buy-and-hold scaled to gross exposure g: g of equity in the basket, the rest earning the cash
    yield (g < 1) or borrowed at the margin rate (g > 1). Daily rebalanced. Returns the equity path from 1.0."""
    r = np.asarray(ew_returns, float)
    c = np.asarray(cash_yield_daily, float)
    m = np.asarray(margin_rate_daily, float)
    fin = np.where(g <= 1.0, (1.0 - g) * c, -(g - 1.0) * m)
    return np.concatenate([[1.0], np.cumprod(1.0 + g * r + fin)])
