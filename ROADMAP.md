# GSPS Product Roadmap & PRD

**Status:** Active — this is the governing roadmap for GSPS.
**Horizon:** 12 months from August 2026.
**Synthesized roadmap (2026-10-21):** `docs/SYNTHESIZED_ROADMAP.md` now
governs what is built and in what order. It joins this roadmap with the parity
documents, the method's books, the cycle literature, SRC-034 and the Law of Creation.
This file keeps each phase's detail and history.
**Last updated:** 2026-12-25 (Q2 crypto scanner: weekend run built). Previously 2026-12-08 (every Q2, Q3 and Q4 line re-read against `main` and the build order reset in `docs/SYNTHESIZED_ROADMAP.md` Part 4b, after the owner's 2026-11-09 to 2026-12-07 standing rules; Part 0 there). Previously 2026-11-12 (Q4 order audit trail export built early). Previously 2026-10-23 (Q2 indicator periods and saved presets built). Previously 2026-10-22 (Q2 advanced orders: automated pyramid adds on
paper, OCO answered by the method's no-fixed-target rule; see
`docs/SYNTHESIZED_ROADMAP.md` Part 5 item 3. Also Q2's crypto scanner started
on Alpaca's free data, and Q2's Performance replay UI built as the Scanner's
"Past scans" tab). Earlier the same day (two stale Q1 notes corrected: the
pay-your-way pricing is approved, and `patternArmed` was closed 2026-09-17;
carried over from PR #295). Previously 2026-10-21 (pointer to the synthesized
roadmap). Previously
2026-10-16 (Strategy Modes and custom scripts became
explain-only by owner decision: GSPS's plan sets every level and a chosen
technique explains it. See the note on the "Strategy Modes" entry under Q1.)
Previously 2026-10-01 (Built the three held items from the setup-lifecycle
work: a dormant pre-entry plan retirement, the replay-only intraday profile and
a measurable reclaim line; see the note under Q1 and
`docs/GANN_SETUP_LIFECYCLE_INTRADAY_TIMELINE.md` Part 5.)
Previously 2026-09-30 (Added "Setup cards, dashboard dropdowns, tiered
intraday refresh and a custom default watchlist" under Q1 — the Trade Reviews
card's model applied to every setup list. See that note and
`docs/GANN_SETUP_LIFECYCLE_INTRADAY_TIMELINE.md`.)
Previously 2026-09-25 (Added "Three-path tier promotion" under Q1 —
Curriculum/Track Record/Pay Your Way, each independently sufficient, applied
to all three tier transitions. See AGENTS.md's "Three-path tier promotion"
section.)
Previously 2026-09-23 (Added "Polarity audit: Novice/Pro's own
designed pole" under Q1 — a platform-wide audit for Expert/Wall Street depth
with no designed Novice/Pro counterpart, two real gaps fixed. See AGENTS.md's
Polarity-audit section.)
Previously same day (Follow-up to "Strategy Modes" under Q1: three
more modes — VWAP reclaim/loss, Stochastic crossover, Donchian breakout —
and tier gating, Novice/Pro/Expert+Wall Street, on the whole feature. See
AGENTS.md's "Strategy Modes" section and `docs/STRATEGY_MODES.md`.)
Previously same day (Added "Strategy Modes" under Q1, out-of-phase
direct request: opt-in, non-default entry/exit level generation off PSAR+
Supertrend and Sara Strat bar patterns, plus four more swing/intraday
indicator strategies, with the custom-script/plugin system scoped
design-only under the existing Q2 "Expanded indicator library" initiative.)
Previously same day (Closed "Pattern education" under the Improved
onboarding note — the Signal and Regime Engine's four states now have
glossary entries.) Previously same day (Annotated the Feature Priority
Matrix's Q1 "Platform & reliability"/"Security & compliance" lines: Sentry error
capture closed, API key encryption rotation verified already done.)
Previously same day (Closed the durable, cross-device custom
price-alert table under the "Dashboard welcome banner, saved setups, chart
pane glossary, typed price alerts" note.) Previously same day (Closed the
portfolio/orders live-vs-paper UI gap under the Live order execution
initiative note, fixing a real
mode-filtering bug found in the same pass — see that note under Q1.)
Previously same day (Closed two open BACKLOG.md/Q1 items under the
Scan history initiative note: saved scan criteria/watchlists, and the
system-scan cron path's monitor fan-out gap. See that note under Q1.)
Previously: 2026-09-20 (Documented the 2026-09-16/17 method-grounding
audit here for the first time — see the method & Sara Cross-Market Confluence
Layers initiative note under Q1; that work was recorded only in AGENTS.md
until now, which is stale against AGENTS.md's own "update ROADMAP.md in the
same PR" rule). Previously: 2026-09-17 (Home dashboard universe coverage + intraday
tracking: widened every scheduled/cron scan to the full big-cap universe,
added two intraday full-universe checkpoints and a twice-hourly live
invalidation sweep, and fixed a pre-existing `active_monitors` source-check
bug found in the same pass — see the Scan history initiative note under
Q1). Previously same day (Improved onboarding: corrected the stale claim
that glossary integration was still open — it shipped and is linked
throughout the app; pattern education remains open). Previously: 2026-09-08
(Portfolio analytics dashboard corrected to reflect that it shipped
2026-08-18 and was never marked done; Conditional orders closed — attaching
a stop-loss/take-profit to a position already open, not just at order
submission; intraday-scan coverage and email-delivery gaps fixed — see the
Notification system initiative note under Q1).

This document decides *what we build next and in what order*. Proposals and
implementation work should trace back to a phase below. See
"[Using this document](#using-this-document)" at the end for how it interacts
with `BACKLOG.md` and how to change it.

---

## Vision

**Become the trusted platform for traders who combine structural analysis with
disciplined risk management.** GSPS differentiates on pattern accuracy,
real-time scanning, and multi-broker flexibility — a tool traders depend on for
both signal discovery and execution.

| | |
|---|---|
| Core differentiator | Structural analysis |
| Primary revenue driver | Premium alerts |
| Initial market | US equities |
| Horizon | 12 months |

---

## Current State Assessment

### What's built

- **Core engine (production)** — Structural analysis engine (the method fans,
  geometric price levels, time cycles), pattern recognition, multi-timeframe
  support (1m–1y), real-time charting via Lightweight Charts.
- **Trading infrastructure (production)** — Per-user simulated paper trading
  (`lib/brokers/simulator.ts`; fills against live quotes, own cash ledger),
  staged protocol exits, portfolio tracking with position grouping, option
  Greeks, price-increment validation, a versioned trade-plan lifecycle
  state machine with audit trail and post-close structured review
  (`lib/lifecycle/`, formalizing what `lib/trade/protocol-exit.ts` already
  executes). Live trading is enabled for equities against a user's own
  connected Alpaca live account (see "Live order execution (Alpaca)"
  below), now gated by a mandatory entry-confirmation sequence and a
  live-only per-trade loss cascade (see "GSPS Automation" below). Live
  options, and every asset class besides equities, remain unscheduled.
- **Data pipeline (mature)** — Multi-provider architecture (Alpaca, Binance,
  Oanda, Twelve Data, Polygon), intraday momentum scanner, daily market scans,
  per-symbol audit trail for non-alerts, explained alerts with invalidation
  levels.
- **Platform (beta)** — Supabase auth and storage, Vercel hosting (Hobby tier,
  2 crons/day cap), SnapTrade multi-broker linking, settings and watchlists.

### Strengths to build on

- Accurate signal engine with explainable logic and tuned scoring
- Risk-first design across order management and position tracking
- Multi-broker foundation (Alpaca + SnapTrade)
- Real-time capability and charting parity with professional tools
- Documentation depth, which sustains feature velocity

### Critical gaps

| Gap | Consequence |
|---|---|
| Notification system | Alerts exist but cannot reach users |
| Performance analytics | No win rate, Sharpe, or drawdown tracking |
| Advanced order types | No stop-loss, take-profit, or bracket orders |
| Backtesting | Signals cannot be validated against history |
| Mobile presence | Desktop-only; no trading on the go |

---

## North Star Metrics

| Metric | Target | Definition |
|---|---|---|
| User retention | 80% | Monthly active: returned within the past 30 days |
| Pattern accuracy | 65%+ | Win rate on signals within 5 days of alert (baseline ~55%) |
| Feature adoption | 60% | Active users executing ≥1 trade per month |
| System uptime | 99.5% | Measured at the data-pipeline level; broker downtime excluded |
| Signal latency | <2s | Alert trigger to delivery, across all channels |
| NPS | 45+ | Quarterly survey |

---

## Q1 — Months 0–3: Monetization & Retention Foundation

**Aug 2026 – Oct 2026**

### Strategic goals

- **Enable real-time alerts** — notifications are the primary conversion lever
  from free to paying.
- **Prove signal quality** — performance analytics shows historical accuracy
  and builds trust.
- **Reduce friction** — improve onboarding, broker linking, and execution UX.

### Initiatives

- **Notification system** — email, SMS, and browser push for high-confidence
  alerts. Quiet hours, scheduling, alert history dashboard. *(Gap fixed
  2026-08-21, out-of-phase/direct report: a live ~6% BTC intraday move went
  unflagged and un-emailed. Root cause was two-fold — `WATCHLIST` in
  `lib/scanner/intraday.ts`, the universe the system scan and email fan-out
  actually cover, had no crypto symbol in it despite the scanner engine
  already supporting `kind: "crypto"`; and once BTC/USD and ETH/USD were
  added, the session-volume liquidity gate — tuned in share counts — would
  have filtered every crypto alert anyway, since a session's coin volume is
  single/double digits, not tens of thousands. Both fixed: the two symbols
  added to `WATCHLIST`, and that gate skipped for crypto in favor of the
  dollar-turnover floor `lib/scan/liquidity.ts` already applies correctly.
  This is deliberately narrower than the Q2 "Crypto scanner" item below — it
  wires two large-cap pairs into the existing equity-hours intraday engine,
  not a separate scan queue or Binance data. *(Follow-up, 2026-08-21, same
  day: the weekend/overnight gap above is now closed. A second, always-on
  schedule in `.github/workflows/intraday-scan.yml` covers weekday overnight
  and the whole weekend, scanning crypto only — the equity side of the
  watchlist can't move while its market is shut, so scanning it there would
  be wasted runs, not just budget. The equity-hours schedule still scans the
  full watchlist, and a manual `workflow_dispatch` run always does too,
  whatever hour it's kicked off at — `?universe=crypto` is only ever set by
  the off-hours cron itself. Direct request; accepted knowingly as roughly
  4x this workflow's prior GitHub Actions run count, noted in
  `docs/THIRD_PARTY_LIMITS.md`.)* *(Two more gaps fixed 2026-09-08, direct
  report: a user's broker watchlist showed several $15+ intraday movers
  (WFC, UAL, PG, GM, PLTR, GE, BA, RCL, NOC, TXN, SNDK, LMT, and others) that
  GSPS never alerted on. First, a coverage gap: the system scan's universe
  was still the ~21-name curated `WATCHLIST` in `lib/scanner/intraday.ts`,
  never revisited after GSPS grew its own watchlist feature
  (`watchlist_items`, migration 0001) — a symbol a user actually tracks
  could move double digits and never have a single bar fetched for it.
  Fixed: `resolveSystemUniverse` in `app/api/intraday-scan/route.ts` now
  merges in every distinct symbol from `watchlist_items` across all users,
  ranked by how many users track it and capped at `MAX_SYSTEM_UNIVERSE` (50)
  to stay inside the route's duration budget. This does not, and cannot,
  cover index or futures symbols (SPX, `/ESU25`, `/VXU25`— also seen in the
  same report): `watchlist_items.asset_class` only allows
  `us_equity`/`crypto`, and the approved market-data providers carry no
  index/futures quotes at all — closing that needs a new data source, left
  open rather than papered over. Second, a delivery gap, independent of the
  first: `notifySubscribedUsers` queried `notification_preferences` filtered
  to `email_enabled = true`, which only matches users who explicitly opened
  Settings and saved a row — while `app/api/notifications/preferences`'s own
  GET handler answers a user with no saved row as `email_enabled: true` by
  default. Every user who had never visited Settings was silently read as
  opted out, so alerts were firing and persisting to
  `intraday_system_alerts` correctly but reaching no inbox. This is the
  exact "alerts exist but cannot reach users" critical gap listed above.
  Fixed: the email fan-out now defaults every user without a saved row to
  the same on/score-5/no-quiet-hours default the settings API already
  promises, via a full `auth.admin.listUsers()` pass rather than the
  preferences table alone.)*
- **Strategy Modes** *(2026-09-23, out-of-phase, direct request)* *(Revised
  2026-10-16, direct request: explain-only. A chosen mode or custom script no
  longer supplies an order's levels; it explains GSPS's plan in that
  technique's terms on the order ticket and, next, on the chart, setup card
  and every other surface that shows a plan's levels. Built under
  `lib/strategies/explain/`; see AGENTS.md's "Strategy Modes" section. Where
  this entry says modes "generate" levels, read it as this narrower rule.)* — fits no
  Q1 strategic goal above (it's a signal-engine addition serving an
  individual trader's own execution style, not monetization/retention), but
  built now at direct request, the same precedent this document's other
  out-of-phase Q1 entries already set. An opt-in, non-default,
  one-at-a-time system (`lib/strategies/`, `docs/STRATEGY_MODES.md`) that
  generates entry/stop-loss/TP1/master-target levels from a named, real,
  non-method trading technique — the method's own trade plan (`ScanResult.levels`,
  the scorecard, `SignalGates`, Automation) is untouched and remains the
  default and the only substance behind GSPS's own verdict. This required a
  scoped, explicit, project-owner-authorized exception to AGENTS.md's
  "method-grounded platform" non-method boundary — see AGENTS.md's "Strategy
  Modes" section for that amendment and why it doesn't loosen the boundary
  anywhere else. Six modes shipped: PSAR+Supertrend intraday reversal
  agreement-flip, Sara Strat bar-pattern precision entry (reusing
  `lib/strat/patterns.ts`'s own trigger/stop), EMA9/SMA20 crossover,
  Bollinger Band reversion, RSI(14) overbought/oversold reversal, and MACD
  momentum crossover — chosen as the most standard, citably-real swing/
  intraday strategies buildable directly on indicators GSPS already
  computes. A TradingView-style custom-script/plugin system (user-authored
  strategies, sandboxed) was also requested; scoped design-only this pass
  (`docs/STRATEGY_MODES.md`'s own section) given its sandboxing/security
  scope, and placed under the existing Q2 "Expanded indicator library"
  initiative below rather than built here — *since built, 2026-09-23
  through 2026-09-25; see the "Expanded indicator library" entry below.*
  *(Follow-up, 2026-09-23, same
  day, direct request: three more modes shipped — VWAP reclaim/loss,
  Stochastic(14/3/3) crossover, and Donchian channel breakout — closing out
  every candidate this feature had originally deferred, and access is now
  tier-gated: Novice gets no Strategy Mode selector at all; Pro is scoped to
  MACD/RSI/the EMA+SMA crossover/VWAP; Expert and Wall Street get all nine.
  See `lib/entitlements/policy.ts#allowedStrategyModes`,
  `lib/strategies/access.ts`, and `docs/STRATEGY_MODES.md`'s "Tier gating"
  section.)*
- **Polarity audit: Novice/Pro's own designed pole** *(2026-09-23, direct
  request, fits this Q1 goal's retention side — a designed Novice/Pro
  experience closer to "sandbox that encourages earning while learning" is
  a retention lever, not a Strategy-Modes-style out-of-phase addition)* —
  platform-wide audit for places Expert/Wall Street depth had no designed
  Novice/Pro counterpart (a capped feature list, not a genuine second
  pole), per AGENTS.md's Polarity-audit section. Two real gaps found and
  fixed: (1) per-factor backtest attribution was Wall-Street-only with no
  Novice/Pro/Expert equivalent — `lib/lifecycle/review.ts`'s existing,
  previously UI-less post-close review now also carries the plan's Rules
  Alignment breakdown, rendered in a new "Trade Reviews" panel
  (`components/portfolio/trade-reviews.tsx`, `/api/trade-plans/reviews`) —
  a personal single-trade cause-and-effect mirror, deliberately not a
  diluted copy of cross-symbol backtest statistics; (2) the order ticket's
  Strategy Mode area showed nothing at all for Novice, with no rationale
  where Pro's narrower subset had one — now shows a short explainer instead
  of blank space. Chart-overlay gating (currently ungated for every tier by
  standing direction) and GSPS School curriculum were investigated and
  found to need no fix this pass — see AGENTS.md for the full per-surface
  findings, including the ones judged already correct.
- **Setup cards, dashboard dropdowns, tiered intraday refresh and a custom
  default watchlist** *(2026-09-30, direct request; fits this Q1 goal's
  friction and retention side — the Trade Reviews card's "what lined up, one
  score" applied to every setup a Novice or Pro reads)* — (1) the daily Buy/Sell
  lists, the tracked and saved lists and the intraday alerts all open the same
  setup card from the symbol's name: halfway (score, a one-or-two-sentence
  synopsis), then the full card (entry, exit, TP1, MTP, what lined up per
  pillar, higher timeframes), ending in "Open the full scan for …"
  (`components/setups/setup-card.tsx`, `lib/setups/`). The card carries the
  scorecard's per-pillar rollup only, never which named condition decided it
  (`lib/scoring/public-summary.ts`'s rule). (2) "MP"/"Master" is now **MTP**
  (master take profit) on the chart, portfolio, history, order rows and lists.
  (3) The tracked and saved setups sit in closed dropdowns like live
  expectancy, and setups whose stop has broken are grouped apart from the live
  ones. (4) The on-demand intraday scan is metered per tier — Pro 3 a day / 10
  a week, Expert 5 / 21 (owner-set, 2026-09-30), Wall Street unlimited with
  automatic refresh, Novice none — counted from `scan_executions` rows, so no
  migration
  (`lib/entitlements/intraday-refresh.ts`). (5) The Default watchlist is the
  user's own 3–9 symbols, stored in the existing `watchlists` tables
  (`lib/dashboard/watchlist.ts`). **Owner decisions, 2026-09-30, built:** a
  breached stop retires the plan, and it returns only by the method's own rule:
  confirmed if the break was false (a close back through the broken level by his
  3-point allowance), replaced by a new plan from the new structure, never
  resumed at its old levels (the scan itself holds it to Reject, so the chart,
  lists, monitors and replay agree — AGENTS.md finding F3.7, resolved); and the intraday first target is a
  the method level (the nearest old top or bottom, or a round number just short of
  one) or none, never a multiple of the risk. **Built 2026-10-01 (owner
  go-ahead):** a pre-entry "retired" transition in the `trade_plans` lifecycle,
  dormant until a counsel sign-off is recorded (its spec pack flags the change
  for review); a replay-only intraday profile (`?profile=intraday`); and a
  `reclaimPoints` replay option (3 or 5). **Not run:** both measurements need
  vendor data, and their reading rules are pre-registered. The method's sources and the measured record are in
  `docs/GANN_SETUP_LIFECYCLE_INTRADAY_TIMELINE.md`.
- **The method & Sara Cross-Market Confluence Layers** *(out-of-phase, direct
  request: "GSPS the method & Sara Cross-Market Integration Addendum", 2026-08-28.
  Fits no Q1 strategic goal above — it's a signal-engine addition, not
  monetization/retention — but was scoped and built as a modular,
  feature-flagged extension of the existing Signal and Regime Engine rather
  than deferred, per the addendum's explicit directive. Delivered: the method
  Confluence Layer and Sara Sniper Strat Confluence Layer
  (`lib/signals/confluence/`), wrapping GSPS's existing, already-authorized
  the method techniques (`lib/gann/`) and STRAT pattern taxonomy
  (`lib/strat/patterns.ts`) rather than inventing new numerology or scenario
  rules — the addendum explicitly forbids inferring undocumented "personally
  sourced" logic, so the addendum's own net-new Material Number/Harmonic Node
  classification stays `notImplemented`, pending an authorized written
  specification. Both modules are additive confluence factors only: never a
  sole signal, never able to override a safety/account/eligibility gate. See
  `docs/GANN_SARA_CONFLUENCE.md`.)* *(Follow-up, 2026-09-16/17, out-of-phase
  project-owner direction, documented here 2026-09-20: the "method-grounded
  platform" and "the method's author precedence" standing principles were adopted
  (AGENTS.md), driving a platform-wide audit of non-method substance. Outcomes:
  `adxTrendStrength` (Wilder's ADX) discarded outright as a scored criterion
  with no the method lineage (PR #236); its two remaining regime/range-state
  consumers replaced by `lib/gann/trendStrength.ts`'s 3-day/9-day swing-chart
  read; trade-plan entry pricing moved off the STRAT bar-sequence trigger
  onto the method's own swing-crossing + lost-motion rule
  (`lib/gann/entryTrigger.ts`), the largest single method-grounding change to
  date since it drove every trade plan's entry price and position size, not
  just one scored point; an eight-item orphan-module audit wired up
  `lib/risk/position-limits.ts` and `lib/risk/cooldown.ts`'s
  always-permitted-actions rule, among others; and a live-weights incident
  was found and fixed where a stale, superseded `learning_models` database
  row was silently overriding the uniform `DEFAULT_CRITERION_WEIGHTS`
  decision in production. `patternArmed` (the STRAT taxonomy's remaining
  scored-criterion use) was the one open item from this audit; it was closed
  the same day, renamed `entryTriggerArmed` and moved onto
  `lib/gann/entryTrigger.ts` (AGENTS.md, "method-derived AND measured"). This entry exists specifically
  because AGENTS.md's "update ROADMAP.md in the same PR" rule was not
  followed at the time; nothing here reflects new work done today.)*
- **Portfolio analytics dashboard** *(shipped 2026-08-18, PR #83 — carried
  no roadmap update at the time, corrected here 2026-09-08)* — win/loss ratio,
  Sharpe ratio, max drawdown, monthly/quarterly P&L, and performance by
  pattern type, on the Portfolio page (`components/portfolio/analytics-dashboard.tsx`,
  mounted at the bottom of `app/(app)/portfolio/page.tsx`) against four SQL
  functions from migration `0023_portfolio_analytics.sql`
  (`get_performance_metrics`, `get_pnl_by_period`, `get_performance_by_pattern`,
  `get_equity_curve`, locked down to `security invoker` in `0025`/`0028`/`0031`)
  behind `GET /api/portfolio/analytics`. Pattern type is `trade_logs.signal_called`.
  Sharpe ratio and max drawdown are computed client-side
  (`lib/portfolio/equity-metrics.ts`) from the equity-curve rows, since the SQL
  function returns them `null` by design ("calculated separately for now").
- **Scan history** *(shipped 2026-08-27, direct request)* — a "History" tab
  on the Scanner page (alongside Universe and Intraday, which gained a tab
  switcher to make room) showing every past manual scan's symbols next to
  their current tracked status, so a user who scanned a batch can come back
  later and see what's moved between Execute/Watch/Reject. Built on schema
  that already existed but was never wired up: `public.scan_results`
  (migration 0001) now actually gets written to from `/api/batch-scan`, and
  "current status" is read live off `public.active_monitors` (migration
  0036) — the entitlement notification system's own WATCH/EXECUTE/
  INVALIDATED tracker, which was already being kept current by every scan
  for a profile but had no user-facing view. No new scan is run to answer
  "has this changed"; a symbol with no monitor history (most often a Reject
  that hasn't since become a real setup) is shown as untracked rather than
  guessed at. New route `/api/scan-history`; new module `lib/scanner/history.ts`.
  *(Correction, 2026-09-08: "kept current by every scan for a profile" was
  never actually true. `docs/GSPS_TIER_ENTITLEMENT_SPEC.md`'s "Eligible
  monitor sources" names six sources; only `manual_dashboard` and the two
  scheduled morning-scan sources ever called `evaluateMonitor` as of this
  entry's original 2026-08-27 ship date — single-ticker scans (`/api/scan`)
  and Expert/Wall Street intraday scans (`/api/intraday-scan`) were both
  spec-eligible and both silently absent, so a symbol seen only through
  either one could sit on this tab as permanently "untracked" even after
  becoming a real Execute setup. Direct report traced this back from a
  mismatch between this doc's own claim and `app/api/intraday-scan/route.ts`
  never calling `evaluateMonitor`/`fanOutForProfile` anywhere in the file.
  Closed both: `/api/scan` now records a `scan_executions` row (source
  `single_ticker`, migration `0062` — the check constraint never allowed
  that value before) and calls `evaluateMonitorsAndNotify`, same as
  `/api/batch-scan`. `/api/intraday-scan` now does the same for a signed-in
  user's own on-demand scan only (source `intraday`, candidate state always
  `EXECUTE` — an intraday alert is a confirmation of a move already made,
  not a pending setup, so it has no earlier WATCH state to occupy), via
  `evaluateMonitor` directly rather than the full notify path, since an
  on-demand check is the user looking, not the market moving, and intraday
  already has its own separate email pipeline for real moves
  (`notifySubscribedUsers`, system-scan only). The system-scan (cron) path
  is deliberately still not wired: it has no single profile to attribute a
  monitor write to, and fanning a per-alert monitor evaluation out to every
  entitled user on a job that polls every few minutes on GitHub Actions is a
  real cost/architecture decision (how many users, what it does to the
  route's `maxDuration` budget) left open rather than made silently inside
  a doc-comment fix — a candidate for a dedicated Q1 follow-up. `guided` and
  `automation` remain intentionally unwired, per `app/api/guided/route.ts`'s
  header and this file's own "Deliberately NOT wired" note elsewhere; they
  were never part of this correction's scope.)* *(Follow-up, 2026-09-23,
  direct request: this system-scan cron gap is now closed.
  `app/api/market-scan/route.ts`'s cron path (`.github/workflows/full-market-scan.yml`,
  every 15 minutes through the session) now fans its qualifying setups out
  to every entitled profile the same way the five `lib/entitlements/
  scheduled-scan.ts` jobs already did — `lib/entitlements/scan-fanout.ts`'s
  `fanOutToAllProfiles`, factored out of that file's own per-profile loop so
  both callers apply identical entitlement/monitor/notification rules. This
  route needed its own `scan_executions.source`
  (`scheduled_full_universe_scan`, migration `0076`) rather than reusing one
  of the five existing sources: those are idempotent once per market date
  via a partial unique index, correct for a job that runs once a day, but
  wrong for this route's 15-minute cadence — each cron invocation gets its
  own `scan_executions` row instead, relying on `evaluateMonitor`'s existing
  cooldown to prevent flapping/over-notifying on repeated same-state
  re-evaluations, the same protection every other repeated-scan path here
  already leans on. Deliberately scoped to the authenticated cron
  invocation (`GET`) only, never the signed-in user's manual "Refresh scan"
  click (`POST`) — a single user's click must never fan monitor transitions
  and notifications out to every other profile in the system. The
  cost/architecture question this note originally raised ("how many users,
  what it does to the route's `maxDuration` budget") is resolved by
  precedent, not new analysis: the five `scheduled-scan.ts` jobs already run
  a full scan *and* a full profile fan-out inside the same 60s ceiling in
  production today, at current usage scale — see that file's own comment
  ("With a single active user, the extra scans/day add negligible request
  volume"). Revisit if concurrent usage grows enough that per-profile
  fan-out cost becomes the binding constraint rather than the scan itself.)*
  Distinct from BACKLOG.md's unchecked "Saved scan criteria/watchlists" item,
  which is about re-running a saved *configuration*, not reviewing past
  *results*. *(Closed 2026-09-23, direct request: `scan_criteria_presets`
  (migration `0075`) lets a user name and reload a Universe-tab search —
  selected industries plus custom symbols — via `/api/scan-criteria` and
  `components/scan/saved-searches.tsx` on the Scanner page's Universe tab.
  Distinct from `watchlists` (bare symbols) and `saved_setups`/
  `setup_folders` (migration 0058, a scored trade-plan snapshot): this saves
  the scan configuration itself.)*
- **Home dashboard universe coverage + intraday tracking — continuation of
  this same coverage-gap thread, 2026-09-17, direct report.** The Home
  dashboard's Buy/Sell setups cards were consistently thinner than a manual
  Universe-tab scan over the same big-cap population, despite both paths
  sharing the identical scoring engine and thresholds. Root cause: every
  scheduled/cron scan call site (`app/api/market-scan/route.ts`'s two
  crons, and the three `lib/entitlements/scheduled-scan.ts`-based jobs) had
  been left at `runMarketScan()`'s bare default (`universeTop=100`) instead
  of anything wider — and per `resolveUniverse` in `lib/marketScan.ts`, that
  100-symbol budget is filled by a same-day "most actives" pool (often
  small, volatile names) *before* the curated ~600-symbol large-cap universe
  is ever reached, so the scheduled runs feeding the dashboard were drawing
  from a narrower, less relevant pool than a user's own manual scan. Fixed:
  a new `FULL_UNIVERSE_TOP` constant (700, under `MAX_COARSE_UNIVERSE`'s 750
  ceiling) is now passed explicitly at every full-universe scan call site,
  so the dashboard draws from the same big-cap population a manual scan
  does — `rank()`'s existing sort-by-score-then-slice-to-`perSide` logic
  needed no change to surface only the highest-scored setups from the wider
  pool.
  Two further, related gaps closed in the same pass, per direct follow-up
  direction: first, the 9:45 AM first-90min scan left a roughly 7.75-hour
  gap (9:45 AM -> 5:30 PM ET) with no full-universe scan at all during the
  regular session — two new scheduled scans, `/api/scans/midday` (~11:00 AM
  ET) and `/api/scans/afternoon` (~2:00 PM ET), close it, reusing the same
  `runScheduledScan` plumbing (migration `0070` widens `scan_executions`'
  and `active_monitors`' source check constraints for the two new source
  values). Every scheduled scan — not only the two new ones — now also
  persists its top-`perSide` results to `daily_scans` (previously only the
  two `/api/market-scan` crons did), so the dashboard's primary cards
  actually refresh at every scheduled checkpoint rather than the historical
  2x/day cadence a stale code comment in `app/(app)/dashboard/page.tsx` had
  been describing as already true. Second, a tracked `active_monitors` row
  could previously only be invalidated by a later full scan happening to
  re-evaluate that exact symbol and read back Reject — with hours between
  scans, a setup that had already broken its stop could sit on the
  dashboard as Execute long after it stopped being one. `/api/monitors/
  invalidation-sweep`, on its own twice-hourly (:15/:45 past the hour,
  market hours only) GitHub Actions schedule
  (`monitor-invalidation-sweep.yml`), closes this with one live price fetch
  per distinct tracked symbol — never a full rescan — checked against that
  monitor's own stop via the same `isInvalidatedByStop` check
  `lib/dailyScans.ts` already applies at read time.
  *(Same pass also fixed a pre-existing, unrelated bug found while widening
  `active_monitors_source_check` for the two new sources: that constraint
  had never actually been widened when migration `0062` added
  `'single_ticker'` to `scan_executions` — despite this doc's own
  2026-09-08 correction above describing that fix as closing the gap for
  `/api/scan` — nor when `0068` added `'scheduled_first_90min_scan'`. Both
  values have been silently failing their `active_monitors` insert/update
  since. Migration `0070` adds both alongside the two new sources.)*
- **Push (phone) notifications — noted as backlog, not built.** Requested
  alongside the above; investigated and confirmed there is no push channel
  today (`dispatchNotificationDelivery` in `lib/entitlements/delivery.ts`
  explicitly rejects every channel but `"email"`, and there is no service
  worker, manifest, or push SDK anywhere in the repo). Reaching a phone for
  real needs either a PWA web-push pipeline (service worker + VAPID keys +
  a subscription table + a real `"push"` branch in `dispatchNotificationDelivery`)
  or the Q3 native mobile app already on this roadmap (line ~232) — both
  meaningfully larger than this PR's scope, so left for a dedicated
  follow-up rather than built partially here.
- **Conditional orders** — stop-loss and take-profit on any order; the
  foundation for Q2 bracket orders. *(2026-09-08: most of this was already
  built — `lib/trade/place-order.ts`'s `attachLevels` has staged a
  stop-loss/take-profit pair at order submission since the protocol-exit work
  (migration `0009`), executed by the same poll-driven exit managers
  (`lib/trade/exit-manager-sim.ts` paper, `lib/trade/exit-manager.ts` live)
  that drive every other staged exit. The gap was that a position opened
  *without* levels attached at entry — a plain market order, a Guided fill
  with none to attach — had no way to get protected afterward. Closed:
  `lib/trade/attach-protocol-exit.ts` + `POST /api/positions/protect` attach
  a stop-loss/take-profit pair to an already-open equity position, reusing
  the same `planProtocolExit`/`checkBracket`/`protocol_exits` plumbing
  `attachLevels` uses, so the position is picked up by the existing exit
  managers with no new poll or cron. Surfaced on the Portfolio page as a
  "Protect" action on an unprotected equity leg, and a "Stop $X · Target $Y"
  / "Unprotected" line on every leg (`components/portfolio/open-positions.tsx`,
  `lib/portfolio/blend.ts`). Paper-only and equity-only, same scope as
  `attachLevels`; no schema change needed, since `orders`/`positions`/
  `protocol_exits` already carried every column this needed. One working
  plan per symbol at a time — attaching again while a plan is working is
  refused rather than replacing it.)*
- **Improved onboarding** — glossary integration, pattern education,
  guided paper-trade walkthrough. *(First-run tour shipped 2026-08-19: a
  spotlight walkthrough that auto-launches once per account and covers every
  destination in plain English, plus `/welcome` as a permanent, re-readable
  version of the same content. Illustrated throughout by a frozen after-hours
  SPY snapshot, labelled as saved rather than live on every figure. Glossary
  integration shipped — corrected 2026-09-09, this bullet previously read it
  as open after it was already built: a dedicated `/glossary` page
  (`components/glossary.tsx`, `components/glossary-term.tsx`) linked from
  nav, Settings, the onboarding tour, the dashboard novice-home summary, the
  chart pane, the order ticket, and scan cards. Pattern education remains
  open.)* *(Closed 2026-09-23, direct request. Checked what already existed
  before writing anything new: the five STRAT reversal/continuation
  patterns already had glossary entries (the "Reversal & continuation
  patterns" group), and `components/scan/pattern-education.tsx` already
  gave a per-signal explainer once a pattern armed — so "pattern education"
  wasn't actually absent, just incomplete one level up. The Signal and
  Regime Engine's four states (`lib/signals/types.ts`'s
  `SCANNER_STATE_META` — Trend Pullback, Trend Breakout, Confirmed
  Reversal, Range Reversion) had only a one-line `purpose` string used
  inline in the score breakdown UI, with nowhere a novice could browse what
  they mean independent of an active scan result. New glossary group
  surfaces that same existing `purpose` copy — no new claims written, just
  made findable. Also added `components/glossary.test.tsx`, asserting
  every `<GlossaryTerm>` cross-reference used elsewhere in the app
  (`PATTERN_GLOSSARY_TERM`'s pattern names, now also the four state labels)
  resolves to a real glossary entry — nothing enforced that before, and the
  near-miss while building this (almost re-adding the five pattern terms a
  second time, which would have collided on their shared anchor id) is
  exactly the class of drift it now guards against.)*
- **Guided Decision Mode** *(shipped 2026-08-17)* — one recommended action per
  symbol, sized from a per-trade risk cap, executed through a single
  confirmation. Paper-only, long-only, Execute-verdict only, with daily/weekly
  trade caps and a deployed-capital ceiling. Every recommendation shown is
  logged so its expectancy can later be measured against the Backtest tool.
  See `docs/GUIDED_DECISION_MODE.md`. Shipped alongside a platform-wide
  liquidity floor on every scan (price ≥ $5, average volume ≥ 500k shares, or
  the dollar-turnover equivalent for crypto). *(Per-trade dollar budget added
  2026-08-21: the risk/portfolio ceilings are percentages of the $100k paper
  account, which sized recommendations correctly but in dollar amounts no one
  trading real money in the low hundreds could act on. A flat notional cap —
  $250 default, editable down to $50 or off — now applies alongside them, on
  by default. Direct response to a novice-friction report against the shipped
  UI; no separate low-capital tool was built, since the fix is a fifth sizing
  ceiling on the existing engine, not a different one.)* *(2026-08-19)*
  Followed up with a core-engine change (not Guided-Mode-only): large-cap
  stocks now get a wider stop-loss leeway and ceiling (`lib/strat/large-cap.ts`,
  `lib/strat/levels.ts`), so an ordinary swing on a mega-cap name doesn't clip
  the stop before the setup can move, and the wider risk-per-share also
  shrinks the share count needed at a given risk budget — compounding with
  the dollar budget above. This touches every scan and the score, not only
  Guided Mode, and is unmeasured against the backtest replay as of this
  writing — see `docs/BACKTESTING.md`.
- **Novice Risk, Account & Cooldown Engine** *(2026-08-28, out-of-phase,
  direct request)* — a pure-logic risk engine, independent of Guided Mode's
  own fixed caps (`lib/guided/config.ts`): bounded dynamic-risk sizing across a
  four-band Novice risk ladder (base/A-tier/A+/exceptional A+, 1.00%-1.75%,
  absolute 2.00% ceiling), a weighted user execution score, an eight-state
  circuit breaker (normal → entry pause → warning → soft/hard cooldown →
  critical/emergency lock → severe override) driven by three independent
  loss metrics (48h loss, start-of-day loss, 30-day rolling high-water
  drawdown), cooldown action-gating that never blocks a stop/TP/reduce/
  close/cancel and cannot be overridden by a paid tier, and a reset checklist
  gate before new entries resume — see `lib/risk/*` and
  `supabase/migrations/0042_novice_risk_cooldown_engine.sql`. This is the
  engine this roadmap's Q2 "Risk dashboard" item (line ~320) was scheduled
  to build; it landed now because it was asked for directly, not as a
  reprioritization, and Q2 planning should treat sizing/circuit-breaker logic
  as done and scope that item down to the UI and correlation-detection work
  still open. *(Same day, follow-up: confirmed by direct request that this
  engine's rules must never apply to paper trading, so it is deliberately
  NOT wired into Guided Mode or any other simulated-account path. The one
  seam it is wired to is `lib/trade/place-order.ts`'s `mode: "live"` branch —
  which still hard-refuses every live order today, since GSPS has no live
  execution path yet — reading real net liquidation value from a linked
  SnapTrade account (`lib/risk/live-account.ts`; `alpaca_live` has no
  per-user balance reader yet and fails closed rather than guessing) and
  persisting circuit-breaker state against real equity history
  (`lib/risk/service.ts`, `supabase/migrations/0043_risk_live_equity_snapshots.sql`).
  No live account is actually gated today because no live order can be
  placed at all yet, but the gate is real, tested, and will take effect the
  moment live execution replaces that placeholder refusal.)*
- **Live order execution (Alpaca)** *(2026-08-28, out-of-phase, direct
  request; compliance/counsel review confirmed cleared by the requester)* —
  `lib/trade/place-order.ts`'s `mode: "live"` branch now actually submits to
  a user's own connected Alpaca live account rather than hard-refusing.
  Equity only (no live options — that infrastructure doesn't exist);
  the entry carries a single full-size stop rather than a full bracket, with
  profit tranches placed once it fills — this mirrors, rather than
  duplicates, the design `lib/trade/exit-manager.ts` already committed to
  (see its header, "Why the exits aren't a bracket on the entry").
  New: `app/api/alpaca/connect-live` (stores a user's own API key/secret,
  verified against `/v2/account` before saving, encrypted at rest — the
  credential seam `lib/risk/live-account.ts` and `lib/trade/place-order.ts`
  were both already built expecting but nothing populated) and
  `lib/brokers/live-creds.ts` (the per-user reader). `lib/risk/live-account.ts`
  now prefers a connected live Alpaca account's real equity over SnapTrade's
  (SnapTrade has no order-placement integration in this app — informational
  only). The Novice Risk & Cooldown Engine gate runs before every live
  submission, using that real equity.
  Also wired three real-broker modules that existed fully built and tested
  but had never been called by any route — `lib/trade/exit-manager.ts`
  (`manageProtocolExits`), `lib/portfolio/reconcile.ts`
  (`reconcilePositions`), `lib/portfolio/trade-log-settle.ts`
  (`settlePendingTradeLogs`) — via a new `lib/trade/live-sync.ts`, called
  from `GET /api/orders` alongside the existing paper-simulator sync pass
  (reported separately, as `liveSync`, never merged into the paper
  `sync`/`exits` fields). Fixed a latent bug this surfaced: `protocol_exits`
  reads in both exit managers were unscoped by `mode`, which was harmless
  while only paper rows existed and would have cross-matched a live plan
  against a paper close (or vice versa) the moment both existed for the same
  user — both now filter on `mode`.
  Scope not covered by this pass, called out rather than silently gapped:
  live options trading; counting live entries toward the circuit breaker's
  `entry_pause` state (no live order history to count from yet, so only the
  loss/drawdown-driven states can trigger on a live account today); a
  portfolio/orders UI that visually distinguishes live rows from paper ones
  (both already carry a `mode` column and render together); a per-user kill
  switch specific to live trading (the existing global `TRADING_DISABLED`
  env var still covers every order, live included). *(Follow-up, 2026-09-23,
  direct request: the orders half of this was already done by PR #252's
  `components/portfolio/order-rows.tsx` `LiveBadge`. The
  positions half is now done too, and in the same PR fixed a real bug this
  gap had been masking: `lib/brokers/simulator.ts`'s
  `getOpenPosition`/`listOpenPositions` — the paper-trading simulator's own
  position readers — never filtered by `positions.mode`, so a user who also
  held a live position would have had it silently swept into every one of
  their reads: `/api/portfolio`'s paper equity calculation, and
  `/api/positions/close`'s "which position am I closing" lookup, despite
  that route's own comment asserting "every position here is paper." A live
  position could in principle have had its database row flattened by the
  paper simulator's `closePositionSim` without ever placing a real closing
  order at the broker — a data-integrity risk, not merely a missing badge.
  Fixed: both functions now filter `.eq("mode", "paper")` explicitly (every
  current caller is paper-only already, so this changes no legitimate
  behavior — see the functions' own updated header comment); a new
  `listLiveOpenPositions` reads the live-mode rows separately, merged into
  `/api/portfolio`'s `blendedPositions` for read-only display via a `mode`
  field now threaded through `RawPosition`/`EquityLeg`/`OptionLeg`
  (`lib/portfolio/blend.ts`) — never into the paper `equity`/`cash`/
  `buyingPower` numbers, which are computed from the paper-only rows exactly
  as before. `components/portfolio/open-positions.tsx` renders the same
  `LiveBadge` treatment as orders, and hides the Protect/Edit/Close action
  buttons on a live leg (none of those routes are live-wired here yet)
  rather than showing them wired to nothing.)* *(Follow-up, 2026-09-23,
  direct request: `entry_pause` now counts live entries. Live order
  placement shipped in this same initiative months before this fix — see
  above — so `lib/risk/service.ts`'s header comment claiming "no live order
  history to count from yet" was already stale at the time it was written;
  `entry_pause` could never trigger from live trading as a result, only from
  the loss/drawdown-driven states. Fixed: a new
  `countLiveEntriesOpenedToday` (`lib/risk/service.ts`) counts this user's
  `positions` rows with `mode = 'live'` and `opened_at` since midnight ET —
  a position row, not an order row, since a position is only created on an
  actual fill (rejected/canceled orders correctly don't count).
  `lib/trade/place-order.ts`'s live branch now calls it and passes the real
  count into `evaluateLiveCircuitBreaker` instead of a hardcoded `0`.)*
  *(Follow-up, 2026-09-23, direct request: the per-user kill switch now has
  a UI. The mechanism already existed —
  `broker_connections.status`/`lib/brokers/live-creds.ts`'s
  `readLiveAlpacaConnection` already required `status = 'active'` before
  every live order, and `/api/alpaca/connect-live`'s `POST`/`DELETE` already
  implemented connect and soft-disable (`status = 'disabled'`) — but nothing
  in the app ever called that route: no Settings section, no button,
  nothing. `lib/trade/kill-switch.ts`'s own header already named this gap
  ("Per-user kill switches need a column and a policy, and they land with
  the per-user connection work"). New `components/settings/
  live-trading-settings.tsx`, on the Settings page: shows connection status,
  a minimal connect form (API key/secret, verified against Alpaca before
  saving — the existing `POST` behavior), and a confirm-gated "Pause live
  trading" button that calls the existing `DELETE`. Pausing disables the
  connection, so every subsequent live order is refused the same way as
  before connecting — it does not cancel a resting broker order or close an
  open position, the same carve-out the global `TRADING_DISABLED` switch's
  own docs already state for protective actions. Also added a `GET` to that
  route (connection status was previously unreadable by any caller) and
  fixed the settings page to have a live-account section at all — before
  this, a live-connected user had no way to see their live-trading state
  anywhere in Settings.)*
- **Market Universe, Data Quality & Account Constraints engine** *(2026-08-29,
  out-of-phase, direct request)* — a pure-logic engine, `lib/universe/*`,
  implementing the "Market Universe, Data Quality & Account Constraints"
  spec pack's exact `novice_eligible`/`trade_qualified` boolean formulas:
  market-cap ($10B floor), Novice-tier liquidity ($250M average daily
  dollar volume — stricter than and independent of the platform-wide
  liquidity floor in `lib/scan/liquidity.ts`), price/fractional
  accessibility, spread, event-risk, volatility, and data-quality filters,
  plus a leveraged/inverse-ETF prohibited-class gate and the spec's small-
  account mechanics (staged-exit feasibility vs. an all-in/all-out
  fallback, settled-funds/buying-power/cash-vs-margin/T+1/broker-
  restriction/allocation checks, and account-data-provenance labeling). See
  `docs/MARKET_UNIVERSE_DATA_QUALITY.md` for what composes with the
  existing Signal and Regime Engine and Guided eligibility rather than
  duplicating them, and the spec's market-expansion policy (no exporting
  these thresholds to options/futures/forex/crypto/commodities without each
  asset class's own engine). *(Same day, follow-up: wired into the live
  scan pipeline — every `lib/scanTicker.ts` call now computes
  `novice_eligible` from real, already-in-hand scan data (large-cap-list
  market-cap coverage, liquidity, price, volatility, and an earnings
  calendar) and publishes it on `ScanResult.noviceUniverse`, with no new
  provider fetch. By direct decision it is informational only: it does
  **not** gate `SignalGates.eligibleUniverse`/`liquiditySpreadPass`, because
  today's earnings-calendar coverage (~40 mega-caps) and large-cap-list
  coverage (top 500 of 893 by rank) would otherwise silently collapse which
  symbols the Signal and Regime Engine's Trend Pullback/Breakout/Confirmed
  Reversal states can ever call tradeable down to a few dozen names — a
  scanner-wide behavior change, not a wiring change. See
  `docs/MARKET_UNIVERSE_DATA_QUALITY.md`'s "Why informational, not gating"
  for the reasoning and what closing the coverage gap would take.)* *(2026-08-30,
  follow-up, direct request: wired into Guided Decision Mode.
  `lib/guided/eligibility.ts`'s `assessEligibility` now also requires
  `result.noviceUniverse?.eligible`, failing closed on a `ScanResult` built
  outside `scanTicker`. Unlike the scanner-wide gating held back above, this
  one was decided and accepted on purpose: Guided already narrows hard on
  its own and already treats "nothing to show" as a correct answer, and
  showing only a `novice_eligible` symbol is the literal purpose the engine
  was specified for — so the same ~40-mega-cap/top-500-large-cap coverage
  gap now also means Guided may recommend nothing on days it previously
  would have. See `docs/MARKET_UNIVERSE_DATA_QUALITY.md`'s "Guided Decision
  Mode composition".)*
- **Novice → Pro tier promotion** *(2026-08-29)* — behavioral eligibility
  gate for the Novice-to-Pro (`PRACTICE`→`STANDARD`) tier step, per the
  "Tier Access, Promotion & User Experience" spec pack (draft implementation
  directives; still requires securities/compliance counsel review before
  live personalized recommendations or execution — this PR is server-side
  policy plumbing, not that review). Directly serves this phase's paid-tier
  launch: Pro/Standard has no Stripe price (see
  `docs/GSPS_TIER_ENTITLEMENT_SPEC.md`), so this is the actual gate on who
  gets there. Built:
  - `lib/promotion/config.ts` + `supabase/migrations/0046_tier_promotion_policy.sql`
    (`promotion_policy_values` / `promotion_policy_change_log`) — every
    threshold from the spec's "Promotion readiness model" table is a
    remotely configurable value with an auditable change log, per the pack's
    explicit instruction not to hard-code them into UI components.
  - `lib/promotion/eligibility.ts` (pure) and `lib/promotion/readiness.ts`
    (aggregates real paper-trading history — `positions` where
    `mode = 'paper'` — into the eligibility inputs; reuses
    `lib/risk/execution-score.ts` for the process score). Two inputs are
    documented approximations rather than precise: stop adherence reads
    whether a stop was set at open (GSPS does not yet record whether an
    exit was the stop firing vs. a coincidental manual close), and the
    severe-risk-event check is realized closed-trade loss against the fixed
    paper starting balance, not a true equity-curve drawdown — paper
    accounts have no snapshot history the way `risk_live_equity_snapshots`
    gives live accounts. Both are flagged inline for whoever tightens them
    next.
  - `lib/promotion/promote.ts` — a promotion never applies immediately: per
    the spec's "not retroactively to defeat an entry cap," a request
    schedules `effective_at` at the next market open and only takes effect
    then. Applied lazily from `/api/promotion/status` on each read rather
    than a cron, since both of this project's Vercel Hobby cron slots are
    already spent (`docs/THIRD_PARTY_LIMITS.md`).
  - `lib/promotion/copy.ts` — the spec's required/forbidden wording as
    constants plus a targeted test, not a `scripts/check-banned-terms.mjs`
    entry (several forbidden phrases, e.g. "safe," are ordinary words
    outside this context).
  - `components/settings/promotion-settings.tsx` — a Settings-page readiness
    checklist and upgrade request, shown only to Novice accounts, using the
    neutral "you may be eligible" wording the spec requires and never
    appearing in response to a loss, cooldown, or lock.
  - **Follow-up (2026-08-29, same day):** built the two items originally
    deferred above.
    - The Novice-homepage summary (`components/dashboard/novice-home-summary.tsx`,
      shown on `/dashboard` only for `PRACTICE` accounts, above the existing
      scanner output rather than replacing it): market regime (a direct
      `lib/signals/regime.ts` read on SPY daily bars —
      `lib/promotion/market-regime.ts` — cheaper than running the full
      `scanTicker` pipeline for a benchmark the homepage doesn't trade),
      one best-qualified-plan-or-"No qualified setup" card (the
      highest-scored row already present in the dashboard's own bullish/
      bearish scan results — no new scan), an education card linking
      `/welcome` and `/glossary`, existing-position protection status, and
      cooldown status (`lib/promotion/novice-home.ts` plus
      `lib/risk/status.ts`, a new read-only accessor for
      `risk_circuit_state` — reads the *real* circuit-breaker row rather
      than inventing a parallel paper-trading cooldown concept; nearly
      every account reads "No active cooldown" today only because live
      trading has no execution path yet, per this same entry's earlier
      live-account gating).
    - The Pro intraday module's bounded gating logic
      (`lib/promotion/pro-intraday.ts`, fully tested): setups-displayed
      ceiling, new-entry/concurrent-position/consecutive-loss-pause/
      daily-loss-lock gating, and closed-bar (5/15/30-minute) entry
      confirmation — a genuinely separate module from
      `lib/scanner/intraday.ts`, not a shortened Novice swing timeframe,
      matching the spec pack's explicit instruction.
    - **Wired (2026-08-29, same day, by direct request):** confirmed with the
      user before reversing Phase 3F, then shipped. `lib/entitlements/policy.ts`
      gained `proIntradayModuleEnabled`, `true` only for `STANDARD` and
      deliberately not the same flag as `intradayScansEnabled` (which stays
      `false` for Pro, preserving Expert+'s original unrestricted-access
      decision). `app/api/intraday-scan/route.ts` now admits a Pro-bounded
      caller and applies the module's scan-side bounds: entry confirmation
      restricted to the module's allowed closed-bar lengths (5/15/30 minutes
      — in practice today only the scanner's 5-minute-bar alerts qualify,
      since it has no native 15/30-minute path), and a setups-displayed
      ceiling read from the user's own `intraday_alerts` history (no new
      table). `docs/GSPS_TIER_ENTITLEMENT_SPEC.md` got a matching correction
      note, same precedent as the automation-gate correction.
    - **Wired (2026-08-29, follow-up, direct request):** the entry/day,
      concurrent-position, consecutive-loss-pause, and daily-loss-lock gates
      in `lib/promotion/pro-intraday.ts`'s `canEnterNewIntradayPosition` now
      have a live caller. Building that needed the piece flagged above as
      missing: a way to identify an order as "intraday-sourced" at
      placement time. `orders.intraday_sourced`
      (`supabase/migrations/0047_intraday_sourced_orders.sql`) is set only by
      a new "Trade this" action on the intraday alerts panel
      (`intradayTradeHref` in `lib/routes.ts`) — a manual ticket opened any
      other way is never tagged. `lib/promotion/intraday-gate-usage.ts` loads
      real `ProIntradayUsage` (today's entries, open positions, consecutive
      losses, today's realized-loss percent) from `orders`/`trade_logs`,
      scoped to the America/New_York trading day; a manual estimate (cash +
      cost basis of open positions, not a live mark) stands in for equity.
      `lib/trade/place-order.ts` calls the gate ahead of pricing, same as the
      kill switch and live circuit breaker, and — matching `lib/risk/cooldown.ts`
      — only ever blocks the entry, never a stop/target/reduce/close/cancel.
      Deliberately scoped to `STANDARD` (Pro) only, via
      `proIntradayModuleEnabled`: Expert/Wall Street's intraday access is
      unrestricted by design (this same entry, above), so gating their
      intraday-sourced orders through Pro's bounded module would silently
      narrow a tier that was explicitly decided to stay unbounded. The UI
      touchpoint (`components/scan/ticker-view.tsx` reads `?intraday=1&side=`,
      passed into `components/trade/order-ticket.tsx`) is available to every
      tier that can see the intraday alerts panel; only a Pro account's
      intraday-sourced order is actually gated by it — an Expert/Wall Street
      order carrying the same tag places exactly as it would untagged.
- **Three-path tier promotion** *(2026-09-25, direct request, fits this
  phase's monetization/retention goal directly)* — generalizes the
  Novice→Pro promotion gate above into a three-path model applied to
  **every** tier transition on the ladder (Novice→Pro, Pro→Expert,
  Expert→Wall Street): Curriculum completion, a demonstrated Track Record,
  or Pay Your Way, any one independently sufficient. See AGENTS.md's
  "Three-path tier promotion" section for the full three-question-mandate
  reasoning, the one mandatory shared component (the Wall Street capstone,
  required regardless of path), and where the Track Record thresholds come
  from. Built:
  - `lib/promotion/transitions.ts`, `trackRecordPolicy.ts`,
    `curriculumPolicy.ts`, `paths.ts` — the shared vocabulary, per-transition
    thresholds (asymmetric: easiest at Novice→Pro, hardest at
    Expert→Wall Street), curriculum-gate mapping, and the combinator that
    decides which of the three paths currently clear a transition.
  - `lib/school/curriculum.ts`/`curriculum-service.ts` — Academies 4-7
    ("Sharpening the Edge"/"Professional Toolkit"), advisory-only until now,
    gained a real consumer: completing all of them writes
    `tier_promotions_progress.curriculum_completed_at` for `pro_to_expert`,
    the Curriculum path for that transition. The academies and their lessons
    are unchanged; only what reading their completion means is new.
  - `lib/promotion/readiness.ts#gatherTrackRecordInputs` — adds a
    profitability metric (cumulative realized return, average realized
    R-multiple) deliberately kept separate from
    `lib/risk/execution-score.ts`'s behavior-only score, per that module's
    own "P&L must never feed execution scoring" rule.
  - `lib/billing/promotionPricing.ts` — pay-your-way pricing, approved by
    the owner 2026-09-25 (`APPROVED_PROMOTION_PRICING`) and not yet
    Stripe-activated (`isPromotionBillingEnabled()` stays false until the
    `STRIPE_PRICE_PROMOTION_*` prices exist), sized so it is always the worse
    deal than earning a tier for free: Novice→Pro $49 one-time; Pro→Expert
    $499 one-time + the standard subscription; Expert→Wall Street $1,499
    one-time + the standard subscription.
  - `supabase/migrations/0080_tier_promotion_three_paths.sql` —
    `tier_promotions_progress`/`tier_promotions_status`/`tier_promotion_purchases`,
    generalized across all three transitions. The original
    `promotion_progress`/`promotion_status` (0046) are left in place,
    unmigrated, and still read for Novice→Pro's existing Foundations flags.
  - `/api/promotion/paths/status`, `/api/promotion/paths/upgrade`,
    `app/(app)/promotion/page.tsx` — the new three-path UI, added alongside
    (not replacing) the existing Novice→Pro-only `/api/promotion/status`/
    `upgrade` routes and Settings-page card, which are untouched and still
    drive that transition's original behavior. Copy follows the ascension
    framing the project owner asked for (a genuine graduation out of a
    lower tier's constraints) within `lib/promotion/copy.ts`'s existing
    forbidden-phrase rule.
- **Validation, backtesting & audit metrics** *(2026-08-30, out-of-phase,
  direct request)* — required-performance-metric and versioning additions to
  the existing walk-forward backtest harness (`lib/backtest/*`), against the
  "Validation, Backtesting, Audit & Compliance Plan" spec pack (draft
  implementation directives; requires securities/compliance counsel review
  before live personalized recommendations or execution). This is a partial
  advance on this roadmap's Q2 "Backtesting engine" item, not a
  reprioritization of it: `lib/backtest/metrics.ts` adds average/median
  win, average/median loss, maximum loss, profit factor, and peak-to-trough
  max drawdown to every `BacktestReport` bucket; a `--slippageSensitivity`
  flag reruns a request at 3x cost-per-share and reports the expectancy
  delta; and `lib/backtest/strategyVersion.ts` gives every report a
  manually bumped version identifier per the spec's "freeze a strategy
  version" requirement. Monte Carlo simulation, a dedicated stress-test
  runner (earnings gaps, broad-selloff, volatility-spike, degraded-
  liquidity scenarios), full live-scan audit-trail persistence, and the
  compliance/legal workstream are explicitly **not** built here — see
  `docs/VALIDATION_BACKTESTING_AUDIT_COMPLIANCE.md` for what maps onto
  which existing engine and what Q2 planning should still scope in.
- **Referral program (minimal)** *(2026-08-19, out-of-phase)* — a per-user
  referral link (`/r/<username>`), click counter, and signup attribution,
  surfaced in Settings. Not named in this roadmap's Q1 initiatives — it was
  built ahead of schedule at explicit request, in service of this phase's
  retention goal (a reason to bring a friend back in) rather than as a
  reprioritization. No commission or payout model yet: that needs a
  compliance and payments decision this document doesn't make for it. If a
  paid referral program becomes a real initiative, it belongs here explicitly
  rather than continuing to live as a deviation note.
- **Protective actions exempted from the trading kill switch** *(2026-08-28,
  out-of-phase, forward-looking)* — the global `TRADING_DISABLED` switch
  (`lib/trade/kill-switch.ts`) previously refused every order-placing *and*
  position-closing request while set, including the dedicated "Close
  position" action. Every order this switch guards today is a paper trade, so
  this was not a live violation of the GSPS Product Constitution's
  "exits/reductions always available" principle — that principle governs live
  trading, which isn't enabled yet. Fixed anyway, ahead of live trading
  landing: `/api/positions/close` no longer calls the kill switch at all, and
  `placeSimulatedOrder` (`lib/trade/place-order.ts`) skips the halt for a
  sell that reduces/closes an existing long or a buy that covers an existing
  short, via the new `isProtectiveOrder` helper. New-entry orders are still
  blocked as before. Not named in this roadmap — small hardening ahead of an
  unscheduled dependency (live trading), not a reprioritization.
- **Mobile-responsive dashboard** — not a native app yet, but positions and
  alerts must be usable on phones and tablets. *(Verified 2026-09-23, direct
  request — "unconfirmed shipped" going in, since `docs/Q1_DAILY_PLAN.md`'s
  Sprint 4 schedules this for Sep 28–Oct 9, which hadn't started as of
  today, yet the codebase already had it built with no roadmap entry to
  show for it — a documentation gap, the same shape as the Portfolio
  analytics dashboard correction above.* Audited every major surface
  (`components/app/nav.tsx`, `app/(app)/dashboard/page.tsx`,
  `app/(app)/portfolio/page.tsx` + `open-positions.tsx`,
  `app/(app)/scanner/page.tsx` + `results-table.tsx`,
  `components/scan/ticker-view.tsx` + `candles.tsx` + `order-ticket.tsx`,
  `components/portfolio/analytics-dashboard.tsx`) rather than trusting the
  "unconfirmed" framing either way. Found comprehensive, consistently-applied
  responsive design already in place: `components/app/nav.tsx` gives phones
  (`< md`) a dedicated fixed bottom tab bar instead of the desktop top nav;
  `components/ui/table.tsx` — the shared primitive every dense table in the
  app uses — wraps every table in its own horizontal-scroll box
  (`scroll-x w-full min-w-0 max-w-full`) with a `sticky left-0` first column,
  specifically so a wide grid scrolls inside its own box instead of widening
  the page body (its own header comment states this explicitly); the same
  scroll-in-a-box pattern is independently applied to
  `analytics-dashboard.tsx`'s SVG charts and pattern table
  (`min-w-[480px]`/`min-w-[520px]` each wrapped in `overflow-x-auto`);
  `open-positions.tsx` goes further and renders genuinely different markup
  per breakpoint — a desktop table plus a separate `sm:hidden` mobile card
  layout; the dashboard, scanner, and ticker/chart+order-ticket pages all
  use mobile-first responsive grids that stack to one column below `sm`/`lg`
  and widen above it, with `flex-wrap` and `scroll-x no-scrollbar` toolbars
  where controls could otherwise overflow. `app/layout.tsx` sets a real
  `viewport` export (`viewportFit: "cover"` for notch/safe-area handling),
  without which none of the above would engage correctly on a real device.
  No fix was needed — searched specifically for the failure modes that would
  need one (unwrapped fixed pixel widths, missing viewport meta, dense grids
  with no mobile alternative) and found none outside an already-scrolled
  container. Not visually verified on a real device or browser at a mobile
  viewport in this pass — this environment has no authenticated Supabase
  session to render the signed-in app behind (same limitation Phase 7's
  entry above documents) — so treat this as a thorough static/structural
  audit, not a pixel-level QA pass.)*
- **Technical indicators (phase 1)** — SMA, EMA, RSI, MACD as chart overlays.
  Visible for analysis; not yet alert factors.
- **GSPS Automation — entry confirmation, plan-scoped Automation, live-only
  risk cascade** *(2026-08-31, out-of-phase, direct request: "GSPS
  Implementation Brief" single-source-of-truth spec pack, superseding two
  earlier automation briefs uploaded the same session)* — closes the
  scan-to-automation loop the "Live order execution (Alpaca)" entry above
  opened without any entry-confirmation gate. `lib/lifecycle/
  entryConfirmation.ts` adds a versioned break/retest/confirmation-move
  state machine and a hard `entryReady` gate: a touch, break, sweep, or
  indicator flip alone can never arm a plan for entry. `trade_plans` gains
  an `awaiting_entry_confirmation` state
  (`supabase/migrations/0053_entry_confirmation_lifecycle.sql`); scan-
  pipeline-created plans (`lib/entitlements/scan-fanout.ts`) now stop
  there instead of jumping straight to `armed`, are idempotent on a new
  `signal_fingerprint` unique index, and record the required
  `PLAN_AUTO_CREATED_FROM_QUALIFYING_SIGNAL` audit event.
  New Wall-Street-only, plan-scoped Automation
  (`automation_profiles`/`automation_events`/`order_intents`,
  `0051_gsps_automation_profiles.sql`; `lib/automation/service.ts`; UI
  section on `/automation`) — distinct from the pre-existing System
  Mastery-gated Automated Portfolio Manager, which is fully autonomous and
  not plan-scoped; both now coexist. A member deliberately activates paper
  or live automation against one already entry-confirmed candidate plan;
  the server resolves every order term from the plan, never from raw
  client input.
  New live-only per-trade loss cascade — 6/9/15/30% notification
  thresholds, a 50% pause/flatten/restrict — and stop widen/remove
  friction requiring a verified-email confirmation link
  (`lib/risk/live-trade-loss.ts`, `lib/risk/stop-override.ts`,
  `0052_live_trade_loss_policy.sql`), wired into the existing live-account
  sync poll (`lib/trade/live-sync.ts`) and gating new live entries
  (`lib/trade/place-order.ts`) — never paper trading.
  `lib/backtest/entryConfirmation.ts` gives backtests/forward tests the
  identical confirmation logic the live pipeline uses.
  Deliberately not built, documented rather than silently skipped in
  `docs/GSPS_AUTOMATION.md`: the brief's five named PSAR-alternative
  indicator modules (no PSAR exists anywhere in this repo to migrate away
  from, and building five new modules from scratch is a separate
  multi-week signal-engineering project — existing `lib/signals/states/*`
  already satisfies the versioned/evidence-gated intent under different
  names); phone/SMS delivery (no provider anywhere in this codebase, so
  every "verified email AND verified phone" gate in the brief is
  implemented as verified-email-only); GSPS School curriculum (a policy
  hook — a restriction flag plus a completion timestamp — with no course
  content, since no GSPS School product exists to gate against) *(2026-09-01,
  follow-up, direct request: `school_completed_at` now has a writer.
  `/school` (`lib/school/`) is a four-lesson, quiz-gated pilot — Live-
  Trading Risk Re-Certification, scoped to exactly this restriction-lift
  requirement, content versioned as code per `lib/education/patterns.ts`'s
  existing precedent rather than a new CMS schema. The broader GSPS School
  product — identity, audience beyond a restricted member, additional
  subjects, credentials, compliance, enrollment/payments — is unchanged and
  unestablished; see `docs/GSPS_SCHOOL.md`.)*;
  options/futures/forex/crypto automation (this pass is `us_equity` only);
  and automating a plan that hasn't yet cleared entry confirmation (queuing
  for a later automatic trigger needs a poller, which the Vercel Hobby
  2-cron/day cap makes a scan-cadence problem rather than a schedule —
  left as a follow-up) *(2026-09-01, out-of-phase, direct request: GSPS
  School — The Philosopher's Stone, a full eight-academy curriculum
  product (Foundations/Sharpening the Edge/Professional Toolkit/
  Systemization & Capital Stewardship, mapped to the existing Novice/Pro/
  Expert/Wall Street tiers) built on top of the pilot above, with its own
  gate writes into `promotion_progress` and a new server-side Wall Street
  checkout gate. This is not a Q1 initiative — it was requested directly
  and implemented out of sequence; no other Q1 item was displaced.)*.
- **Dashboard welcome banner, saved setups, chart pane glossary, typed price
  alerts** *(2026-09-01, direct request)* — four small UX items fitting this
  phase's "reduce friction"/"improved onboarding" goals, not a
  reprioritization:
  - `components/dashboard/welcome-banner.tsx` — a daily rotating message plus
    the current date/time in the viewer's own browser timezone (`Intl`,
    client-rendered; no new profile field).
  - Save a ranked buy/sell setup from the dashboard into a folder for later
    reference: `supabase/migrations/0058_saved_setups.sql` adds
    `setup_folders`/`saved_setups` (distinct from the existing `watchlists`
    table, which only tracks bare symbols, not a scored trade-plan snapshot),
    `app/api/saved-setups/*`, a bookmark button on every `ResultsTable` row,
    and `/dashboard/saved` to view/delete them.
  - A brief plain-English explanation of Trade levels/Candle stats/Structure
    levels/Volume pane/Extended hours, added above the existing "bars are ~15
    min delayed" disclaimer in `components/chart/candles.tsx`.
  - The existing drag-to-set chart price alert (`components/chart/candles.tsx`,
    client-side/localStorage only — no backend table) now also accepts a
    typed exact price next to the bell toggle, for a tick point chosen rather
    than dragged. Still not persisted server-side or delivered when the tab
    is closed; a durable, cross-device custom price-alert table remains
    unbuilt (see `maxCustomAlertRules` in `lib/entitlements/policy.ts`, an
    already-reserved entitlement limit with no table or UI behind it yet).
    *(Closed 2026-09-23, direct request. New `custom_price_alerts` table
    (migration `0077`, RLS owner-only), `/api/price-alerts` (GET/POST,
    enforcing `maxCustomAlertRules` for the first time), `/api/price-alerts/
    [id]`, and `/api/price-alerts?symbol=` (DELETE by symbol — the chart's
    toggle only knows the symbol, not an alert id). `direction` (`"above"`/
    `"below"`) is resolved once at creation from the live price then, so the
    delivery sweep has a stable crossing rule regardless of how price moves
    around before finally crossing it. `components/chart/candles.tsx`'s
    existing drag/typed-input alert UX is untouched and still works purely
    client-side; every one of its four write points (drag release, typed
    submit, bell-toggle create/clear) now also fire-and-forget syncs to the
    server, and the symbol-change load effect falls back to the server copy
    when local storage has nothing (a different device, or a cleared
    browser). Delivery: `/api/price-alerts/sweep`, cron-secret protected,
    one live price fetch per distinct alerted symbol (same shape as
    `/api/monitors/invalidation-sweep`), emailing
    `lib/notifications/resend-handler.ts`'s new `sendPriceAlertEmail` once
    per alert and marking it triggered so it never re-fires. Scheduled via
    `.github/workflows/price-alert-sweep.yml` (GitHub Actions — both Vercel
    cron slots are already spent), same `:15`/`:45` cadence as the
    invalidation sweep, not gated to trading days since a crypto alert can
    fire any day.)*
- **Automated Portfolio Manager — wired the engine up** *(2026-09-03,
  out-of-phase, production-integrity fix)* — `/automation`'s "Automated
  Portfolio Manager" toggle (`user_automation_profiles`, System Mastery
  only, shipped in PR #23) told every member who enabled it "Running
  hands-free — the engine manages entries, trailing stops, and exits," but
  no scan, cron, or worker anywhere in the codebase read
  `is_automation_enabled`/`risk_profile`/`directional_bias`/
  `volatility_trigger_value` to act on anything — flipping the switch wrote
  a database row nothing else consumed. A member could believe their
  account was being traded autonomously while nothing executed. Fixed by
  giving that profile a real, scheduled consumer:
  `lib/automation/portfolio-manager.ts` scans each enabled member's armed,
  entry-confirmed `trade_plans` not already automated, filters by
  directional bias and a volatility-trigger proxy (entry-to-stop distance,
  since this batch loop has no live tick feed to measure realized move
  against), sizes risk as a fixed percentage of paper equity per the risk
  dial (Passive 0.5% / Moderate 1% / Aggressive 2%), and activates each
  match through the existing plan-scoped `activateAutomationProfile`
  (`lib/automation/service.ts`) — the identical path a member's own
  deliberate click on `/automation` already takes, so every safety rail
  there (entry-confirmation gate, Wall Street entitlement re-checked live,
  server-resolved order terms, `automation_events` audit trail) applies for
  free. Scheduled via `.github/workflows/autonomous-portfolio-manager.yml`
  calling `/api/automation/portfolio-manager/run` (both Vercel Hobby cron
  slots are already spent; see `docs/THIRD_PARTY_LIMITS.md`). The
  "Active algorithmic deployments" card on the same page, previously
  hardcoded to always read "No active deployments yet" regardless of real
  state, now queries `automation_profiles` for real.
  Initially scoped to **paper mode only**, since this loop enters positions
  with no per-trade human click — a materially different risk profile from
  the plan-scoped flow's live mode, where a member opts into one specific,
  already-priced plan by hand *(2026-09-03, same day, direct request: "pre-
  establish the route" for live rather than block on a full review)* —
  `user_automation_profiles.execution_mode` (`'paper'`/`'live'`,
  `0060_autonomous_portfolio_manager_execution_mode.sql`) lets a member pick
  live the same way they already do on the plan-scoped flow, and
  `portfolio-manager.ts` honors it once
  `checkAutonomousLiveTradingAuthorized` (`lib/automation/
  autonomous-live-gate.ts`) actually authorizes it — a dedicated kill switch
  (`AUTONOMOUS_LIVE_TRADING_HALTED`, defaults halted) plus a
  `compliance_signoffs` ledger row (`0059_compliance_signoffs.sql`) that no
  code path inserts on its own, both required before a single live order
  goes out, with per-trade ($500) and rolling-24h ($1,500) caps specific to
  this loop enforced independently of the plan-scoped flow's own $50,000
  ceiling. See `docs/AUTOMATED_PORTFOLIO_MANAGER_LIVE_REVIEW.md` for exactly
  what flips the switch. Picking "live" today changes nothing about a
  member's real account — the loop keeps trading paper and says why in its
  run logs — until a live broker connection, the kill switch, and the
  sign-off record all exist.

### Dependencies

Notification provider (SendGrid; Twilio for SMS/push). Backtest framework
(local history replay). Supabase performance-query optimization.

### Outcome

Paid tier launches on an alert-based pricing model. First 20–30 paying users.
Portfolio analytics drives retention and trust.

---

## Q2 — Months 3–6: Differentiation & Scale Foundation

**Nov 2026 – Jan 2027**

### Strategic goals

- **Prove backtesting accuracy** — validate signals against history and improve
  scoring from the data.
- **Expand market coverage** — crypto, forex, and futures as separate scanners.
- **Scale safely** — infrastructure hardening, caching, and query optimization
  for 100+ concurrent users.
- **Deepen engagement** — advanced order types, strategy templates, an
  expanded indicator library for self-directed strategy testing, and the
  risk dashboard drive feature adoption.

### Initiatives

- **Backtesting engine** — walk-forward testing, Monte Carlo simulation,
  parameter sensitivity. Replay the scanner against 2 years of history; surface
  win rate and expectancy per pattern.
- **Advanced order types** — bracket orders (entry + stop + target), trailing
  stops, one-cancels-other (OCO), with live paper-trading support.
- **Crypto scanner** — separate scan queue for BTC, ETH, and major alts.
  Adapted timeframes (4h, 1d focus) on Binance data.
  *(Started 2026-10-22, on Alpaca's free crypto data rather than Binance: the
  daily market scan now scores every pair in `lib/scan/cryptoUniverse.ts` in
  full on each run, beside the stocks, and lists their buy setups under their
  own "Crypto" heading on the Buy list. Spot crypto can't be sold short at
  the broker, so sell setups are not listed. Built 2026-12-25: a weekend run
  every four hours (`lib/scan/weekendCrypto.ts`, migration 0173). The 4h chart
  was already in the chart's timeframe buttons. Guided Mode stays stocks-only:
  every pair's volume on the feed is far below its liquidity floors, measured
  2026-12-25.)*
- **Forex scanner** — major pairs (EURUSD, GBPUSD, …) with structural analysis
  on Oanda data.
- **Risk dashboard** — position-sizing calculator, max daily loss enforcement,
  correlation-based position warnings, VIX tracking.
- **Performance replay UI** — replay past scans, compare alerts across dates,
  see what would have been caught. **Built 2026-10-22** as the Scanner's
  "Past scans" tab; see `docs/SYNTHESIZED_ROADMAP.md` Part 5, Q2 item 5.
- **Expanded indicator library for self-directed strategy testing** — broaden
  the charting indicator set well beyond today's SMA/EMA/Bollinger/RSI/MACD
  (`lib/indicators.ts`, `/api/indicators`, `components/chart/candles.tsx`) so
  experienced traders can build and test *their own* strategies rather than
  being confined to the platform's. Project-owner direction, 2026-09-17.
  Candidates: Stochastic, ATR bands, Keltner, Donchian, OBV, VWAP variants,
  volume profile, configurable periods, and user-saved indicator presets.
  **Configurable periods and saved presets built 2026-10-23** (Q2 item 6 of
  `docs/SYNTHESIZED_ROADMAP.md`): every chart overlay and study takes the
  member's own periods, and up to 12 named presets keep a set of indicators
  with their periods (`lib/chart/indicatorParams.ts`,
  `/api/settings/chart-indicators`, stored in `settings.prefs`). A technique
  chosen on the order ticket still draws its own lines on its published
  periods, so a preset never moves a Strategy Mode's levels or ranking.
  Squarely a differentiation play — it converts the scanner from a single
  opinionated method into a platform a sophisticated user will stay on.
  **Deliberately non-method, and that is the point.** This is the one place the
  "method-grounded platform" principle in AGENTS.md yields by explicit design:
  these are analysis tools the user drives, not substance the platform asserts.
  The boundary that keeps both true — no indicator added here may feed a
  scored criterion, a signal gate, a trade plan, or any verdict GSPS itself
  issues. See AGENTS.md's "Audit outcomes" entry for the full reasoning, and
  do not let a future method-grounding audit strip these out. *(Note,
  2026-09-23: the TradingView-style custom-script/plugin system requested
  alongside "Strategy Modes" (Q1, out-of-phase, see that entry above) is
  scoped to land here rather than as its own initiative — see
  `docs/STRATEGY_MODES.md`'s "Custom-script / plugin system" section.
  **All four phases (the DSL + sandboxed-evaluator core,
  `lib/strategies/custom/`; the plugin registry + CRUD API,
  `supabase/migrations/0081_strategy_plugins.sql`, `/api/strategy-plugins`;
  the chart-plotting + level-generation hook, `lib/strategies/custom/plot.ts`,
  `/api/strategy-plugins/[id]/evaluate`, wired into
  `components/chart/candles.tsx` and `components/trade/order-ticket.tsx`;
  and backtesting, `lib/backtest/replayCustomScript.ts`,
  `/api/strategy-plugins/[id]/backtest`) built out-of-phase, direct
  request** — same precedent as the Q1 Strategy Modes entry above, a
  signal-engine addition built now at explicit request rather than waiting
  for this phase's window. **Authoring UI built the same way, out-of-phase,
  direct request:** `/settings/scripts`
  (`components/settings/custom-script-editor.tsx`), reachable from a
  plain-text link on the Settings page rather than the main nav — the CRUD
  API's own four phases never included a front end, so this closes that gap
  rather than leaving it for later.)*
- **Database optimization** — indexing for scan queries, caching for frequent
  chart requests, query-plan review.

### Dependencies

**Hard:** working backtesting engine (needed to understand signal quality);
crypto/forex data feeds; Redis cache on the Vercel Pro tier.
**Soft:** backtest results should feed back into alert scoring.

### Outcome

Backtest data supports public accuracy claims. Crypto/forex scanners broaden
the audience. Risk dashboard becomes a differentiator. 50–80 paying users.

---

## Q3 — Months 6–9: Mobile & Community

**Feb 2027 – Apr 2027**

### Strategic goals

- **Mobile-first users** — a native app captures on-the-go traders; push
  notifications drive engagement.
- **Community engagement** — shared watchlists, leaderboards, and trade
  journals build network effects.
- **Expand broker support** — Interactive Brokers and Schwab open access to
  larger accounts.

### Initiatives

- **React Native mobile app** — iOS and Android. Alerts, quick order entry,
  position viewing, chart browsing, notifications.
- **Trade journal & social** — notes on closed trades, shared watchlists,
  follow expert traders, opt-in public leaderboards.
- **Interactive Brokers API** — account linking, order execution, portfolio
  sync.
- **Sector & market breadth scanning** — sector rotation signals, put/call
  ratio analysis, market heat map.
- **Dashboard customization** — drag-and-drop widgets, saved layouts, custom
  themes (dark/light).
- **Alternative data** — news feed, sentiment indicators, macro calendars
  linked to alerts.
- **Email & in-app analytics** — weekly digest of top signals, performance
  summary, personalized recommendations.

### Dependencies

**Hard:** mobile framework choice (React Native vs. Flutter); App Store and
Google Play developer accounts.
**Soft:** community features need moderation and anti-spam guardrails.

### Outcome

Mobile drives a 2–3x increase in daily active users. Community features create
stickiness and word-of-mouth. 150–200 paying users.

---

## Q4 — Months 9–12: Enterprise & Scale

**May 2027 – Jul 2027**

### Strategic goals

- **Enterprise readiness** — multi-user teams, audit logging, and compliance
  reporting for small asset managers.
- **Automated trading** — execute strategies without manual intervention.
- **Data products** — API access for third-party integrations and white-label
  partnerships.

### Initiatives

- **Team & collaboration** — multiple users per account, role-based permissions
  (viewer/trader/admin), shared alerts and watchlists.
- **Compliance & audit logging** — complete trade audit trail, compliance
  reporting, tax reporting helpers.
  *Started early (2026-11-12, out of phase, on the owner's "continue on the
  roadmap"): the member's order audit trail is built. Portfolio's "Download
  audit trail (CSV)" exports every order with the plan behind it, the broker's
  answer and the close (`lib/audit/orderTrail.ts`, `/api/audit/orders`). The
  canonical decision record for every scan verdict waits until the scan
  pipeline is settled; compliance and tax reporting are not started.*
- **Automated trading (algo)** — simple rules (e.g. high-confidence alert → buy
  100 shares with a $1k stop), in both paper and live modes.
- **API & webhooks** — third-party alert delivery, custom integrations, data
  export; enables white-label.
- **Enterprise deployment option** — self-hosted guide for institutions; VPC
  peering for large brokers.
- **Performance optimization** — CDN for static assets, horizontal scaling,
  multi-region deployment.
- **Data & analytics marketplace** — anonymized aggregated signal data for
  quants and researchers.

### Dependencies

**Hard:** regulatory review (compliance, best execution); API design and
documentation.
**Soft:** traction from Q1–Q3 to justify the enterprise investment.

### Outcome

Enterprise tier launches (annual contracts, $5–50k). API enables a third-party
ecosystem. 300+ paying users, $50k+ MRR.

---

## Feature Priority Matrix

| Feature | Phase | Priority | Retention impact | Effort | Dependencies |
|---|---|---|---|---|---|
| Notification system | Q1 | Critical | Very high | 3 weeks | SendGrid, Twilio setup |
| Portfolio analytics | Q1 | Critical | Very high | 2 weeks | Historical trade data |
| Conditional orders | Q1 | Critical | High | 2 weeks | Alpaca API updates |
| Backtesting engine | Q2 | Critical | Very high | 4 weeks | Historical bars, scoring refactor |
| Crypto scanner | Q2 | High | High | 2 weeks | Binance integration |
| Risk dashboard | Q2 | High | High | 2 weeks | Position-sizing algorithms |
| Advanced order types | Q2 | High | Medium | 2 weeks | Alpaca API, order state machine |
| Mobile app (MVP) | Q3 | High | Very high | 6 weeks | React Native, stable backend APIs |
| Trade journal & social | Q3 | Medium | High | 3 weeks | Database schema extensions |
| IB integration | Q3 | Medium | Medium | 3 weeks | IB credentials, account linking |
| Automated trading (algo) | Q4 | Medium | Medium | 4 weeks | Order validation, risk controls |
| Team & RBAC | Q4 | Medium | Low | 3 weeks | Auth refactor, Supabase RLS |
| API & webhooks | Q4 | Low | Low | 3 weeks | API design, rate limiting, docs |

---

## Technical & Infrastructure Roadmap

### Data & analytics

- **Q1** — Historical performance query optimization; caching for scan results
  and portfolio snapshots.
- **Q2** — Backtest framework; event replay with configurable slippage and
  commissions; pattern-accuracy analytics pipeline.
- **Q3** — Distributed scanning (5000+ tickers/day); real-time tick ingestion.
- **Q4** — Data lake for aggregation; ML training pipeline; sentiment and news.

### Platform & reliability

- **Q1** — Upgrade Vercel to Pro (removes the 2-cron/day cap; still open —
  every cron slot workaround in `docs/THIRD_PARTY_LIMITS.md` is downstream
  of this staying unresourced); structured error logging (Sentry) — **done,
  2026-09-23**: `@sentry/nextjs` was already initialized in both
  `instrumentation.ts`/`instrumentation-client.ts` but never actually
  caught an error (no `onRequestError` hook, no `app/global-error.tsx`);
  both added. Inert until `SENTRY_DSN` is set on the deployment.
- **Q2** — Database indexing audit; query performance baselines; Redis cache
  for order and portfolio data.
- **Q3** — Horizontal scaling investigation; load-balancing design.
- **Q4** — Multi-region active-active; disaster recovery playbook; immutable
  compliance audit ledger.

### Security & compliance

- **Q1** — API key encryption rotation — **verified 2026-09-23, already
  done**: `lib/crypto.ts` (AES-256-GCM, dual-key `CREDENTIALS_ENCRYPTION_KEY`/
  `_PREVIOUS` fallback), `scripts/rotate-credentials-key.mjs` (idempotent
  re-encryption sweep of every `broker_connections` row), and the exact
  procedure in `SECURITY.md`, all already existed and are tested
  (`lib/__tests__/crypto.test.ts`). Deliberately a documented manual
  procedure, not a scheduled job: the first step (moving the Vercel env var)
  can't be automated from inside the app, so a human has to drive rotation
  regardless — the same reasoning key rotation of this kind generally
  follows. No code changed for this item. Rate-limit hardening — **partial,
  2026-09-23**: every `/api` route already sat behind `proxy.ts`'s blanket
  limiter (120/min default, 20/min for market-data-hitting scan routes) —
  broader coverage than "still open" implied. The real gap: no tier below
  that blanket default for the one class of route it's genuinely too loose
  for — `POST /api/alpaca/connect-live` (submits a broker API key/secret to
  be verified against Alpaca), exactly the shape an attacker would hammer to
  test stolen/guessed credentials or abuse Alpaca's API quota from GSPS's
  own IP. New tighter tier (5/min) for that route and `/api/snaptrade/
  connect`. Left "partial" rather than "done": this is still `lib/
  rate-limit.ts`'s documented Hobby-tier stopgap (in-memory, per serverless
  instance — the shared Redis store is the same Q2 dependency as the
  caching work above), and a broader audit of which other routes deserve
  their own tier wasn't attempted here.
- **Q2** — Penetration testing; SOC 2 Type I kickoff.
- **Q3** — SOC 2 Type I completion; compliance dashboard and audit log exports.
- **Q4** — SOC 2 Type II; GDPR and privacy controls; best-execution docs.

### Developer experience & testing

- **Q1** — E2E framework (Playwright) covering login, trade execution, alert
  delivery. **Verified 2026-09-23** (BACKLOG.md already marked this done;
  re-confirmed rather than trusted): `e2e/{login,scan,trade}.spec.ts`, 6
  tests total (`npx playwright test --list` enumerates cleanly in this
  session). Login and paper-trade execution are covered as scoped; alert
  delivery has no dedicated spec — narrower than this line's original
  scope, not previously called out as a gap. Still not wired into CI (needs
  a live Supabase project — `login.spec.ts`/`trade.spec.ts` persist real
  signups/trades, which the synthetic-data fallback can't stand in for);
  this session's own sandbox has the same limitation, so that gap couldn't
  be closed here either. Run locally or against a preview with
  `npm run test:e2e`.
- **Q2** — Integration tests for all data providers; broker API mocking.
- **Q3** — Load testing and capacity planning; performance benchmarking in CI.
- **Q4** — Chaos engineering; disaster recovery drills.

---

## Revenue & Growth Model

### Q1–Q2: foundation

Freemium. Free tier: 5 daily scans, no alerts. Premium ($29–49/mo): unlimited
scans, email/SMS alerts, portfolio analytics, advanced order types.

- Q1: 20–30 paying users (beta launch, early adopters)
- Q2: 50–80 paying users (backtesting builds trust)

### Q3–Q4: scale

| Tier | Price | Includes |
|---|---|---|
| Free | $0 | 5 daily scans, basic charts, paper trading |
| Premium | $49/mo | Unlimited scans, all order types, analytics, notifications |
| Professional | $149/mo | Crypto/forex/futures, API access, custom alerts, priority support |
| Team | $499/mo | Multiple users, audit logging, compliance reporting, white-label |

- Q3: 150–200 paying users (mobile launch)
- Q4: 300–400 paying users (enterprise tier, API partners)

### Secondary revenue (Q4+)

Data products ($5–10k/mo projected), API licensing ($2–5k/mo), broker affiliate
commissions ($1–3k/mo).

### Unit economics

12-month lean cost estimate: Vercel Pro $240, Supabase Pro $1,440, data
providers $3,600, notifications $2,400, monitoring $1,200, developer time
(founder + 1 contractor) ~$80,000. **Total ~$90k. Break-even at 150–200 paying
users on the premium tier.**

---

## Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Low product-market fit | Paying-user targets missed | Continuous user research; track NPS and retention cohorts; pivot to institutional/research tier if retail fails |
| Signal accuracy degrades at scale | More tickers, more false positives; backtest doesn't match live | Rigorous backtesting (Q2); per-pattern accuracy metrics; throttle alerts if false-positive rate >40% |
| Broker API changes or terms | Alpaca/SnapTrade/IB restrict access | Multi-broker strategy; monitor broker news; abstraction layer over broker APIs |
| Incumbents add similar features | TradingView/ToS add structural analysis | Compete on accuracy and ease of use, not feature count; community moat; deeper broker integrations |
| Vercel or Supabase outage | Users cannot trade during downtime | Monitoring and alerts; fallback DNS; Q3–Q4 multi-region; public status page |
| Funding needed before break-even | Runway ends short of 200 users | Lean spend discipline; break even on current infra by Q2; seek seed after Q1 traction |

---

## Execution Approach

### Cadence

Two-week sprints aligned to phases. Weekly stakeholder syncs. Bi-weekly user
research. Monthly review against the North Star metrics.

### Team model

- **Q1** — Founder (core product) + 1 contractor (backend/notifications).
- **Q2** — Founder + 2 contractors (backend, mobile); hire first full-time
  engineer if Q1 targets are met.
- **Q3** — Founder + 2–3 engineers (mobile push); consider part-time design.
- **Q4** — Founder + 3–4 engineers; add customer success for enterprise.

### Critical path

Notifications → unlocks paid conversion. Portfolio analytics → builds
retention. Backtesting → validates accuracy claims. Mobile → drives DAU.
Break-even gross margin by end of Q2.

### Decision gates

- **After Q1** — continue or pivot, on retention and revenue. Target: 70%+
  retention, 25+ paying users.
- **After Q2** — hire first full-time engineer, or bootstrap longer. Target:
  60+ paying users, 65%+ signal accuracy.
- **After Q3** — fundraise for the enterprise push, or stay independent.
  Target: 180+ paying users.

---

## Success Milestones

| Quarter | Done means |
|---|---|
| Q1 | Notifications deployed · portfolio analytics live · 25+ paying users · first-cohort retention 70%+ |
| Q2 | Backtesting live · crypto scanner operational · 60+ paying users · signal accuracy 62%+ |
| Q3 | Mobile app shipped (iOS/Android) · trade journal & social · 180+ paying users · 2–3x DAU from mobile |
| Q4 | Algo trading live · team features & RBAC · 350+ paying users · $50k+ MRR |

---

## Competitive Landscape

**Incumbents:** TradingView (charting and some alerts, weak on structural
analysis), Think or Swim (complex UI, no mobile parity), Finviz (screener, not
a scanner with alerts).

**Why GSPS wins:**

1. **Accuracy first** — 65%+ win rate backed by backtesting, vs. generic
   oscillators.
2. **Trader-centric risk** — position sizing, correlation warnings, max daily
   loss; rare in retail tools.
3. **Multi-broker** — Alpaca + SnapTrade + IB + Schwab; traders keep their
   broker.
4. **Transparency** — every alert carries an invalidation level and a next-move
   plan.
5. **Community** — shared watchlists, leaderboards, and journals create network
   effects that are hard to copy.

---

## Glossary

- **Backtesting** — Event replay simulating alert generation against historical
  OHLC data. Produces win rate, expectancy, and Sharpe ratio.
- **Pattern accuracy** — Share of alerts where price moved the expected
  direction by at least the minimum move size within 5 trading days.
- **Conditional orders** — Stop-loss and take-profit levels set at submission,
  executed by the broker when touched.
- **Bracket orders** — Entry plus simultaneous stop-loss and take-profit, with
  one-cancels-other logic.
- **Trailing stops** — A stop that moves favorably with price to lock in gains.
- **Walk-forward testing** — Train to date X, test X→X+N, advance the windows.
  Guards against overfitting.
- **Sharpe ratio** — (Average return − risk-free rate) / standard deviation of
  returns. S&P 500 benchmark ~0.5.
- **Drawdown** — Peak-to-trough decline; max drawdown is the largest such fall.
- **Expectancy** — (Win % × avg win) − (Loss % × avg loss). Must be positive.
- **Data lake** — Central store of historical market data, trades, and alerts,
  enabling analytics without hitting live APIs.
- **RBAC** — Role-based access control: viewer, trader, admin.
- **SOC 2 Type I / II** — Security certification; Type I is point-in-time,
  Type II covers 6+ months of continuous monitoring.

---

## Using this document

**Precedence.** This roadmap governs *sequencing and priority*. `BACKLOG.md` is
the unscheduled idea pool — items there are candidates, not commitments, and do
not become work until a phase here picks them up. Where the two disagree, this
document wins.

**Proposing work.** New suggestions should name the phase they belong to. Work
that fits no phase is either out of scope or a reason to amend the roadmap —
say which, rather than quietly building it.

**Out-of-phase work is allowed** when there's a reason: a production bug, a
security issue, a blocked dependency, or an explicit request. Note the
deviation; don't pretend it was planned.

**Amending.** Phases shift as reality lands. Update this file in the same PR as
the work that invalidated it, and move the "Last updated" date. Decision gates
after each quarter are the natural checkpoints for a larger revision.
