-- GSPS — 0161: the canonical decision record's fields (2026-12-08)
--
-- Q4 build order item 8, "the canonical decision record (the compliance
-- ledger's core)", from docs/CANONICAL_DECISION_RECORD_DESIGN.md. The design's
-- canonical id stands: scan_results.id (and daily_scans.id), already the
-- anchor orders.scan_result_id points at. This adds the fields the design
-- names so a trade traces to the decision it came from, the rules and the
-- model that produced it, and the data it was read on.
--
-- Additive only: every new column is nullable except record_schema_version,
-- which has a default, so no existing row is rewritten and no reader changes.
-- No backfill: a null on an older row means "written before this record
-- existed", never a guess.
--
-- The design's open questions, decided (engineering choices, labelled):
--   1. daily_scans gets no scan_executions row: a market-wide scan has no
--      per-member visibility to gate, so it carries no scan_execution_id.
--   2. model_version is a plain int, no foreign key: learning_models rows are
--      never deleted (draft -> approved -> live -> deprecated in place), so
--      there is no orphan to guard against.
--   pivot_plan is jsonb rather than the design's text: the plan has three
--   fields (confirmation, invalidation, first target), and splitting a string
--   to read them back would be a parser for no gain.
--
-- scan_results also gets strategy_version (daily_scans has had it since
-- 0094), so both tables name the rules a verdict came from, stored as the
-- dated public label (lib/backtest/publicVersion.ts), never the internal name.

alter table public.scan_results
  add column if not exists strategy_version text,
  add column if not exists model_version integer,
  add column if not exists session text,
  add column if not exists timeframe text,
  add column if not exists data_freshness_status text,
  add column if not exists pivot_plan jsonb,
  add column if not exists record_schema_version smallint not null default 1;

alter table public.daily_scans
  add column if not exists model_version integer,
  add column if not exists session text,
  add column if not exists timeframe text,
  add column if not exists data_freshness_status text,
  add column if not exists pivot_plan jsonb,
  add column if not exists record_schema_version smallint not null default 1;

alter table public.scan_results
  drop constraint if exists scan_results_session_check,
  add constraint scan_results_session_check check (session is null or session in ('open', 'closed')),
  drop constraint if exists scan_results_data_freshness_check,
  add constraint scan_results_data_freshness_check
    check (data_freshness_status is null or data_freshness_status in ('realtime', 'delayed', 'held'));

alter table public.daily_scans
  drop constraint if exists daily_scans_session_check,
  add constraint daily_scans_session_check check (session is null or session in ('open', 'closed')),
  drop constraint if exists daily_scans_data_freshness_check,
  add constraint daily_scans_data_freshness_check
    check (data_freshness_status is null or data_freshness_status in ('realtime', 'delayed', 'held'));

comment on column public.scan_results.model_version is
  'learning_models.version of the live score_adjustment model the scan scored with; null = the uniform default weights (real provenance, not missing).';
comment on column public.scan_results.record_schema_version is
  'Version of this record''s shape (lib/scan/decisionRecord.ts DECISION_RECORD_SCHEMA_VERSION), distinct from model_version.';
comment on column public.daily_scans.model_version is
  'learning_models.version of the live score_adjustment model the scan scored with; null = the uniform default weights (real provenance, not missing).';
comment on column public.daily_scans.record_schema_version is
  'Version of this record''s shape (lib/scan/decisionRecord.ts DECISION_RECORD_SCHEMA_VERSION), distinct from model_version.';
