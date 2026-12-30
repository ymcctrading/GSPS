/**
 * The 19 markets of the private futures practice accounts, and the limits on
 * how much may be held in them. ref: SRC-047, approved table of 2026-12-30
 * (rows R-01, R-02, R-10, D-07, D-08).
 *
 * Contract sizes and ticks are the exchanges' figures. SR3 trades in 0.005,
 * and in 0.0025 within four months of its end: that tick goes on the contract
 * month itself (`ContractMonth.tick`).
 */

export interface FuturesMarketSpec {
  symbol: string;
  /** Dollars for a move of 1.00 in the quoted price, one contract. */
  dollarsPerPoint: number;
  /** Smallest price step. */
  tick: number;
  /** Markets sharing this name are closely related. */
  closeGroup: string;
  /** Markets sharing this name are loosely related. */
  looseGroup: string;
}

function market(
  symbol: string,
  dollarsPerPoint: number,
  tick: number,
  closeGroup = symbol,
  looseGroup = symbol,
): FuturesMarketSpec {
  return { symbol, dollarsPerPoint, tick, closeGroup, looseGroup };
}

export const FUTURES_MARKETS: readonly FuturesMarketSpec[] = [
  // Rates
  market("ZB", 1000, 1 / 32, "rates"),
  market("ZN", 1000, 1 / 64, "rates"),
  market("SR3", 2500, 0.005),
  // Currencies
  market("6E", 125_000, 0.00005, "eurchf"),
  market("6S", 125_000, 0.00005, "eurchf"),
  market("6B", 62_500, 0.0001),
  market("6J", 12_500_000, 0.0000005),
  market("6C", 100_000, 0.00005),
  // Stock index
  market("ES", 50, 0.25),
  // Metals
  market("GC", 100, 0.1, "precious", "metals"),
  market("SI", 5000, 0.005, "precious", "metals"),
  market("HG", 25_000, 0.0005, "HG", "metals"),
  // Energy
  market("CL", 1000, 0.01, "energy"),
  market("HO", 42_000, 0.0001, "energy"),
  market("RB", 42_000, 0.0001, "energy"),
  // Softs
  market("KC", 375, 0.05),
  market("CC", 10, 1),
  market("SB", 1120, 0.01),
  market("CT", 500, 0.01),
];

/** Most units held at once, counted for longs and shorts apart (R-10, R-11). */
export const UNIT_LIMITS = { market: 4, close: 6, loose: 10, direction: 12 } as const;
