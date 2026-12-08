-- GSPS — 0158: the scan fan-out runs when a scan queues work, not on a blind timer (2026-12-08)
--
-- Owner's ask (2026-12-08): all three options, favouring "the scan triggers it"
-- and "skip hours with no scans".
--
-- Measured before (gsps_ops.endpoint_calls, 2026-12-07, ET): gsps-scan-fanout
-- and gsps-scan-fanout-evening (0143) called /api/scan-fanout every 5 minutes,
-- 158 calls in the day. About 46 found work. Every hour from 5 AM to 5 PM ET
-- had 12 calls; 5 AM and 5 PM had no job to serve at all. Each of the day's 24
-- jobs needed two calls (12 of 24 members fit in one call's 35 s budget,
-- WORKER_START_DEADLINE_MS), and the second waited up to 5 minutes for the
-- next tick. The 16:00 ET job took four calls because three timed out at 60 s.
--
-- What it does:
--   1. On demand (option 3). An insert into scan_fanout_jobs (enqueueFanOut,
--      lib/entitlements/fanout-queue.ts) requests /api/scan-fanout at once.
--      pg_net sends the request only after the inserting transaction commits,
--      so the call always finds the job. Members are served seconds after the
--      scan, not up to 5 minutes later.
--   2. Chained. When a call releases a job with members still to serve
--      (runFanOutQueue sets claimed_until back to null without completing it),
--      the release requests the next call at once. At most CHAIN_LIMIT (6)
--      chained calls per job, so a job that keeps failing (members not listed,
--      progress not read) cannot loop; the timer serves it after that.
--   3. Safety net (options 1 and 2). gsps-scan-fanout-safety-net runs every 15
--      minutes, only in the hours a scan can queue work, at :10 :25 :40 :55,
--      which is 7 to 10 minutes after each scan time (:00 :03 :18 :30 :48).
--      It calls the app only when a live job (under JOB_MAX_AGE_MS, 60 min)
--      is open and nobody holds it, so a tick with nothing to do costs one
--      indexed query in the database and no call. It replaces both 5-minute
--      jobs.
--   4. Clean fallback. Requests made from the triggers are wrapped: if
--      queueing the request fails, the insert or release still commits and the
--      job stays open for the next tick. If the request is sent and the app
--      never answers, the job is still open and unclaimed, so the next tick
--      calls. Nothing is lost that the 60-minute job life does not already
--      bound.
--
-- Scan hours (UTC, from cron.job on 2026-12-08): morning preparation 10:30 and
-- 11:30 (the route keeps the one at 6:30 AM ET), premarket 12:30, full market
-- 13:00-21:30 every 30 min, confirmation 13:18/14:18, first 90 min
-- 13:48/14:48, midday 15:03/16:03, afternoon 18:03/19:03, evening 00:00
-- Tue-Sat. A job lives 60 minutes, so the last day job (21:30) is covered by
-- the 21:40 and 21:55 ticks. Hour 10 UTC has no scan in winter (5 AM ET) but
-- has the 6:30 AM EDT one in summer; its ticks make no call when nothing is
-- open. Hour 22 UTC (5 PM ET in winter) is dropped.
--
-- Calls use the two-argument call_endpoint (0153) with 120 s: on Render a
-- fan-out call runs past 60 s (three timed out on 2026-12-07 at 16:05-16:15
-- ET while still serving), and the log should show the answer.
--
-- Estimate: about 2 calls per job (24 jobs on a weekday, about 50 calls), and
-- safety-net calls only after a failure: about 158 down to about 50, a cut of
-- about 70%. Measured after a day live in the PR.
--
-- Three-question mandate: delivery plumbing, no Gann technique. The shape is a
-- returning wheel (Rhythm): each call re-reads what is left, so a failed or
-- missed call is made up by the next one. Cause and Effect: the call now
-- follows its cause (a queued job) instead of the clock. CHAIN_LIMIT, the
-- 15-minute tick and 120 s are engineering choices, not sourced figures.
--
-- Rollback (back to 0143's timer):
--   select cron.unschedule('gsps-scan-fanout-safety-net');
--   select cron.unschedule('gsps-scan-fanout-safety-net-evening');
--   drop trigger if exists scan_fanout_jobs_request_on_insert on public.scan_fanout_jobs;
--   drop trigger if exists scan_fanout_jobs_request_on_release on public.scan_fanout_jobs;
--   select cron.schedule('gsps-scan-fanout',         '*/5 10-22 * * 1-5', $$select gsps_ops.call_endpoint('/api/scan-fanout')$$);
--   select cron.schedule('gsps-scan-fanout-evening', '*/5 0-2 * * 2-6',   $$select gsps_ops.call_endpoint('/api/scan-fanout')$$);

alter table public.scan_fanout_jobs
  add column if not exists chain_calls integer not null default 0;

comment on column public.scan_fanout_jobs.chain_calls is
  'Calls to /api/scan-fanout requested when a call released this job unfinished (0158); capped at 6.';

-- Requests one fan-out call. Never raises: a failure leaves the job for the safety net.
create or replace function gsps_ops.request_scan_fanout()
 returns bigint
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
begin
  return gsps_ops.call_endpoint('/api/scan-fanout', 120000);
exception when others then
  raise warning 'gsps_ops.request_scan_fanout: % (the safety-net tick will serve the job)', sqlerrm;
  -- The failed call's own log row rolled back with it; record why, so endpoint_failures shows it.
  begin
    insert into gsps_ops.endpoint_calls (path, timeout_ms, not_called, swept_at)
    values ('/api/scan-fanout', 120000, left('request failed: ' || sqlerrm, 200), now());
  exception when others then
    null;
  end;
  return null;
end;
$function$;

revoke all on function gsps_ops.request_scan_fanout() from public, anon, authenticated, service_role;

-- The safety-net tick: calls only when a live job is open and nobody holds it.
create or replace function gsps_ops.scan_fanout_safety_net()
 returns bigint
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
begin
  if not exists (
    select 1 from public.scan_fanout_jobs
     where completed_at is null
       and created_at > now() - interval '60 minutes'
       and (claimed_until is null or claimed_until < now())
  ) then
    return null;
  end if;
  return gsps_ops.request_scan_fanout();
end;
$function$;

revoke all on function gsps_ops.scan_fanout_safety_net() from public, anon, authenticated, service_role;

create or replace function gsps_ops.scan_fanout_job_inserted()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
begin
  perform gsps_ops.request_scan_fanout();
  return null;
end;
$function$;

create or replace function gsps_ops.scan_fanout_job_released()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
begin
  if new.chain_calls < 6 then
    new.chain_calls := new.chain_calls + 1;
    perform gsps_ops.request_scan_fanout();
  end if;
  return new;
end;
$function$;

revoke all on function gsps_ops.scan_fanout_job_inserted() from public, anon, authenticated, service_role;
revoke all on function gsps_ops.scan_fanout_job_released() from public, anon, authenticated, service_role;

drop trigger if exists scan_fanout_jobs_request_on_insert on public.scan_fanout_jobs;
create trigger scan_fanout_jobs_request_on_insert
  after insert on public.scan_fanout_jobs
  for each row execute function gsps_ops.scan_fanout_job_inserted();

-- A release: a call let go of the job (claimed_until back to null) without completing it.
drop trigger if exists scan_fanout_jobs_request_on_release on public.scan_fanout_jobs;
create trigger scan_fanout_jobs_request_on_release
  before update on public.scan_fanout_jobs
  for each row
  when (old.claimed_until is not null and new.claimed_until is null and new.completed_at is null)
  execute function gsps_ops.scan_fanout_job_released();

-- The two 5-minute timers go; the safety net takes their place. Unscheduled by
-- id first so no old copy keeps running (as 0157 does).
do $$
declare
  j record;
begin
  for j in
    select jobid from cron.job
    where jobname in ('gsps-scan-fanout', 'gsps-scan-fanout-evening',
                      'gsps-scan-fanout-safety-net', 'gsps-scan-fanout-safety-net-evening')
  loop
    perform cron.unschedule(j.jobid);
  end loop;
end
$$;

select cron.schedule('gsps-scan-fanout-safety-net',         '10,25,40,55 10-21 * * 1-5', $$select gsps_ops.scan_fanout_safety_net()$$);
select cron.schedule('gsps-scan-fanout-safety-net-evening', '10,25,40,55 0 * * 2-6',     $$select gsps_ops.scan_fanout_safety_net()$$);
