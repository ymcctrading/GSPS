-- A SELECT-only role for the nightly read-only review of the paper option test.
-- The review runs every query inside START TRANSACTION READ ONLY and assumes this
-- role with SET LOCAL ROLE, so a write fails twice: 25006 (read-only transaction)
-- and 42501 (permission denied). The role cannot log in and has no password.
--
-- It can read only the named columns of three tables, and nothing else:
--   paper_mirror_events, daily_scans, coarse_gate_telemetry.
-- All three have row level security on (0001, 0019, 0154), so each gets one
-- SELECT policy for this role. No INSERT, UPDATE or DELETE policy is added.
--
-- Rollback:
--   drop policy if exists night_review_ro_select on public.paper_mirror_events;
--   drop policy if exists night_review_ro_select on public.daily_scans;
--   drop policy if exists night_review_ro_select on public.coarse_gate_telemetry;
--   revoke all on public.paper_mirror_events, public.daily_scans, public.coarse_gate_telemetry from night_review_ro;
--   revoke usage on schema public from night_review_ro;
--   drop role if exists night_review_ro;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'night_review_ro') then
    create role night_review_ro;
  end if;
end
$$;
-- Restated every time, so a role that already existed carries exactly these attributes.
alter role night_review_ro nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password null;

-- The session that runs the review (postgres) may SET ROLE to it, and does not inherit its rights
-- (Postgres 16+ membership options; stated explicitly, not left to defaults).
grant night_review_ro to postgres with inherit false, set true;

grant usage on schema public to night_review_ro;

grant select (mode, id, created_at, action, status, position_id, note)
  on public.paper_mirror_events to night_review_ro;
grant select (scan_date, output_state, created_at, updated_at)
  on public.daily_scans to night_review_ro;
grant select (scan_date, shortlisted, cleared_reversion, cleared_continuation, updated_at)
  on public.coarse_gate_telemetry to night_review_ro;

drop policy if exists night_review_ro_select on public.paper_mirror_events;
create policy night_review_ro_select on public.paper_mirror_events for select to night_review_ro using (true);
drop policy if exists night_review_ro_select on public.daily_scans;
create policy night_review_ro_select on public.daily_scans for select to night_review_ro using (true);
drop policy if exists night_review_ro_select on public.coarse_gate_telemetry;
create policy night_review_ro_select on public.coarse_gate_telemetry for select to night_review_ro using (true);
