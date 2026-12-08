/**
 * The pattern-day-trader rule (3 day trades in 5 sessions under $25,000) was
 * retired by FINRA effective 2026-06-04; Alpaca moved to intraday-margin
 * rules the same day and is deprecating the `daytrade_count` account field,
 * so a count that is absent must not read as "none free" (owner session,
 * 2026-12-07). One switch for every surface that used to count day trades:
 * the live stock mirror, the momentum rules and the options plan. Set it back
 * to true only if the broker is shown to enforce a count again. A same-day
 * sell the broker still refuses is reported by the broker, never assumed.
 */
export const DAY_TRADE_LIMIT_ACTIVE = false;
