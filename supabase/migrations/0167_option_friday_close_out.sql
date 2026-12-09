-- Owner, 2026-12-09: "automatically selling on a Friday should have been a
-- suggestion to toggle on and offer instead of a mandate". The options plan's
-- Friday close-out becomes the member's own switch, off by default, so a
-- contract may run to its expiration day (it is still sold in that day's last
-- runs: a long option left to expire in the money is exercised, which a small
-- account cannot pay for). Read by lib/brokers/option-plan.ts and
-- lib/trade/sim-option-trader.ts; set on the Automation page.
alter table public.user_automation_profiles
  add column if not exists option_friday_close_out boolean not null default false;

comment on column public.user_automation_profiles.option_friday_close_out is
  'Sell every option contract before the Friday close (true), or hold to the expiration day (false, default). Owner request 2026-12-09.';
