-- GSPS: the forward (shadow) record of the three exit profiles (owner, 2026-12-08).
--
-- lib/trade/exit-profiles.ts defines cautious, goldilocks ("Balanced") and
-- aggressive. lib/shadow/evaluate.ts walks every recorded signal under each
-- profile over the same fill and writes the decided ones here, so the win
-- rate and win/loss ratio of each profile build up forward, on paper, before
-- any live or paper account is managed by one.
--
-- profile_outcomes: {"cautious": {"outcome": "win"|"loss"|"timeout",
--   "rMultiple": number}, "goldilocks": {...}, "aggressive": {...}}; a profile
--   still open or never filled is absent. Null on rows decided before this.
--
-- Additive and nullable. The evaluator writes it in an update of its own, so
-- code deployed before this migration loses only the profile record (logged),
-- never a trade's outcome. Apply it first all the same.

alter table public.shadow_signals
  add column if not exists profile_outcomes jsonb;
