# EXP-002: the long-only core against shuffled price paths (pre-registered)

Internal. Frozen 2026-12-07, before any permuted path was scored. Edits after
the run are not allowed; a revised idea gets a new number.

## Hypothesis

The bare core strategy's long side (`lib/backtest/replayCore.ts`,
`shorts: false`) earns a mean R a campaign that shuffled price paths with the
same gaps and candle shapes do not.

## What this is, and is not

A test against chance on **development data** (2020-11 to 2026-10 was read
many times, see EXP-001). It is not a holdout and cannot move a verdict on
its own. Its only claim: could this result come from the price statistics
alone, with the order destroyed? Survivorship is disclosed: the sample is
today's large caps.

## Data and sample (fixed here)

- Alpaca daily bars, split-adjusted, IEX feed, fetched through the proxy; the
  script writes each series' SHA-256 to the output.
- Symbols (30, fixed, chosen for liquidity before any run): AAPL MSFT NVDA AMZN
  GOOGL META JPM XOM JNJ PG HD KO PEP WMT COST BAC CVX MRK ABBV LLY UNH V MA
  ORCL CSCO ADBE CRM MCD DIS CAT HON.
- Warm-up from 2019-01-01; campaigns opened 2020-11-02 to 2026-10-29 are scored.
- Not point-in-time: no `inUniverse` filter (disclosed).

## Test

`scripts/permutation-run.mjs`: `replayCore` on the real bars, then on N
permuted paths (`lib/backtest/barPermutation.ts`, gaps and candle shapes
shuffled separately, each symbol on its own seeded path), $0.02 a share cost,
defaults otherwise (pyramid on, weekly-swing trail). Nothing is tuned.

## Primary metric and threshold (set before the run)

Score = pooled mean R a **long** campaign over the 30 symbols. p = (1 + paths
at or above the real score) / (1 + N), N = 200.

- **PASS:** p < 1% (at most 1 of 200 paths at or above the real score) and the
  real pooled long campaigns number at least 300.
- **FAIL:** p >= 5%.
- **INCONCLUSIVE:** otherwise, or fewer than 300 campaigns, or fewer than 24
  of 30 symbols fetched.

Secondary, reported and not decisive: all-sides mean R, short side alone, the
permuted distribution's 5th, 50th and 95th percentiles.

## Trials counted

One configuration, read once. Registry trials before this: 80 (EXP-001: 105).
