-- Stop a slow market scan or portfolio manager run from holding up the
-- every-minute calls (owner, 2026-12-28, decision card "Shorten the queue's
-- wait to 15 s"). Undoes the 300,000 ms wait of 0157.
--
-- pg_net (0.20.3 in production) sends queued calls in batches, and a batch
-- ends only when its slowest call has answered or timed out. With a 300 s
-- wait, one stuck scan held every later call: on 2026-12-28 the 15:30 ET scan
-- got no answer, and the live guard's 15:31 to 15:35 calls were all sent at
-- 15:35:01.
--
-- The run does not need the caller to wait. Tested in production on
-- 2026-12-28: the 16:30 ET scan's call stopped waiting at 15 s, and the scan
-- finished and saved its rows at 16:30:47 ET. The 16:39 ET manager run also
-- kept reading and writing the database after its call stopped waiting.
--
-- What this costs: a run longer than 15 s is logged in gsps_ops.endpoint_calls
-- as timed out, and gsps_ops.endpoint_failures lists it, although it may have
-- worked. Judge these two routes by the rows they write: for the market scan,
--   select finished_at from public.scan_executions
--    where source = 'scheduled_full_universe_scan' order by finished_at desc;
--
-- 15,000 ms is an engineering choice. Schedules are unchanged (UTC). The
-- weekend crypto scans (0173) keep 300,000 ms: no every-minute job runs then.
--
-- ALREADY APPLIED to production by cron.alter_job on 2026-12-28 (the full scan
-- at 16:22 ET, the other three just before 16:39 ET). Running this file again gives the
-- same result.
--
-- Revert: re-run 0157.

do $$
declare
  j record;
begin
  for j in
    select jobid from cron.job
    where jobname in ('gsps-premarket-scan', 'gsps-full-market-scan', 'gsps-evening-market-scan', 'gsps-portfolio-manager')
  loop
    perform cron.unschedule(j.jobid);
  end loop;
end
$$;

select cron.schedule('gsps-premarket-scan',      '30 12 * * 1-5',      $$select gsps_ops.call_endpoint('/api/market-scan', 15000)$$);
select cron.schedule('gsps-full-market-scan',    '0,30 13-21 * * 1-5', $$select gsps_ops.call_endpoint('/api/market-scan', 15000)$$);
select cron.schedule('gsps-evening-market-scan', '0 0 * * 2-6',        $$select gsps_ops.call_endpoint('/api/market-scan', 15000)$$);
select cron.schedule('gsps-portfolio-manager',   '9,39 13-21 * * 1-5', $$select gsps_ops.call_endpoint('/api/automation/portfolio-manager/run', 15000)$$);
