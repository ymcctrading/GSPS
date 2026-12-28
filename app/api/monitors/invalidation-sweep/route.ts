/**
 * GSPS — /api/monitors/invalidation-sweep
 *
 * A cheap, live counterpart to the full scheduled scans. Before this route
 * existed, a tracked `active_monitors` row (WATCH or EXECUTE) could only be
 * invalidated by a later full scan re-evaluating that exact symbol and
 * getting back a "Reject" — see lib/entitlements/scan-fanout.ts's
 * `rejectedSymbols` handling — which meant a setup that had already broken
 * its stop could sit on the dashboard reading Execute for hours, until the
 * next scheduled scan happened to look at it again.
 *
 * This route does the one cheap thing a full rescan would also tell it:
 * fetch the current live price for every symbol with an open monitor
 * anywhere, and check it against that monitor's own trade plan's stop —
 * exactly `lib/trade/invalidate-pending.ts`'s `isInvalidatedByStop`, the
 * same check `lib/dailyScans.ts` already applies to `daily_scans` rows at
 * read time. Prices are read 100 symbols a request (`fetchLatestPrices`),
 * never a full scanTicker pass over the universe. Twice an hour, market hours
 * only, per project owner direction (2026-09-17) — see
 * .github/workflows/monitor-invalidation-sweep.yml for the cadence.
 *
 * The stop is the monitor's own (`active_monitors.stop_loss` and `direction`,
 * migration 0071), as in lib/dashboard/trackedExecute.ts. The profile's latest
 * scan_results row is read only for a monitor written before that migration:
 * only app/api/batch-scan writes that table, and until 2026-12-23 this route
 * read every stop from it, so 26 of 3,954 open monitors had one to check. A
 * monitor with no stop in either place is left alone — this route only ever
 * narrows WATCH/EXECUTE to INVALIDATED off a stop it can actually check, never
 * invents one.
 *
 * Every open monitor is read, page by page (`readAllRows`: the data API stops
 * at 1,000 rows). A run retires at most MAX_RETIREMENTS_PER_RUN, one at a time,
 * EXECUTE before WATCH; `remaining` in the response is what the next run takes.
 *
 * A member is told when the setup had been read by a scan in the last
 * NOTICE_MAX_AGE_MS, with the same notice the scan sends (`notifyBrokenSetup`):
 * retiring it here means the next scan sees no transition and sends none. A
 * setup no scan has read since is retired quietly; its break is old news.
 *
 * Same bearer-secret auth pattern as every other cron-invoked route in this
 * codebase (see app/api/market-scan/route.ts).
 */

import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isTradingDay } from "@/lib/market/calendar";
import { getMarketDataProvider } from "@/lib/data/provider";
import { MARKET_DATA_UNAVAILABLE, syntheticDataRefusal } from "@/lib/data/feed-mode";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { isInvalidatedByStop } from "@/lib/trade/invalidate-pending";
import { evaluateMonitor } from "@/lib/entitlements/monitor-store";
import { getEnabledChannels, type DeliveryChannel } from "@/lib/entitlements/delivery";
import { notifyBrokenSetup } from "@/lib/entitlements/scan-fanout";
import { equitySession } from "@/lib/market/session";
import { readAllRows } from "@/lib/supabase/readAllRows";
import type { MonitorState } from "@/lib/entitlements/monitor";
import { isCronAuthorized } from "@/lib/cron-auth";
import type { AssetClass } from "@/lib/types";

export const maxDuration = 60;

/** Five days, so the last scan before a holiday weekend still counts after it. An engineering choice. */
const NOTICE_MAX_AGE_MS = 120 * 3600_000;

/**
 * Engineering choices, not market rules: each retirement is a few small
 * database calls, so these keep a backlog (or a day when many stops break at
 * once) from landing on the host as one burst. What is left waits for the next
 * run, half an hour later.
 */
const MAX_RETIREMENTS_PER_RUN = 200;
const RETIRE_DEADLINE_MS = 30_000;

function isAuthorized(authorizationHeader: string | null): boolean {
  return isCronAuthorized(authorizationHeader);
}

interface OpenMonitor {
  id: string;
  profile_id: string;
  symbol: string;
  state: MonitorState;
  direction: string | null;
  stop_loss: number | null;
  last_evaluated_at: string | null;
}

const MONITOR_COLUMNS = "id, profile_id, symbol, state, direction, stop_loss, last_evaluated_at";

interface StopPlan {
  direction: string;
  stop_loss: number;
}

interface LatestScanResultRow {
  user_id: string;
  symbol: string;
  direction: string;
  stop_loss: number | null;
  created_at: string;
}

/**
 * This route only ever transitions an EXISTING WATCH/EXECUTE monitor to
 * INVALIDATED — `decideTransition` (lib/entitlements/monitor.ts) only
 * applies the new-monitor capacity check when `priorState === null`, which
 * can't happen here (every row this route evaluates was already loaded from
 * an open monitor). The capacity limit is therefore never consulted; this
 * constant exists only to satisfy `evaluateMonitor`'s signature.
 */
const CAPACITY_UNUSED = "unlimited" as const;

/** True when no evaluation has touched the monitor since `listed` was read. */
function isSameReading(listed: OpenMonitor, current: OpenMonitor): boolean {
  return (
    current.state === listed.state &&
    current.direction === listed.direction &&
    current.stop_loss === listed.stop_loss &&
    current.last_evaluated_at === listed.last_evaluated_at
  );
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const index = i++;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    console.error("invalidation-sweep: CRON_SECRET is not set — the sweep cannot run");
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  if (!isTradingDay(now)) {
    return NextResponse.json({ skipped: "non_trading_day" });
  }
  // The schedule (13-21 UTC) is wider than the session in either season. A thin
  // print before the open or after the close must not retire a plan.
  if (equitySession(now) !== "regular") {
    return NextResponse.json({ skipped: "outside_market_hours" });
  }

  const service = createServiceClient();

  let openMonitors: OpenMonitor[];
  try {
    openMonitors = await readAllRows<OpenMonitor>((from, to) =>
      service
        .from("active_monitors")
        .select(MONITOR_COLUMNS)
        .in("state", ["WATCH", "EXECUTE"])
        .order("id")
        .range(from, to),
    );
  } catch (err) {
    console.error(`invalidation-sweep: could not list open monitors — ${String(err)}`);
    return NextResponse.json({ error: "Could not list open monitors" }, { status: 503 });
  }
  if (openMonitors.length === 0) {
    return NextResponse.json({ open: 0, checked: 0, invalidated: 0 });
  }

  // Only a monitor written before migration 0071 has no direction of its own.
  const olderMonitors = openMonitors.filter((m) => m.direction == null);
  const latestByProfileSymbol = new Map<string, LatestScanResultRow>();
  if (olderMonitors.length > 0) {
    const resultRows = await readAllRows<LatestScanResultRow>((from, to) =>
      service
        .from("scan_results")
        .select("user_id, symbol, direction, stop_loss, created_at")
        .in("user_id", [...new Set(olderMonitors.map((m) => m.profile_id))])
        .in("symbol", [...new Set(olderMonitors.map((m) => m.symbol))])
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, to),
    ).catch((err): LatestScanResultRow[] => {
      console.error(`invalidation-sweep: older monitors' stops not read, left for the next run — ${String(err)}`);
      return [];
    });
    for (const row of resultRows) {
      const key = `${row.user_id}:${row.symbol}`;
      if (!latestByProfileSymbol.has(key)) latestByProfileSymbol.set(key, row);
    }
  }

  const planned: { monitor: OpenMonitor; plan: StopPlan }[] = [];
  for (const monitor of openMonitors) {
    const source = monitor.direction != null ? monitor : latestByProfileSymbol.get(`${monitor.profile_id}:${monitor.symbol}`);
    if (!source || source.stop_loss == null || source.direction == null || source.direction === "none") continue;
    const stop = Number(source.stop_loss);
    if (!(stop > 0)) continue;
    planned.push({ monitor, plan: { direction: source.direction, stop_loss: stop } });
  }
  const symbols = [...new Set(planned.map((p) => p.monitor.symbol))];

  const provider = getMarketDataProvider();
  if (syntheticDataRefusal("invalidate monitors from a quote", provider)) {
    return NextResponse.json({ error: MARKET_DATA_UNAVAILABLE, code: "synthetic_market_data" }, { status: 503 });
  }
  const priceBySymbol = new Map<string, number>();
  const byClass = new Map<AssetClass, string[]>();
  for (const symbol of symbols) {
    const assetClass: AssetClass = isCryptoSymbol(symbol) ? "crypto" : "us_equity";
    byClass.set(assetClass, [...(byClass.get(assetClass) ?? []), symbol]);
  }
  for (const [assetClass, group] of byClass) {
    if (provider.fetchLatestPrices) {
      try {
        for (const [symbol, price] of await provider.fetchLatestPrices(group, assetClass)) priceBySymbol.set(symbol, price);
      } catch (err) {
        // Not retried one symbol at a time: that would be hundreds of requests
        // against a feed that has just refused one. The next run reads them.
        console.error(`invalidation-sweep: ${assetClass} prices not read, left for the next run — ${String(err)}`);
        continue;
      }
    }
    const missing = group.filter((symbol) => !priceBySymbol.has(symbol));
    await mapWithConcurrency(missing, 6, async (symbol) => {
      try {
        priceBySymbol.set(symbol, await provider.fetchLatestPrice(symbol, assetClass));
      } catch {
        /* no price: the monitor waits for the next run */
      }
    });
  }

  let checked = 0;
  const broken: OpenMonitor[] = [];
  for (const { monitor, plan } of planned) {
    const price = priceBySymbol.get(monitor.symbol);
    if (price == null || !Number.isFinite(price) || price <= 0) continue;
    checked += 1;
    const side = plan.direction === "bearish" ? "sell" : "buy";
    if (isInvalidatedByStop({ side, stop_price: plan.stop_loss }, price)) broken.push(monitor);
  }
  broken.sort((a, b) => Number(b.state === "EXECUTE") - Number(a.state === "EXECUTE"));

  const channelsByProfile = new Map<string, DeliveryChannel[]>();
  const channelsFor = async (profileId: string): Promise<DeliveryChannel[]> => {
    const known = channelsByProfile.get(profileId);
    if (known) return known;
    const channels = await getEnabledChannels(service, profileId).catch((err): DeliveryChannel[] => {
      console.error(`invalidation-sweep: enabled channels not resolved — ${String(err)}`);
      return [];
    });
    channelsByProfile.set(profileId, channels);
    return channels;
  };

  let invalidated = 0;
  let notified = 0;
  let attempted = 0;
  const deadline = Date.now() + RETIRE_DEADLINE_MS;
  for (const monitor of broken) {
    if (invalidated >= MAX_RETIREMENTS_PER_RUN || Date.now() >= deadline) break;
    attempted += 1;
    try {
      // A scan may have re-priced the plan since the list was read; its reading wins.
      const { data: current, error: rereadError } = await service.from("active_monitors").select(MONITOR_COLUMNS).eq("id", monitor.id).maybeSingle();
      if (rereadError) throw new Error(rereadError.message);
      if (!current || !isSameReading(monitor, current as OpenMonitor)) continue;

      const result = await evaluateMonitor(service, {
        profileId: monitor.profile_id,
        symbol: monitor.symbol,
        source: "scheduled_invalidation_sweep",
        candidateState: "INVALIDATED",
        evaluationId: randomUUID(),
        maxActiveWatchMonitors: CAPACITY_UNUSED,
        now,
      });
      if (result.outcome !== "applied") continue;
      invalidated += 1;
      const readAt = monitor.last_evaluated_at ? Date.parse(monitor.last_evaluated_at) : NaN;
      if (result.notify && result.transitionId && now.getTime() - readAt <= NOTICE_MAX_AGE_MS) {
        await notifyBrokenSetup(service, {
          profileId: monitor.profile_id,
          transitionId: result.transitionId,
          symbol: monitor.symbol,
          channels: await channelsFor(monitor.profile_id),
        });
        notified += 1;
      }
    } catch (err) {
      console.error(`invalidation-sweep: monitor evaluation failed for ${monitor.symbol}:`, err);
    }
  }

  const remaining = broken.length - attempted;
  if (remaining > 0) console.warn(`invalidation-sweep: ${remaining} broken monitors left for the next run`);

  return NextResponse.json({
    open: openMonitors.length,
    checked,
    symbolsPriced: priceBySymbol.size,
    broken: broken.length,
    invalidated,
    notified,
    remaining,
  });
}
