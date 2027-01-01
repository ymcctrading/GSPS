-- 0185: what a held option must remember for the shared option rules
-- (lib/options/optionHold.ts; owner, 2026-12-30, the approved option rule table).
--
-- sim_option_exits (the simulated trader's contracts): the stock's price when
-- the option was bought, the stock stop as last moved, when each profit
-- protection began, and the timing rule it was bought on. `take_profit_gain`
-- stops being required: the approved rules have no percentage target.
-- paper_mirror_events (the broker plan's record): the stock's price at a buy
-- and the timing rule. The plan's stop moves and protections are its own rows
-- (actions plan_stop, plan_protect_stock, plan_protect_option).
--
-- Additive. Apply before the code deploys: until it is applied neither trader
-- buys an option.
--
-- Rollback (with the code reverted first):
--   alter table public.sim_option_exits drop column if exists stock_entry,
--     drop column if exists current_stop, drop column if exists stock_protected_at,
--     drop column if exists option_protected_at, drop column if exists timing_rule;
--   alter table public.paper_mirror_events drop column if exists stock_price,
--     drop column if exists timing_rule;

alter table public.sim_option_exits
  add column if not exists stock_entry numeric,
  add column if not exists current_stop numeric,
  add column if not exists stock_protected_at timestamptz,
  add column if not exists option_protected_at timestamptz,
  add column if not exists timing_rule text;

alter table public.sim_option_exits alter column take_profit_gain drop not null;

alter table public.paper_mirror_events
  add column if not exists stock_price numeric,
  add column if not exists timing_rule text;
