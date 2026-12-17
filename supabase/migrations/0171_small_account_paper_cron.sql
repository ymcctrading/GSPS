-- EXP-OPT SA1, the owner's small-account SPY option paper test (2026-12-17).
-- One pass each minute on weekdays during the UTC hours 13-20: 9:00 AM-4:59 PM EDT and 8:00 AM-3:59 PM EST,
-- which hold every action (10:00 AM-3:30 PM ET, and closes re-sent until 3:59 PM). The route and the runner
-- skip every pass outside the session. Paper only; the runner does nothing
-- until its pre-registration hash is in code.
--
-- Rollback:
--   select cron.unschedule('gsps-small-account-paper');
select cron.schedule('gsps-small-account-paper', '* 13-20 * * 1-5', $$select gsps_ops.call_endpoint('/api/automation/small-account-paper')$$);
