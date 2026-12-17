"""Volatility (N) and channel levels. ref: SRC-047 R1, R3, R4, R7."""
from __future__ import annotations

import numpy as np


def true_range(high: np.ndarray, low: np.ndarray, close: np.ndarray) -> np.ndarray:
    """max(H-L, H-prevC, prevC-L); the first bar (no previous close) uses H-L."""
    high = np.asarray(high, float)
    low = np.asarray(low, float)
    close = np.asarray(close, float)
    tr = high - low
    if len(tr) > 1:
        pc = close[:-1]
        tr[1:] = np.maximum.reduce([high[1:] - low[1:], high[1:] - pc, pc - low[1:]])
    return tr


def n_series(tr: np.ndarray, seed_len: int = 20) -> np.ndarray:
    """N[i] for each bar; NaN before the seed bar.

    N[seed_len-1] = mean(TR[0:seed_len]); afterwards N = (19*N_prev + TR)/20.
    """
    tr = np.asarray(tr, float)
    n = np.full(len(tr), np.nan)
    if len(tr) < seed_len:
        return n
    n[seed_len - 1] = tr[:seed_len].mean()
    for i in range(seed_len, len(tr)):
        n[i] = (19.0 * n[i - 1] + tr[i]) / 20.0
    return n


def prior_high(high: np.ndarray, length: int) -> np.ndarray:
    """Highest high of the `length` bars BEFORE bar i (today excluded). NaN until available."""
    high = np.asarray(high, float)
    out = np.full(len(high), np.nan)
    for i in range(length, len(high)):
        out[i] = high[i - length:i].max()
    return out


def prior_low(low: np.ndarray, length: int) -> np.ndarray:
    low = np.asarray(low, float)
    out = np.full(len(low), np.nan)
    for i in range(length, len(low)):
        out[i] = low[i - length:i].min()
    return out


def strength(close: np.ndarray, n: np.ndarray, lookback: int = 63) -> np.ndarray:
    """(close - close `lookback` bars ago) / current N. ref: SRC-047 R8 (PLAN 3.6)."""
    close = np.asarray(close, float)
    out = np.full(len(close), np.nan)
    for i in range(lookback, len(close)):
        if n[i] and np.isfinite(n[i]) and n[i] > 0:
            out[i] = (close[i] - close[i - lookback]) / n[i]
    return out


def unit_shares(notional_equity: float, n: float, risk_frac: float = 0.01) -> int:
    """floor(risk_frac * notional / N) shares; 0 when N is missing or not positive. ref: SRC-047 R2."""
    if not np.isfinite(n) or n <= 0 or notional_equity <= 0:
        return 0
    return int(np.floor(risk_frac * notional_equity / n + 1e-9))
