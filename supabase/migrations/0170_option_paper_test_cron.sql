-- EXP-OPT v2, the owner's paper-only option test (2026-12-11). One pass about
-- every 30 minutes on weekdays, at :15 and :45 past the UTC hours 13-21 (8:15 AM
-- to 4:45 PM EST; 9:15 AM to 5:45 PM EDT). The route and the runner skip every
-- pass outside 9:30 AM-4:00 PM New York time, so the UTC hours only need to
-- cover the session in both EST and EDT. The runner does nothing until its
-- pre-registration hash is frozen in code.
--
-- Rollback:
--   select cron.unschedule('gsps-option-paper-test');
select cron.schedule('gsps-option-paper-test', '15,45 13-21 * * 1-5', $$select gsps_ops.call_endpoint('/api/automation/option-paper-test')$$);
