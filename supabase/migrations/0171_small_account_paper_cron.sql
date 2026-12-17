-- EXP-OPT SA1, the owner's small-account SPY option paper test (2026-12-17).
-- One pass each minute on weekdays during the UTC hours 14-21, which cover
-- 9:30 AM-4:00 PM New York time in both EST and EDT. The route and the runner
-- skip every pass outside the session. Paper only; the runner does nothing
-- until its pre-registration hash is in code.
--
-- Rollback:
--   select cron.unschedule('gsps-small-account-paper');
select cron.schedule('gsps-small-account-paper', '* 14-21 * * 1-5', $$select gsps_ops.call_endpoint('/api/automation/small-account-paper')$$);
