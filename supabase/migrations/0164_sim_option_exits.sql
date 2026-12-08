-- GSPS: the exit watch for option positions the automated trader opens in the
-- simulated paper book (owner, 2026-12-08: the trader should trade options on
-- its own signal). One row per contract: what it was bought against, whether
-- it has been up far enough to arm the break-even sell, and why it closed.
-- Additive: a new table; nothing reads it until the code that writes it ships.
-- DEPLOY ORDER: apply before that code.

create table if not exists public.sim_option_exits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  plan_id uuid,
  symbol text not null,
  underlying text not null,
  option_type text not null check (option_type in ('call', 'put')),
  qty numeric not null check (qty > 0),
  entry_premium numeric not null check (entry_premium > 0),
  -- The stock's levels the contract was bought against (the plan's stop and TP1).
  stock_side text not null check (stock_side in ('long', 'short')),
  stock_stop numeric,
  stock_tp1 numeric,
  take_profit_gain numeric not null,
  armed boolean not null default false,
  -- Bought on today's expiration (a liquid fund, owner 2026-12-08): sold before the close, any weekday.
  same_day boolean not null default false,
  status text not null default 'working' check (status in ('working', 'closed')),
  held_reason text,
  last_checked_at timestamptz,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  close_reason text,
  exit_premium numeric
);

-- One contract per plan: a plan is never bought twice.
create unique index if not exists sim_option_exits_plan_once on public.sim_option_exits (user_id, plan_id) where plan_id is not null;
create index if not exists sim_option_exits_working on public.sim_option_exits (user_id) where status = 'working';

alter table public.sim_option_exits enable row level security;
create policy "own sim option exits" on public.sim_option_exits
  for select using (auth.uid() = user_id);
-- Writes go through the service role only (the manager), never a member's client.
