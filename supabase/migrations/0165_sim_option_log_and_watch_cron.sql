-- GSPS: the daily record of the trader's own options (owner, 2026-12-08), and
-- the exit watch's own five-minute timer.
--
-- sim_option_log: one row per thing that happened (bought, sold) and per
-- reason an entry was held, once a day per symbol and reason, so the record
-- reads "why nothing was bought" without a row every pass. Written by the
-- service role only; the owner reads it through /api/owner/options-record.
--
-- gsps-options-watch: every 5 minutes through the session (14:00 to 21:55 UTC,
-- weekdays; the 30-minute manager pass kept the options exits too coarse for a
-- same-day contract). Calls /api/automation/options-watch. DEPLOY ORDER: after
-- 0164 and after the route is deployed.

create table if not exists public.sim_option_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  kind text not null check (kind in ('bought', 'sold', 'held')),
  symbol text not null,
  note text not null,
  at timestamptz not null default now()
);
create unique index if not exists sim_option_log_once on public.sim_option_log (user_id, day, kind, symbol, note);
create index if not exists sim_option_log_recent on public.sim_option_log (user_id, day desc);
alter table public.sim_option_log enable row level security;
create policy "own sim option log" on public.sim_option_log for select using (auth.uid() = user_id);

select cron.schedule('gsps-options-watch', '*/5 14-21 * * 1-5', $$select gsps_ops.call_endpoint('/api/automation/options-watch')$$);
