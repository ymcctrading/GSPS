-- GSPS: the raised stop on paper stock buys (owner, 2026-12-28).
--
-- profit_lock: {"start": the tier's share of the average true range,
--   "atr": the 14-session average true range before the fill, in dollars},
--   read once for the fill (lib/trade/profit-lock.ts). Null on shorts, coins,
--   live rows and until it has been read.
-- stop_without_lock: the stop today's other rules hold, kept only while the
--   raised stop is tighter. The live copy reads this one, so the live account
--   never takes the raised stop. Null: applied_stop is today's stop.
--
-- Additive and nullable. DEPLOY ORDER: apply before the code that writes it.
-- The every-minute schedule is 0178, applied after the deploy.
--
-- Rollback:
--   alter table public.protocol_exits drop column profit_lock, drop column stop_without_lock;

alter table public.protocol_exits
  add column if not exists profit_lock jsonb,
  add column if not exists stop_without_lock numeric;
