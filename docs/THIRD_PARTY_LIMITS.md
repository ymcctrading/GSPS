# Third-Party Service Limits

GSPS runs on free/low tiers of several external services. Each one has a
ceiling, and hitting one unexpectedly has already broken a deploy once (see
`CHANGELOG.md` — the Vercel cron incident). This doc exists so the next
ceiling is caught before it breaks something, not after.

**Rule of thumb:** before adding a new scheduled job, a new polling loop, or
a new provider call site, check this table for the relevant service and
confirm you're still under its limit.

| Service | Current plan | Limit | What happens if exceeded | Notes |
|---|---|---|---|---|
| **Vercel** | Hobby (free) | 2 cron jobs per project, each ≤ once/day. Deployments/builds also capped (see Vercel dashboard for current usage). | Deploy fails, or the cron silently isn't created. | `vercel.json` now defines **2** crons — `/api/market-scan` (20:00 ET weekdays) and `/api/trade-journal/daily-email` (18:00 ET weekdays, 2 hours after close) — **both of 2 slots are now spent.** The 08:30 ET run of the market scan moved to GitHub Actions (`.github/workflows/premarket-scan.yml`) to free the slot the journal digest now uses; see below. `/api/intraday-scan` needs to run every ~15 minutes during the session, well past the 1-run/day cap, so it's scheduled the same way: `.github/workflows/intraday-scan.yml` calls it with `CRON_SECRET`, outside `vercel.json` entirely — it still also serves on-demand requests from a signed-in user's Scanner tab, same as before. That workflow now carries a second, always-on `*/15` schedule covering weekday overnight and the whole weekend (2026-08-21, alongside adding BTC/USD and ETH/USD to the watchlist) — the equity-hours run scans the full watchlist, the off-hours one passes `?universe=crypto` and scans crypto alone, since equities can't have moved while their market is shut. That's roughly 4x the GitHub Actions minutes this workflow used before; GitHub Actions itself has no row in this table yet because nothing had pushed it close to a real limit until now — worth watching if a private-repo minutes cap becomes a concern. The Phase 3D entitlement scans (`/api/scans/morning-preparation` 6:30 ET, `/api/scans/morning-confirmation` 9:15 ET) use the same GitHub Actions pattern — `.github/workflows/morning-preparation-scan.yml` / `morning-confirmation-scan.yml` — at full scan capacity (single active user; see "Upgrading past current limits" below for the Vercel-cron-slot question that remains). The Automated Portfolio Manager loop (2026-09-03, `lib/automation/portfolio-manager.ts`) is the same pattern again: `.github/workflows/autonomous-portfolio-manager.yml` calls `/api/automation/portfolio-manager/run` with `CRON_SECRET` four times through the weekday session (13:35/15:00/17:00/19:30 UTC), mirroring `demo-auto-trade.yml`'s multi-run-per-day cadence. **Any future scheduled job must use the GitHub Actions pattern below instead of `vercel.json` — there is no cron slot left.** Git-triggered deploys are **on**: a branch push builds a preview and a merge to `main` releases to production — see `AGENTS.md`. |
| **GitHub Actions** | Free, private repository | 2,000 minutes a month, billed per job rounded up to the minute | Every check stops until the month resets (spending limit $0). | Metered and held at 99% by `/api/ops/usage` (AGENTS.md, "Usage limits") while the repository is private. Public again from 2026-10-30 (free, unlimited standard runners): the meter reads the visibility from GitHub and goes quiet until it is private again. |
| **Resend** (email) | Free | 100 a day, 3,000 a month | Sends refused until the window resets. | `email_daily_budget` keeps the daily ceilings under 100; the month holds at 99% (`lib/notifications/email-budget.ts`). |
| **Supabase** | Free project tier | Row/storage/bandwidth caps per Supabase's Hobby project limits; project pauses after a period of inactivity. | Paused project = the whole app loses its database until manually resumed. | Check the Supabase dashboard for current usage before assuming headroom. |
| **Binance** (crypto data) | Public API | Effectively unlimited for basic market data (public endpoint, no key). | N/A | No auth required; still subject to Binance's general IP rate limiting under heavy load. |
| **Oanda** (forex data) | Practice/demo account | 120 requests/second per IP (OANDA development guide, read as a search excerpt 2026-12-25); the history client holds itself to 600/min, 5,000 candles a request | 429s from Oanda; endpoint returns an error to the caller. | `OANDA_API_KEY` required. Practice account, not live. |
| **Twelve Data** (futures/stocks) | Free tier | 800 requests/day | Requests start failing until the daily window resets. | `TWELVE_DATA_API_KEY` required. This is a *daily* cap, not per-minute — easy to blow through with polling. |
| **Polygon.io** (stocks/crypto/options) | Free tier | 5 requests/min, 1000/month | 429s; monthly cap can be hit well before month-end. | `POLYGON_API_KEY` required. Used as a fallback for futures data. |
| **Alpaca** (market data + trading) | Paper by default; live optional | ~200 requests/min (data API); order rate limits are separate and stricter | Requests throttled/rejected. | Live trading keys (`ALPACA_LIVE_API_KEY`/`SECRET`) hit real markets — see `SECURITY.md` for handling. |
| **SnapTrade** (external brokerage linking) | Whatever tier is configured via `SNAPTRADE_CLIENT_ID`/`SNAPTRADE_CONSUMER_KEY` | Sandbox vs. production have different call/account limits | Feature-flagged off entirely without credentials (`lib/brokers/snaptrade.ts`); with credentials, limits depend on SnapTrade's plan for this app. | Check the SnapTrade partner dashboard for the current plan before assuming production-grade limits. |
| **Finnhub** (analyst rating, ticker Company tab) | Free | 60 requests/min, no card required | Calls beyond the limit 429; `lib/data/finnhub.ts` treats any failure (missing key, 429, network error, timeout, wrong plan) as "no data" and falls back to the tab's simulated value for that request — never a broken page. | `FINNHUB_API_KEY` required; unset = fully simulated. Confirmed live 2026-08-19: `/stock/recommendation` (analyst rating) works free-tier; `/stock/price-target` 403s free-tier despite Finnhub's docs listing it as free — it needs a paid plan, so price target stays simulated on this key regardless. Short interest and institutional/13F ownership are **not** on Finnhub's free tier either and stay simulated. |

## What the usage meter reads (2026-10-28)

`/api/ops/usage` (`lib/ops/usageLimits.ts`, migrations 0133 and 0137) reads
these, alerts the owner at 25, 50, 60 … 99%, and holds the ones marked "holds"
at 99%. Figures read at 23:15 UTC on 2026-10-28.

| Limit | Free figure | Period | How it is read | Now | Holds |
|---|---|---|---|---|---|
| GitHub Actions minutes | 2,000 | UTC month (owner: the cycle ends on the month's last day) | each job reports its own minutes, plus 30 s for setup | ~1,150 (57.5%) | yes |
| Vercel deployments | 100 | rolling 24 hours | each push to `main` | 35 (35%) | yes |
| Resend emails | 100 a day, 3,000 a month | UTC day, UTC month | `email_daily_budget`; Oct 1-27 backfilled from `notification_log` and `notification_deliveries` (a floor: digests and reports before Oct 28 aren't in either) | 11 today; ≥1,602 in October (53%) | yes |
| Supabase database size | 500 MB | none | `pg_database_size` | 139 MB (28%) | no |
| Supabase connections | 60 (`max_connections`) | hourly reading, alert once a month | `pg_stat_activity` | 15 (25%) | no |
| Supabase file storage | 1 GB | none | `storage.objects` | 0 MB | no |
| Supabase monthly active users | 50,000 | UTC month | `auth.users.last_sign_in_at` (a lower bound) | 8 | no |
| Alpaca data requests | 200 a minute | busiest minute, alert once a month | Alpaca's `X-RateLimit-*` headers, reported after each market and intraday scan | first reading after deploy | no |
| Vercel function CPU (scheduled jobs) | 240 CPU minutes (4 hours active CPU) | UTC month, no last-two-days exemption | each scheduled call records its Node CPU time (`lib/ops/functionMeter.ts`, an upper bound) | first reading after deploy | yes: pg_cron stops calling |
| Vercel function calls (scheduled jobs) | 1,000,000 | UTC month, no exemption | each scheduled call counted | first reading after deploy (about 28k a month by the schedule, 2026-11-04) | yes: pg_cron stops calling |
| Cloud Run billable time | 180,000 vCPU-seconds (free tier) | UTC month | Cloud Monitoring `billable_instance_time` for the whole service, read with the container's own service account | first reading on Cloud Run | yes: pg_cron stops calling |

**Vercel's function limits (added 2026-11-04).** Vercel blocked the whole
account on Nov 3 2026 (every URL answered 402 `DEPLOYMENT_DISABLED`, "Account
is blocked"): the Hobby plan can't bill overage, so a function limit that runs
out stops everything. Hobby has no usage API, so the app measures its own
scheduled calls: every call `isCronAuthorized` lets in records, after its
response, its CPU time and wall time into one `usage_events` row per route per
UTC day (migration 0142). Members' page views are not measured, so the reading
is the scheduled share; when a session reads the real figures on Vercel's
Usage page, it posts the difference as a reconciliation
(`{"meter":"vercel_function","units":<CPU minutes>,"key":"reconcile-vercel-<date>","detail":{"invocations":<calls>}}`;
the units and calls may be negative, to lower an overcount, and the month's
total is floored at 0). The meter's month is the UTC calendar month; Vercel's
own cycle may start on another day (its Usage page shows it), so near a reset
read that page before trusting the meter. The two `vercel.json` crons are
metered but not held, since Vercel calls them itself.
At 99% of either meter `gsps_ops.call_endpoint` stops calling every scheduled
route except the usage check (so the hold can lift); an owner-approved
`usage_overrides` row lets an urgent fix through. Neither meter takes the
last-two-days exemption, because Vercel's billing month is the account's own
cycle, not the calendar month. Alerts carry the month-end pace.

**Cloud Run (added 2026-11-04).** Vercel paused the Hobby account on 2026-10-31
for Fluid Active CPU (3h 54m of 4h, owner's dashboard screenshot) until
2026-11-30, and the owner chose Google Cloud Run's free tier to keep the site
up. `.github/workflows/deploy-cloud-run.yml` builds the `Dockerfile` and
deploys every push to `main`. Free tier per month: 180,000 vCPU-seconds,
360,000 GiB-seconds and 2 million requests, request-based billing (CPU only
while a request is in flight). The service runs 1 vCPU and 2 GiB (a Vercel Hobby
function's size), so the two time limits bind together; at most 2 instances, scaled to zero when idle. Each
meter applies only on its own host (`meterOnHost`, Cloud Run sets
`K_SERVICE`): on Cloud Run the two Vercel function meters read "not in use",
and on Vercel the Cloud Run meter does. Where the scheduled jobs call is one
Vault secret, `gsps_app_base_url` (migration 0144; unset means
`https://gsps.vercel.app`). Both former `vercel.json` crons moved to pg_cron in
the same change. With request-based billing, work a route defers with
`after()` (the evaluation ledger, the function meter) gets CPU only while some
request is in flight, so it may finish late.

**Render (added 2026-11-11).** Google Cloud asked the owner for a $30
prepayment before Cloud Run would start, which he declined, so the site runs on
Render's free web service until Vercel's pause lifts. Free plan: 512 MB, 0.1
CPU, 750 instance hours a month per workspace, no card, and the service sleeps
after 15 idle minutes (up to a minute to wake). `.github/workflows/deploy-render.yml`
writes the environment from GitHub's secrets and deploys each push to `main`;
pg_cron pings `/api/health` every 10 minutes (`gsps-keep-awake`, migration
0149) so it never sleeps, which is 720 to 744 hours a month, inside the 750.
Render sets `RENDER=true`, so `hostPlatform()` reads "render" and the Vercel
and Cloud Run meters read "not in use" there. Instance hours are not metered
here (Render's API has no usage endpoint on the free plan); read them on its
dashboard. If memory runs past 512 MB, Render restarts the instance.

Not metered, because no API reachable here exposes them on a free plan
(read them on the dashboards): Supabase egress (5 GB a month) and Vercel's
100 GB of fast data transfer a month (dominated by page views, which the app
can't count without a write per view; Hobby keeps an hour of logs and has no
billing API).
Twelve Data, Polygon and Oanda have keys set but no caller in the app
(`/api/futures` and `/api/forex` are linked from nowhere), so they use nothing.
Finnhub's 60 a minute is spent only by the Company tab, a few calls a view.
pg_cron has no job cap (34 active jobs, about 1,300 runs a day; its run
history counts toward the database size).

**Trendline break setups (2026-12-29, migrations 0182 and 0183).** Two pg_cron
calls, off every member's path, to `/api/setups/trendline`. Measured on real
prices from a development machine, not on the host: the evening pass
(`pass=nightly`, 03:12 UTC, clear of the evening's other jobs) made 102 Alpaca requests for 832 stocks in 48 s,
paced by the background lane so members' reads come first (5 s unpaced), with
3 to 5 s of processor time and under 90 MB of memory; a session pass (`pass=session`, every 5
minutes) took 0.8 to 1.4 s, 0.6 to 1.0 s of it processor time, and 17 to 29
requests. On Render's 0.1 CPU the same work takes longer, so the session call
(0183) is applied only once the server has room for it. The evening pass reads
daily bars from every exchange (Alpaca's SIP feed, free once 15 minutes old);
everything read during the session stays on the free real-time IEX feed.

## Caching as the first line of defense

`lib/data/*` providers each implement a short in-memory TTL cache
(10–15 seconds) specifically to avoid re-hitting a rate-limited provider on
every request. If you're adding a new call site for an existing provider,
route it through the existing provider module rather than calling the
vendor API directly — you'll get the cache for free.

## When you actually need more than a free tier allows

Prefer, in order:
1. **Cache more aggressively** or reduce polling frequency in the calling code.
2. **Move frequent/scheduled calls outside Vercel Cron** to an external scheduler (e.g. a GitHub Actions cron job hitting the route over HTTPS) rather than upgrading Vercel — cheaper, and Vercel's cron limit isn't a data-provider limit anyway.
3. **Upgrade the specific service's plan** only once you've confirmed the above two don't solve it — and only with explicit sign-off, since it's a recurring cost.

### One Vercel cron slot is free; the other run moved to GitHub Actions

`vercel.json` used to spend both of the Hobby plan's 2 cron slots on
`/api/market-scan` (one pre-market run, one post-close run). Both runs are
still needed — the endpoint's inputs and RUNBOOK guidance around
`pricedBeforeSession` depend on it firing at both times — so freeing a slot
meant moving one run off Vercel Cron entirely rather than dropping it.

The 08:30 ET / 12:30 UTC pre-market run now fires from
`.github/workflows/premarket-scan.yml` (GitHub Actions schedule), calling
`/api/market-scan` over HTTPS with the same `CRON_SECRET` bearer auth the
route already checks for the native Vercel cron. The 20:00 ET / 00:00 UTC
post-close run — the more time-sensitive of the two, since it feeds the next
session's list — stays a native `vercel.json` cron, since Vercel's scheduler
is more punctual than GitHub Actions' (which can run several minutes late
under load, sometimes more; see `crontap`/Vercel community reports on GitHub
Actions cron drift). The pre-market run tolerates that slack because the
route reads bars as of a fixed prior close regardless of the exact minute
it's called.

**This requires two things set outside this repo, neither of which any tool
available to this codebase's agent can configure — both need to be done by
hand in GitHub → Settings → Secrets and variables → Actions:**
1. Repository secret `CRON_SECRET` — same value as the Vercel project's
   `CRON_SECRET` env var, so the workflow's bearer token matches what the
   route checks.
2. Optionally, repository variable `PRODUCTION_URL` if the production
   domain isn't `https://gsps.vercel.app` — the workflow falls back to that
   default otherwise.

Without secret (1) set, the workflow runs on schedule but every invocation
gets a 401 from the route — check the Actions tab for the workflow's run
history if the pre-market scan looks like it stopped firing.

That left **1 of 2 Vercel cron slots free** for the next daily job, which is
now spent: `/api/trade-journal/daily-email` (18:00 ET weekdays) emails each
user their trade-journal spreadsheet 2 hours after the close — see
`lib/journal/build-workbook.ts`. **Both Vercel cron slots are now in use.**
Any further scheduled job — daily or otherwise — needs the external-scheduler
pattern instead, option 2 above, and the `premarket-scan.yml` file as a
template:

```yaml
name: External cron — <name>
on:
  schedule:
    - cron: '<schedule>'
  workflow_dispatch:
jobs:
  trigger:
    runs-on: ubuntu-latest
    steps:
      - run: |
          curl -fsS -X GET "https://gsps.vercel.app/api/<route>" \
            -H "Authorization: Bearer ${{ secrets.CRON_SECRET }}"
```

Beyond the pre-market scan, the Phase 3D entitlement scans
(`.github/workflows/morning-preparation-scan.yml` at 6:30 ET,
`morning-confirmation-scan.yml` at 9:15 ET) use this same template. Add
another job when a real need (token refresh, reconciliation) exists, rather
than standing up an unused workflow now.

The trade-plan lifecycle reaper (2026-09-08, `lib/lifecycle/reaper.ts`) is
the same pattern again, at a much lighter cadence: `.github/workflows/lifecycle-reaper.yml`
calls `/api/lifecycle/reaper` with `CRON_SECRET` every 30 minutes, all day —
it dispatches a wall-clock expiry check against `trade_plans`, not a
price-sensitive scan, so it doesn't need market-hours-only coverage the way
the scans above do.

### The full-universe market scan now runs on a 15-minute cadence, not just twice a day

2026-09-22, project-owner direction: `.github/workflows/full-market-scan.yml`
calls `/api/market-scan` every 15 minutes from 09:30 ET through the
16:00 ET regular-session close (trimmed from an original 18:00 ET run,
2026-09-23, once equities can no longer have moved), on top of the existing
08:30 ET (`premarket-scan.yml`) and 20:00 ET (native `vercel.json` cron,
covering the after-hours/extended-trading close) runs — same
CRON_SECRET-bearer
pattern as every other externally-scheduled route in this table. This is
what makes `daily_scans` continuously fresh throughout the session instead
of sitting on a stale snapshot for hours between the two prior runs; see
that workflow's own header comment for the full reasoning, and
`app/api/market-scan/route.ts`'s manual-refresh debounce (below) for the
companion fix on the on-demand side.

**Correction, same day:** this section originally said "700-symbol" —
`FULL_UNIVERSE_TOP` (`lib/marketScan.ts`) at the time this cadence change was
written. That number was itself wrong: a live run at 700 symbols 504'd at
Vercel's 60s ceiling (confirmed via runtime logs), meaning every one of the
~34 runs/day this cadence adds would very likely have failed the same way —
this change would have gone from "the scan is stale for hours" to "the scan
fails silently 34 times a day" without ever fixing the underlying timeout.
`FULL_UNIVERSE_TOP` was corrected to 250 the same day (see its own doc
comment in `lib/marketScan.ts` for the measured timing behind that number).
Read the constant for the live value rather than trusting a number restated
here — this file already drifted out of sync with it once.

This roughly quadruples-plus how often the full-universe scan runs (twice a
day → ~34 runs across the session). The "Provider call volume is no longer
throttled" note above was sized against two runs a day with a single active
user; re-check it if either concurrent usage or this cadence grows further —
Alpaca's free-tier data API is the most exposed of the providers this scan
touches (`fetchBarsBatch`'s `CHUNK_CONCURRENCY` already exists specifically
to keep one run's own burst under that limit; this is about the aggregate
across many runs, a different axis). The 700→250 correction above only
*lowers* per-run volume, so it doesn't add new risk on this axis — but the
"sized against two runs a day" framing was already due for a re-check at
~34 runs/day regardless of that correction.

### Manual "Refresh scan" no longer always re-runs the full scan

Same date, same direction. `POST /api/market-scan` (the dashboard's
"Refresh scan" button) used to always re-run the entire full-universe scan
synchronously in front of the clicking user — racing the same 60s Vercel
Hobby function ceiling as the cron, and visibly slow on a feature the
project owner wants read as the platform's fast, trustworthy centerpiece,
not its bottleneck. Now that the scan above keeps `daily_scans` fresh on its
own, a manual click that lands within 60 seconds of the autonomous scan's
last write reuses those rows instead of recomputing them
(`REUSE_RECENT_SCAN_MS` in `app/api/market-scan/route.ts`) — an unrelated
schema addition, `daily_scans.updated_at` (migration `0072`), is what makes
"within 60 seconds" answerable at all, since the upsert's own `created_at`
column never advances past a row's first insert. A click that lands outside
that window still gets a genuinely fresh scan, same as before.

## Upgrading past current limits

One ceiling remains for the Phase 3D scans:

- **Vercel's 2-cron cap** — lifts immediately on upgrading to Vercel Pro
  (`ROADMAP.md`'s Q1 "Platform & reliability" line already calls this out).
  Once upgraded, `/api/scans/morning-preparation` and
  `/api/scans/morning-confirmation` can move from the GitHub Actions
  workaround to native `vercel.json` crons, for the same punctuality reason
  the 20:00 ET market-scan run stays native today — see the `crons` array
  above and add two entries following the existing ones, then remove the
  two corresponding `.github/workflows/morning-*.yml` files (or leave them
  disabled as a fallback; a route can safely be called by both a native
  cron and a stale external one, since `isTradingDay`/preview guards make
  an extra invocation a no-op, not a double-charge).

**Provider call volume is no longer throttled.** The morning scans
originally ran at a reduced universe/per-side budget pending confirmation
that four full scans/day (the existing two plus these two) stayed under
every provider's rate limit. Restored to full capacity 2026-08-26: with a
single active user, the extra request volume is negligible against
Alpaca's (the primary provider's) limits. If concurrent usage grows enough
that this becomes a real concern again, reintroduce a reduced budget in
`lib/entitlements/scheduled-scan.ts` (e.g. `runMarketScan(20, 5)`) — that
file's header comment has the reasoning inline.
