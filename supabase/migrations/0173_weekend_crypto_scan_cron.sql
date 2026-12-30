-- The weekend crypto scan (2026-12-25; ROADMAP Q2 "Crypto scanner").
--
-- Crypto trades all weekend and the market scan runs on weekdays. Every four
-- hours (an engineering choice) this scores the crypto pairs alone and
-- republishes the lists with the stock plans carried over untouched
-- (lib/scan/weekendCrypto.ts).
--
-- Times are UTC, and the New York weekend runs from 04:00 or 05:00 UTC on
-- Saturday to 04:00 or 05:00 UTC on Monday, so the job also ticks early on
-- Monday; the route itself skips any tick that is not a New York weekend.
-- The Saturday 00:05 tick is Friday evening there and is left out here.
--
-- Load: 12 or 13 calls a week, plus the fan-out each one queues (0158). No
-- GitHub Actions minutes. The fan-out's 15-minute safety net stays on its
-- weekday hours: the insert trigger serves these jobs, and a job it misses is
-- made up by the next run.
--
-- Rollback:
--   select cron.unschedule('gsps-weekend-crypto-scan-sat');
--   select cron.unschedule('gsps-weekend-crypto-scan-sun');
--   select cron.unschedule('gsps-weekend-crypto-scan-mon');
select cron.schedule('gsps-weekend-crypto-scan-sat', '5 4-20/4 * * 6', $$select gsps_ops.call_endpoint('/api/market-scan?universe=crypto', 300000)$$);
select cron.schedule('gsps-weekend-crypto-scan-sun', '5 */4 * * 0',    $$select gsps_ops.call_endpoint('/api/market-scan?universe=crypto', 300000)$$);
select cron.schedule('gsps-weekend-crypto-scan-mon', '5 0,4 * * 1',    $$select gsps_ops.call_endpoint('/api/market-scan?universe=crypto', 300000)$$);
