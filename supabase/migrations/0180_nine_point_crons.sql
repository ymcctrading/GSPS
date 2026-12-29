-- The nine-point log's two timers (0179). All times UTC.
--
-- gsps-nine-point-score-night: after the overnight sweep (done by about 05:40)
-- and before the pre-market scan, so the bulk of the scoring runs while the
-- host is quiet. Tuesday to Saturday, as the sweep; Saturday's is Monday's list.
-- gsps-nine-point-score-morning: only the stocks a pre-open scan re-read. The
-- minutes keep clear of the market scan (0, 30), the manager (9, 39) and the
-- intraday scan (6, 21, 36, 51). The route scores nothing from 9:30 AM New York
-- time on, in standard and daylight time.
-- gsps-nine-point-results: after the close and the other evening jobs.
--
-- Each pass takes what the last one left: at most 75 rows scored or 100
-- settled, so an hour covers 900 or 1,200 against the 300 to 400 a night brings.
--
-- DEPLOY ORDER: apply after 0179 and after both routes are live.
--
-- Rollback:
--   select cron.unschedule('gsps-nine-point-score-night');
--   select cron.unschedule('gsps-nine-point-score-morning');
--   select cron.unschedule('gsps-nine-point-results');
select cron.schedule('gsps-nine-point-score-night', '4-59/5 8 * * 2-6', $$select gsps_ops.call_endpoint('/api/nine-point/score')$$);
select cron.schedule('gsps-nine-point-score-morning', '16,24,46,54 12-14 * * 1-5', $$select gsps_ops.call_endpoint('/api/nine-point/score')$$);
select cron.schedule('gsps-nine-point-results', '4-59/5 23 * * 1-5', $$select gsps_ops.call_endpoint('/api/nine-point/results')$$);
