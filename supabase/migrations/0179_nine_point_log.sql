-- GSPS: the log of the nine-point score that runs beside today's (owner,
-- 2026-12-29: "what you put is what we'll go with for now"). One row a buy
-- setup a session, whatever it scores: its plan and gates when scanned
-- (lib/scoring/nine/record.ts), its points before the open (fill.ts), and what
-- became of it after the close (results.ts). Read by nothing a member sees and
-- by no plan, alert or order.
--
-- About 300 to 400 rows a session (buys in universe_sweep, 2026-12-22 to 29).
--
-- DEPLOY ORDER: apply before the code that writes it goes live.
--
-- Rollback:
--   drop table public.nine_point_log;

create table if not exists public.nine_point_log (
  session_date date not null,
  symbol text not null,
  phase text not null check (phase in ('pre_open', 'intraday')),
  source text not null,
  scanned_at timestamptz not null,
  -- The plan as scanned.
  entry numeric not null,
  stop_loss numeric not null,
  take_profit_1 numeric not null,
  master_profit numeric,
  price_at_scan numeric,
  day_range numeric,
  reach text check (reach in ('quarter', 'half', 'beyond')),
  level_price numeric not null,
  level_since timestamptz,
  level_crossed boolean not null,
  -- The gates.
  indication_shown boolean not null,
  tp1_beyond_risk boolean not null,
  holds text[] not null default '{}',
  -- Today's score of the same setup, read the same way later.
  current_score numeric,
  current_state text,
  -- Off the list before the open.
  withdrawn_at timestamptz,
  -- The nine points. Counted only when scored_at is at or after scanned_at.
  points jsonb,
  score smallint check (score between 0 and 9),
  verdict text check (verdict in ('Execute', 'Resting', 'Watch', 'Reject')),
  scored_at timestamptz,
  -- The session's result: the reading with the raised stop from half the range.
  fill_price numeric,
  filled_at timestamptz,
  result text check (result in ('tp1', 'working_towards', 'raised_stop_profit', 'not_true', 'not_filled', 'no_data')),
  outcomes jsonb,
  evaluated_at timestamptz,
  checked_at timestamptz,
  primary key (session_date, symbol, phase)
);

create index if not exists nine_point_log_due on public.nine_point_log (session_date) where evaluated_at is null;

alter table public.nine_point_log enable row level security;
revoke all on public.nine_point_log from anon, authenticated;
comment on table public.nine_point_log is 'Service role only. Forward-test log; not for display.';
