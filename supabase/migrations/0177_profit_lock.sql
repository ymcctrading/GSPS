-- GSPS: the raised stop on paper stock buys (owner, 2026-12-28).
--
-- profit_lock: {"start": the tier's share of the average true range,
--   "atr": the 14-session average true range before the fill, in dollars,
--   "since": only on a trade already open and faded when the rule began,
--   "closed": true once the raised stop closed the trade},
--   read once for the fill (lib/trade/profit-lock.ts). Null on shorts, coins,
--   live rows and until it has been read.
-- stop_without_lock: the stop today's other rules hold, kept only while the
--   raised stop is tighter. The live copy reads this one, so the live account
--   never takes the raised stop. Null: applied_stop is today's stop.
--
-- Additive and nullable. DEPLOY ORDER: apply before the code that writes it.
-- The every-minute schedule is 0178, applied after the deploy.
--
-- Rollback, in this order. The first line comes BEFORE any rollback of the
-- code: the older code copies applied_stop to the live account.
--   select cron.unschedule('gsps-paper-stops');
--   update public.protocol_exits set applied_stop = stop_without_lock, stop_without_lock = null,
--       applied_stop_reason = case when stop_without_lock = stop_loss then 'protocol' else applied_stop_reason end
--     where stop_without_lock is not null and status = 'working';
--   (run the update again once the older code is live, then:)
--   alter table public.protocol_exits drop column profit_lock, drop column stop_without_lock;

alter table public.protocol_exits
  add column if not exists profit_lock jsonb,
  add column if not exists stop_without_lock numeric;
