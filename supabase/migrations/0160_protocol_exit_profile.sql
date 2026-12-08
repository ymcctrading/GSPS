-- GSPS: an exit profile on a paper exit plan (owner, 2026-12-08: partial exits in steps).
--
-- exit_profile: {"id": "cautious"|"goldilocks"|"aggressive",
--   "legs": {"scaleOuts": [{"price", "fraction", "skipWhenConfirmed"}],
--            "protect": {"tp1", "mtp"}},
--   "steps": [{"i": leg index, "qty": shares reduced (0 when skipped),
--              "price": the level, "at": ISO time, "skipped": true when the
--              first reduction was skipped on confirmation}]}
-- Null on every plan written before this and on any plan whose profile has no
-- legs (aggressive): those run on the structure exit alone, as before.
--
-- Additive and nullable. DEPLOY ORDER: apply before the code that writes it.

alter table public.protocol_exits
  add column if not exists exit_profile jsonb;
