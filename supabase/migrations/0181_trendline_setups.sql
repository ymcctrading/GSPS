-- Trendline break setups for members (lib/setups/trendline/).
--
-- trendline_setups: one row a confirmed setup and version ('early' on a closed
-- 5-minute bar, 'close' on the completed day), carried forward by the
-- scheduled passes until it ends. Finished rows are kept, losses included.
-- trendline_watch: what each watched stock needs known for the next session,
-- replaced every night.
--
-- Service role only: RLS is on with no policy. Members read through the server,
-- which decides the version by tier (lib/setups/trendline/read.ts).
--
-- Rollback:
--   drop table if exists public.trendline_setups;
--   drop table if exists public.trendline_watch;

create table if not exists public.trendline_setups (
  id bigint generated always as identity primary key,
  symbol text not null,
  version text not null check (version in ('early', 'close')),
  status text not null check (status in ('waiting', 'open', 'ended')),
  confirm_date date not null,
  confirmed_at timestamptz not null,
  -- open time of the last 5-minute bar applied
  last_bar timestamptz not null,
  -- the last session closed out, and its close: a later split is scaled out by it
  closed_through date not null,
  closed_through_price numeric not null,
  -- the last price read: the close of the last bar applied
  last_price numeric not null,
  ended_on date,
  -- the last session a finished setup used up
  resume_after date,
  state jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (symbol, version, confirm_date)
);

create index if not exists trendline_setups_live_idx on public.trendline_setups (version, status) where status in ('waiting', 'open');
create index if not exists trendline_setups_ended_idx on public.trendline_setups (ended_on desc) where status = 'ended';

create table if not exists public.trendline_watch (
  symbol text primary key,
  basis_date date not null,
  context jsonb not null,
  -- the average running volume by 5-minute slot, for stocks near their line
  usual_volume jsonb
);

alter table public.trendline_setups enable row level security;
alter table public.trendline_watch enable row level security;
revoke all on public.trendline_setups, public.trendline_watch from anon, authenticated;
