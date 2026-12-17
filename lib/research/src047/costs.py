"""Preregistered cost and financing model (PLAN v5 section 4). Engineering choices, labelled as such."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class CostModel:
    slip_cents: float = 0.01      # per share, per side, every fill
    slip_bps: float = 2.0         # of price, per side, every fill
    commission: float = 0.0       # per trade
    borrow_rate: float = 0.005    # a year on short market value (UNMEASURED flag)
    margin_spread: float = 0.015  # over ^IRX on the debit
    cash_spread: float = 0.005    # under ^IRX on idle cash, floored at 0
    day_basis: float = 360.0
    enabled: bool = True

    def slipped(self, price: float, side: int) -> float:
        """Fill after slippage. side=+1 buying, -1 selling (always adverse)."""
        if not self.enabled:
            return price
        return price + side * (self.slip_cents + price * self.slip_bps / 1e4)

    def financing(self, equity: float, long_mv: float, short_mv: float, irx_pct: float, days: int) -> dict:
        """Interest for `days` calendar days at the PRIOR day's ^IRX (percent a year)."""
        if not self.enabled or days <= 0:
            return {"margin": 0.0, "cash": 0.0, "borrow": 0.0}
        y = irx_pct / 100.0
        debit = max(0.0, long_mv - equity)
        credit = max(0.0, equity - long_mv)
        f = days / self.day_basis
        return {
            "margin": -debit * (y + self.margin_spread) * f,
            "cash": credit * max(0.0, y - self.cash_spread) * f,
            "borrow": -short_mv * self.borrow_rate * f,
        }
