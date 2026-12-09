-- The one-minute watch on the live account's option loss caps (owner,
-- 2026-12-09). The route does nothing when no cap exists. 13-21 UTC covers the
-- regular session in both standard and daylight time.
select cron.schedule('gsps-live-guard', '* 13-21 * * 1-5', $$select gsps_ops.call_endpoint('/api/automation/live-guard')$$);
