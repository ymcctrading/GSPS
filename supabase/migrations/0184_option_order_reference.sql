-- 0184: the reference an option buy was sent with (lib/brokers/option-plan.ts;
-- owner, 2026-12-30, the approved fix for a lost broker reply).
--
-- The option plan writes a buy (action 'plan_claim', status 'sending') before
-- it sends it, and looks it up at the broker by this reference when the
-- outcome was never recorded. Until every such row is accounted for, nothing
-- new is bought. Rows written before this migration keep null and are not
-- looked up.
--
-- Additive. Apply before or after the code deploys: until it is applied the
-- plan buys nothing, on paper or live, and its exits run as before.
--
-- Rollback (with the code reverted first):
--   drop index if exists public.paper_mirror_events_client_order_idx;
--   alter table public.paper_mirror_events drop column if exists client_order_id;

alter table public.paper_mirror_events
  add column if not exists client_order_id text;

create index if not exists paper_mirror_events_client_order_idx
  on public.paper_mirror_events (mode, client_order_id)
  where client_order_id is not null;
