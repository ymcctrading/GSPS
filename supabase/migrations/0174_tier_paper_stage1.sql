-- GSPS — 0174: Stage 1 of the four tier paper accounts (owner, 2026-12-23)
--
-- What it adds, for the four accounts marked `profiles.is_demo` only:
--   1. paper_accounts.starting_cash: each account's own starting capital, read
--      wherever the shared $100,000 was assumed. The default keeps every
--      existing account exactly as it is.
--   2. tier_paper_samples, tier_paper_runs, tier_paper_fills,
--      tier_paper_trades, tier_paper_reconciliations, tier_paper_run_alerts:
--      append-only records. A run row is finished once, then closed for good.
--   3. gsps_ops.reconcile_tier_paper(): cash, positions, trade log and exit
--      plans held against each other after the close.
--   4. gsps_ops.check_tier_paper_runs(): a scheduled run that left no finished
--      record is written down and put on the owner's bell.
--   5. gsps_ops.set_practice_starting_cash(): moves an account that has never
--      traded to its own starting capital. NOT called here: it changes
--      existing accounts, so it waits on the owner's word.
--
-- ORDER MATTERS: apply before the code that reads starting_cash is deployed.
-- Applied first, it changes nothing the running app does.
--
-- Load: both checks are SQL inside the database and never call the app host.
-- They run at :23 and :26, clear of the :00, :09, :30 and :39 jobs.
--
-- Returning cycles, not drains: the run check re-reads the whole day on every
-- pass, so a check that was itself missed is made good by the next one.
--
-- Rollback:
--   select cron.unschedule('gsps-tier-paper-run-check');
--   select cron.unschedule('gsps-tier-paper-reconcile');
--   drop function if exists gsps_ops.check_tier_paper_runs(timestamptz);
--   drop function if exists gsps_ops.reconcile_tier_paper(timestamptz);
--   drop function if exists gsps_ops.set_practice_starting_cash(uuid, numeric);
--   drop function if exists gsps_ops.tier_paper_figures(text);
--   drop function if exists gsps_ops.cron_field_values(text, integer, integer);
--   drop table if exists public.tier_paper_run_alerts, public.tier_paper_reconciliations,
--     public.tier_paper_trades, public.tier_paper_fills, public.tier_paper_runs, public.tier_paper_samples;
--   drop function if exists gsps_ops.tier_paper_append_only();
--   drop function if exists gsps_ops.tier_paper_run_finish_once();
--   alter table public.paper_accounts drop column if exists starting_cash;

set lock_timeout = '10s';

alter table public.paper_accounts
  add column if not exists starting_cash numeric not null default 100000 check (starting_cash > 0);

-- One row each time an account's frozen rules change: trades are only ever
-- compared within one rules_hash.
create table if not exists public.tier_paper_samples (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id),
  tier text not null,
  rules_hash text not null,
  rules jsonb not null,
  started_at timestamptz not null default now()
);
create index if not exists tier_paper_samples_user_idx on public.tier_paper_samples (user_id, id desc);

create table if not exists public.tier_paper_runs (
  id bigint generated always as identity primary key,
  user_id uuid references public.profiles(id),
  tier text not null,
  engine text not null check (engine in ('guided', 'portfolio_manager')),
  session_date date not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text check (outcome in ('traded', 'no_trade', 'blocked', 'not_run', 'error')),
  reason text,
  rules_hash text,
  result jsonb
);
create index if not exists tier_paper_runs_tier_started_idx on public.tier_paper_runs (tier, engine, started_at desc);

-- One row per filled paper order, with what was known when it was recorded.
create table if not exists public.tier_paper_fills (
  id bigint generated always as identity primary key,
  order_id uuid not null unique,
  exit_plan_id uuid,
  user_id uuid not null references public.profiles(id),
  tier text not null,
  rules_hash text not null,
  strategy_version text,
  symbol text not null,
  asset_class text not null,
  side text not null,
  qty numeric not null,
  signal_at timestamptz,
  filled_at timestamptz not null,
  planned_entry numeric,
  actual_entry numeric,
  stop_loss numeric,
  take_profit_1 numeric,
  master_target numeric,
  setup jsonb,
  market_context jsonb,
  fill_label text not null default 'PAPER-FILL',
  recorded_at timestamptz not null default now()
);
create index if not exists tier_paper_fills_plan_idx on public.tier_paper_fills (exit_plan_id);

create table if not exists public.tier_paper_trades (
  id bigint generated always as identity primary key,
  trade_log_id uuid not null unique,
  fill_id bigint references public.tier_paper_fills(id),
  user_id uuid not null references public.profiles(id),
  tier text not null,
  rules_hash text not null,
  strategy_version text,
  symbol text not null,
  asset_class text not null,
  direction text not null,
  qty numeric not null,
  entered_at timestamptz not null,
  exited_at timestamptz not null,
  planned_entry numeric,
  actual_entry numeric not null,
  stop_loss numeric,
  take_profit_1 numeric,
  master_target numeric,
  exit_price numeric,
  exit_reason text not null,
  exit_detail jsonb,
  gross_pl numeric not null,
  modeled_cost numeric,
  net_pl numeric,
  r_multiple numeric,
  max_favorable numeric,
  max_adverse numeric,
  minutes_in_trade integer not null,
  cost_label text not null default 'MODELED',
  recorded_at timestamptz not null default now()
);

create table if not exists public.tier_paper_reconciliations (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id),
  tier text not null,
  session_date date not null,
  run_at timestamptz not null default now(),
  ok boolean not null,
  cash numeric,
  expected_cash numeric,
  equity numeric,
  equity_basis text not null,
  floor numeric not null,
  losses_to_floor integer not null,
  problems jsonb not null
);

create table if not exists public.tier_paper_run_alerts (
  id bigint generated always as identity primary key,
  tier text not null,
  engine text not null,
  expected_at timestamptz not null,
  reason text not null,
  created_at timestamptz not null default now(),
  unique (tier, engine, expected_at)
);

create or replace function gsps_ops.tier_paper_append_only() returns trigger
language plpgsql set search_path to '' as $fn$
begin
  raise exception '% is append-only', tg_table_name;
end;
$fn$;

create or replace function gsps_ops.tier_paper_run_finish_once() returns trigger
language plpgsql set search_path to '' as $fn$
begin
  if old.finished_at is not null then
    raise exception 'tier_paper_runs: run % is already finished', old.id;
  end if;
  if new.finished_at is null or new.outcome is null
     or (new.id, new.tier, new.engine, new.session_date, new.started_at)
        is distinct from (old.id, old.tier, old.engine, old.session_date, old.started_at) then
    raise exception 'tier_paper_runs: a run may only be finished';
  end if;
  return new;
end;
$fn$;

do $$
declare t text;
begin
  foreach t in array array['tier_paper_samples', 'tier_paper_runs', 'tier_paper_fills',
                           'tier_paper_trades', 'tier_paper_reconciliations', 'tier_paper_run_alerts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert on public.%I to service_role', t);
    execute format('drop trigger if exists append_only on public.%I', t);
    if t = 'tier_paper_runs' then
      execute 'grant update on public.tier_paper_runs to service_role';
      execute 'create trigger append_only before delete on public.tier_paper_runs for each row execute function gsps_ops.tier_paper_append_only()';
      execute 'drop trigger if exists finish_once on public.tier_paper_runs';
      execute 'create trigger finish_once before update on public.tier_paper_runs for each row execute function gsps_ops.tier_paper_run_finish_once()';
    else
      execute format('create trigger append_only before update or delete on public.%I for each row execute function gsps_ops.tier_paper_append_only()', t);
    end if;
  end loop;
end
$$;

-- The tier's own figures (lib/demo/tierRules.ts holds the same table; its test
-- reads this file and fails if the two differ).
create or replace function gsps_ops.tier_paper_figures(p_tier text)
returns table (starting_cash numeric, floor numeric, fixed_risk numeric, risk_pct numeric)
language sql immutable set search_path to '' as $fn$
  select v.starting_cash, v.floor, v.fixed_risk, v.risk_pct
  from (values
    ('PRACTICE',         2500::numeric,   2000::numeric,  25::numeric,   null::numeric),
    ('STANDARD',         5000,            4000,           50,            null),
    ('INVESTOR_MODE',    25000,           20000,          null,          0.01),
    ('SYSTEM_MASTERY',   100000,          80000,          null,          0.01)
  ) as v(tier, starting_cash, floor, fixed_risk, risk_pct)
  where v.tier = p_tier;
$fn$;

create or replace function gsps_ops.reconcile_tier_paper(p_now timestamptz default now())
returns integer
language plpgsql set search_path to '' as $fn$
declare
  acct record;
  fig record;
  v_session date := (p_now at time zone 'America/New_York')::date;
  v_open_cost numeric;
  v_realized numeric;
  v_logged numeric;
  v_partial boolean;
  v_expected numeric;
  v_equity numeric;
  v_basis text;
  v_losses integer;
  v_problems jsonb;
  v_list jsonb;
  v_count integer := 0;
begin
  for acct in
    select p.id, p.tier::text as tier, a.cash, a.starting_cash
    from public.profiles p left join public.paper_accounts a on a.user_id = p.id
    where p.is_demo
  loop
    select * into fig from gsps_ops.tier_paper_figures(acct.tier);
    if not found then continue; end if;
    v_problems := '[]'::jsonb;

    -- A buy debits its notional and a sell credits it, so the cash is the
    -- start plus what was realised, less open longs at cost, plus open shorts.
    select coalesce(sum(realized_pl), 0),
           coalesce(sum(case when closed then 0 when side = 'short' then qty * avg_entry_price else -qty * avg_entry_price end), 0),
           coalesce(bool_or(not closed and coalesce(realized_pl, 0) <> 0), false)
      into v_realized, v_open_cost, v_partial
      from public.positions where user_id = acct.id and mode = 'paper';
    v_expected := acct.starting_cash + v_realized + v_open_cost;
    if acct.cash is null then
      v_problems := v_problems || jsonb_build_object('check', 'account', 'detail', 'no paper account row');
    elsif abs(acct.cash - v_expected) > 0.01 then
      v_problems := v_problems || jsonb_build_object('check', 'cash', 'actual', acct.cash, 'expected', v_expected);
    end if;

    -- Each log is rounded to the cent. A line still partly open is logged only
    -- once it finishes, so the totals are compared when none is.
    select coalesce(sum(profit_loss_dollars), 0) into v_logged
      from public.trade_logs where user_id = acct.id and mode = 'paper' and exit_timestamp is not null;
    if not v_partial and abs(v_logged - v_realized) >
       0.01 * (1 + (select count(*) from public.trade_logs where user_id = acct.id and mode = 'paper')) then
      v_problems := v_problems || jsonb_build_object('check', 'trade_log', 'logged', v_logged, 'realized', v_realized);
    end if;

    -- A stop on every trade: an open share position must have a working plan.
    select jsonb_agg(p.symbol order by p.symbol) into v_list
      from public.positions p
      where p.user_id = acct.id and p.mode = 'paper' and not p.closed and p.asset_class <> 'option'
        and not exists (select 1 from public.protocol_exits e
                        where e.user_id = p.user_id and e.mode = 'paper' and e.status = 'working'
                          and e.symbol = p.symbol and e.stop_loss is not null);
    if v_list is not null then
      v_problems := v_problems || jsonb_build_object('check', 'open_without_stop', 'symbols', v_list);
    end if;

    select jsonb_agg(distinct e.symbol) into v_list
      from public.protocol_exits e
      where e.user_id = acct.id and e.mode = 'paper' and e.status = 'working'
        and not exists (select 1 from public.positions p
                        where p.user_id = e.user_id and p.mode = 'paper' and not p.closed and p.symbol = e.symbol);
    if v_list is not null then
      v_problems := v_problems || jsonb_build_object('check', 'plan_without_position', 'symbols', v_list);
    end if;

    -- Every trade entered since the sample began must have its record. One
    -- closed in the last hour may still be settling; the next day reads it.
    select jsonb_agg(t.id) into v_list
      from public.trade_logs t
      where t.user_id = acct.id and t.mode = 'paper' and t.exit_timestamp < p_now - interval '1 hour'
        and t.entry_timestamp >= (select min(s.started_at) from public.tier_paper_samples s where s.user_id = acct.id)
        and not exists (select 1 from public.tier_paper_trades r where r.trade_log_id = t.id);
    if v_list is not null then
      v_problems := v_problems || jsonb_build_object('check', 'trade_not_recorded', 'trade_logs', v_list);
    end if;

    -- Today's market mark where there is one, else the book at cost.
    select s.equity, 'marked' into v_equity, v_basis
      from public.paper_equity_snapshots s
      where s.profile_id = acct.id and s.session_date = v_session and s.open_positions > 0
        and exists (select 1 from public.positions p where p.user_id = acct.id and p.mode = 'paper' and not p.closed);
    if not found then
      v_equity := coalesce(acct.cash, 0) - v_open_cost;
      v_basis := 'cost';
    end if;

    v_losses := case
      when v_equity <= fig.floor then 0
      when fig.fixed_risk is not null then ceil((v_equity - fig.floor) / fig.fixed_risk)
      else ceil(ln(fig.floor / v_equity) / ln(1 - fig.risk_pct))
    end;

    insert into public.tier_paper_reconciliations
      (user_id, tier, session_date, run_at, ok, cash, expected_cash, equity, equity_basis, floor, losses_to_floor, problems)
    values (acct.id, acct.tier, v_session, p_now, v_problems = '[]'::jsonb, acct.cash, v_expected, v_equity, v_basis,
            fig.floor, v_losses, v_problems);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$fn$;

-- The values one cron field names: '*', '5', '1,2', '13-21', '*/15'.
create or replace function gsps_ops.cron_field_values(p_field text, p_lo integer, p_hi integer)
returns setof integer
language sql immutable set search_path to '' as $fn$
  select distinct g
  from unnest(string_to_array(p_field, ',')) as part,
  lateral (select split_part(part, '/', 1) as span, coalesce(nullif(split_part(part, '/', 2), ''), '1')::integer as step) s,
  lateral (select case when span = '*' then p_lo else split_part(span, '-', 1)::integer end as a,
                  case when span = '*' then p_hi
                       when position('-' in span) > 0 then split_part(span, '-', 2)::integer
                       else span::integer end as b) r,
  lateral generate_series(r.a, r.b, s.step) as g;
$fn$;

-- Compares the day's schedule, read from cron.job itself, with the finished
-- run records. Ten minutes' grace: the longest call may take five.
create or replace function gsps_ops.check_tier_paper_runs(p_now timestamptz default now())
returns integer
language plpgsql set search_path to '' as $fn$
declare
  v_day date := (p_now at time zone 'UTC')::date;
  v_new integer;
  v_since timestamptz;
  v_body text;
begin
  -- Nothing is expected before the first record exists (the code may ship
  -- after this migration), so the first day raises no false alarm.
  select min(started_at) into v_since from public.tier_paper_runs;
  if v_since is null then return 0; end if;

  with jobs as (
    select j.schedule, j.command,
      case when j.command like '%/api/automation/portfolio-manager/run%' then 'portfolio_manager' else 'guided' end as engine,
      case
        when j.command like '%/api/automation/portfolio-manager/run%' or j.command like '%tier=wall-street%' then 'SYSTEM_MASTERY'
        when j.command like '%tier=novice%' then 'PRACTICE'
        when j.command like '%tier=pro''%' then 'STANDARD'
        when j.command like '%tier=expert%' then 'INVESTOR_MODE'
      end as tier
    from cron.job j
    where j.active and (j.command like '%/api/demo/auto-trade%' or j.command like '%/api/automation/portfolio-manager/run%')
  ), slots as (
    select jobs.engine, jobs.tier, (v_day + make_time(h, m, 0)) at time zone 'UTC' as expected_at,
      case when jobs.engine = 'guided' then '/api/demo/auto-trade%' else '/api/automation/portfolio-manager/run%' end as path_like,
      jobs.command
    from jobs,
      lateral gsps_ops.cron_field_values(split_part(jobs.schedule, ' ', 1), 0, 59) as m,
      lateral gsps_ops.cron_field_values(split_part(jobs.schedule, ' ', 2), 0, 23) as h
    where jobs.tier is not null
      and extract(dow from v_day)::integer in (select gsps_ops.cron_field_values(split_part(jobs.schedule, ' ', 5), 0, 6))
  ), missed as (
    select s.*,
      -- A run that finished in error says why itself; the app may still have answered 200.
      coalesce((select coalesce(r.reason, 'the run failed') from public.tier_paper_runs r
         where r.tier = s.tier and r.engine = s.engine and r.outcome = 'error'
           and r.started_at between s.expected_at - interval '1 minute' and s.expected_at + interval '10 minutes'
         order by r.started_at desc limit 1),
      (select coalesce(c.not_called,
                       case when c.timed_out then 'the call timed out'
                            when c.status_code between 200 and 299 then 'the app answered but the run never finished'
                            when c.status_code is not null then 'the app answered ' || c.status_code
                            else c.error_msg end)
         from gsps_ops.endpoint_calls c
         where c.path like s.path_like and position(c.path in s.command) > 0
           and c.called_at between s.expected_at - interval '1 minute' and s.expected_at + interval '3 minutes'
         order by c.called_at limit 1)) as why
    from slots s
    where s.expected_at + interval '10 minutes' < p_now
      and s.expected_at >= v_since
      and (s.engine = 'guided' or exists (
        select 1 from public.user_automation_profiles u join public.profiles p on p.id = u.user_id
        where p.is_demo and p.tier::text = s.tier and u.is_automation_enabled))
      and not exists (
        select 1 from public.tier_paper_runs r
        where r.tier = s.tier and r.engine = s.engine
          and r.started_at between s.expected_at - interval '1 minute' and s.expected_at + interval '10 minutes'
          and r.finished_at is not null and r.outcome <> 'error')
  ), added as (
    insert into public.tier_paper_run_alerts (tier, engine, expected_at, reason)
    select tier, engine, expected_at, coalesce(why, 'no finished run on record') from missed
    on conflict (tier, engine, expected_at) do nothing
    returning tier, engine, expected_at, reason
  )
  select count(*), string_agg(
      case tier when 'PRACTICE' then 'Novice' when 'STANDARD' then 'Pro' when 'INVESTOR_MODE' then 'Expert' else 'Wall Street' end
      || case when engine = 'portfolio_manager' then ' (portfolio manager)' else '' end
      || ' ' || to_char(expected_at at time zone 'America/New_York', 'FMHH12:MI AM') || ' ET: ' || reason, '; ' order by expected_at, tier)
    into v_new, v_body from added;

  if v_new > 0 then
    -- The owner's bell only (lib/auth/owner.ts holds the same two addresses).
    insert into public.in_app_notifications (profile_id, symbol, verdict, title, body)
    select u.id, 'GSPS', 'Summary',
      v_new || ' paper run' || case when v_new = 1 then '' else 's' end || ' missed', left(v_body, 900)
    from auth.users u
    where lower(u.email) in ('icharles.coleman@gmail.com', 'ymcctrading@gmail.com') and u.email_confirmed_at is not null;
  end if;
  return v_new;
end;
$fn$;

-- Moves an account that has never traded to its own starting capital. Refuses
-- any account with an order, a position or a trade on record, so it can erase
-- no trading history. Equity marks taken at the old balance are removed:
-- kept, they would read as a loss of almost the whole account.
create or replace function gsps_ops.set_practice_starting_cash(p_user uuid, p_amount numeric)
returns void
language plpgsql set search_path to '' as $fn$
begin
  if p_amount is null or p_amount <= 0 then raise exception 'starting cash must be positive'; end if;
  if not exists (select 1 from public.profiles where id = p_user and is_demo) then
    raise exception 'not a practice account';
  end if;
  perform 1 from public.paper_accounts where user_id = p_user for update;
  if not found then raise exception 'no paper account'; end if;
  if exists (select 1 from public.orders where user_id = p_user)
     or exists (select 1 from public.positions where user_id = p_user)
     or exists (select 1 from public.trade_logs where user_id = p_user) then
    raise exception 'this account has a trading record; its balance is not reset';
  end if;
  delete from public.paper_equity_snapshots where profile_id = p_user;
  update public.paper_accounts set cash = p_amount, starting_cash = p_amount, updated_at = now() where user_id = p_user;
end;
$fn$;

revoke all on function gsps_ops.tier_paper_append_only() from public, anon, authenticated;
revoke all on function gsps_ops.tier_paper_run_finish_once() from public, anon, authenticated;
revoke all on function gsps_ops.tier_paper_figures(text) from public, anon, authenticated;
revoke all on function gsps_ops.reconcile_tier_paper(timestamptz) from public, anon, authenticated;
revoke all on function gsps_ops.cron_field_values(text, integer, integer) from public, anon, authenticated;
revoke all on function gsps_ops.check_tier_paper_runs(timestamptz) from public, anon, authenticated;
revoke all on function gsps_ops.set_practice_starting_cash(uuid, numeric) from public, anon, authenticated;

select cron.schedule('gsps-tier-paper-run-check', '23 13-22 * * 1-5', $$select gsps_ops.check_tier_paper_runs()$$);
select cron.schedule('gsps-tier-paper-reconcile', '26 22 * * 1-5', $$select gsps_ops.reconcile_tier_paper()$$);
