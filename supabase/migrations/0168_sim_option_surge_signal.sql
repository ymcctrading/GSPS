-- 0168: the surge lane's mark on the trader's own paper options
-- (lib/trade/sim-option-surge.ts; owner 2026-12-07 and 2026-12-09).
--
-- A contract the surge lane bought carries entry_signal = 'surge': the watch
-- sells it when the surge's volume fades and closes it out before the bell.
-- The other lanes leave it null, so rows before this migration read as they
-- did. Additive and safe to run before or after the code deploys: until it
-- runs, the lane buys nothing and says why.

alter table public.sim_option_exits
  add column if not exists entry_signal text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'sim_option_exits_entry_signal_check'
      and conrelid = 'public.sim_option_exits'::regclass
  ) then
    alter table public.sim_option_exits
      add constraint sim_option_exits_entry_signal_check
      check (entry_signal is null or entry_signal in ('surge'));
  end if;
end $$;

-- "One surge contract per stock a session" reads by user, signal and time.
create index if not exists sim_option_exits_user_signal_opened_idx
  on public.sim_option_exits (user_id, entry_signal, opened_at)
  where entry_signal is not null;
