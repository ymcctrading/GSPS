-- GSPS — 0167: the forward test records the early-entry score beside the live one (2026-12-09)
--
-- Owner, 2026-12-08 11:26 PM ET: "Run in shadow in background." The replay
-- study (PR #730, `scoreRule: "early"`) reads three of the nine points at
-- their early buying point. To test it forward without changing anything a
-- member sees or any order, the scheduled scan also records each setup the
-- early score would call Execute, in the same table the forward test already
-- walks (every exit profile included), marked score_rule = 'early'.
--
-- Every existing row and every existing reader is the live score:
-- score_rule defaults to 'current', and each reader of this table filters on
-- it (lib/shadow/*, the decision gate, past scans, the shadow routes).
--
-- The two unique indexes gain score_rule, so the same plan may be recorded
-- once under each rule (the early rows ride the same scan, same scanned_at).
--
-- Rollback:
--   delete from public.shadow_signals where score_rule <> 'current';
--   create unique index if not exists shadow_signals_symbol_scanned_at_idx on public.shadow_signals (symbol, scanned_at);
--   create unique index if not exists shadow_signals_plan_session_idx on public.shadow_signals (strategy_version, symbol, direction, entry, stop_loss, session_date);
--   drop index if exists public.shadow_signals_symbol_scanned_at_rule_idx;
--   drop index if exists public.shadow_signals_plan_session_rule_idx;
--   alter table public.shadow_signals drop column if exists score_rule;

alter table public.shadow_signals
  add column if not exists score_rule text not null default 'current';

alter table public.shadow_signals drop constraint if exists shadow_signals_score_rule_check;
alter table public.shadow_signals add constraint shadow_signals_score_rule_check
  check (score_rule in ('current', 'early'));

create unique index if not exists shadow_signals_symbol_scanned_at_rule_idx
  on public.shadow_signals (symbol, scanned_at, score_rule);
create unique index if not exists shadow_signals_plan_session_rule_idx
  on public.shadow_signals (strategy_version, score_rule, symbol, direction, entry, stop_loss, session_date);

drop index if exists public.shadow_signals_symbol_scanned_at_idx;
drop index if exists public.shadow_signals_plan_session_idx;
