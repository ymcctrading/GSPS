/**
 * GSPS v2.0 — /api/batch-scan route (Next.js App Router)
 * -------------------------------------------------------
 * Usage:
 *   GET /api/batch-scan
 *     -> runs the default "Batch 1" watchlist
 *
 *   GET /api/batch-scan?tickers=SPY,AAPL,TSLA
 *     -> runs your own custom list
 *
 * Phase 3C: this is the "manual dashboard scan" docs/GSPS_TIER_ENTITLEMENT_SPEC.md
 * meters and caps -- a multi-symbol scan, as opposed to /api/scan's
 * single-ticker plan, which the spec explicitly excludes from both the
 * quota and the result-visibility cap. Every call here (default watchlist or
 * a custom ticker list) consumes one manualDashboardScansPerDay unit and has
 * its qualifying Buy/Sell setups capped at the caller's
 * maxDashboardSetupsPerScan before any of it leaves the server.
 */

import { decisionRecordFields } from "@/lib/scan/decisionRecord";
import { getActiveWeightSet } from "@/lib/scoring/active-weights";
import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { scanTicker } from "@/lib/scanTicker";
import { redactScanResult } from "@/lib/scoring/public-summary";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { getUserEntitlementPolicy } from "@/lib/entitlements/policy";
import { finalizeUsageReservation, reserveUsageSlot } from "@/lib/entitlements/quota";
import { selectVisibleResults, type RankedSetup } from "@/lib/entitlements/result-selection";
import { evaluateMonitorsAndNotify } from "@/lib/entitlements/scan-fanout";
import { retiredSignalsFrom } from "@/lib/lifecycle/retire";
import { getUniversePolicy } from "@/lib/universe/policy";
import { syntheticDataRefusal } from "@/lib/data/feed-mode";
import type { ScanResult } from "@/lib/types";
import { visibilityRank } from "@/lib/scan/listOrder";
import { SCAN_CHUNK_SIZE, quotesOnlyRefusal } from "@/lib/universe/selection";

const DEFAULT_WATCHLIST = [
  "SPY", "AAPL", "AMD", "TSLA", "MSFT", "META",
  "NVDA", "AMZN", "GOOGL", "TTWO", "BTC/USD",
];

// Every other scan route in this codebase (market-scan, intraday-scan, scan,
// the scheduled scans/* family) both declares an explicit maxDuration and
// bounds how wide a request-driven symbol list can get -- this route did
// neither, the same "unverified universe width" bug class the 2026-09-22
// market-scan 504 was, but reachable by any caller's own ?tickers= list
// rather than a fixed constant. 60s matches market-scan's own budget for a
// scanTicker-based pipeline; 25 mirrors intraday-scan's MAX_SYMBOLS -- both
// numbers already proven safe on the same scanTicker cost per symbol.
export const maxDuration = 60;
// The Scanner page splits a larger pick into requests of this size.
const MAX_SYMBOLS = SCAN_CHUNK_SIZE;

export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const tickersParam = searchParams.get("tickers");
  const tickers = (tickersParam
    ? tickersParam.split(",").map((t) => t.trim()).filter(Boolean)
    : DEFAULT_WATCHLIST
  ).slice(0, MAX_SYMBOLS);

  // Futures and forex have no bars to scan; refused before any quota is spent.
  const quotesOnly = quotesOnlyRefusal(tickers);
  if (quotesOnly) {
    return NextResponse.json({ error: quotesOnly, code: "quotes_only" }, { status: 400 });
  }

  // A batch scan records history, opens monitors and sends alerts, so it is
  // refused outright on synthetic data in production, before any quota is
  // spent (review of #399; lib/data/feed-mode.ts).
  // The refusal's text names the server's configuration, so it goes to the
  // log (syntheticDataRefusal logs it) and the caller gets a fixed message.
  if (syntheticDataRefusal("run a dashboard scan")) {
    return NextResponse.json(
      { error: "Market data is unavailable right now, so the scan did not run.", code: "synthetic_market_data" },
      { status: 503 },
    );
  }

  // Server-side writes and the quota RPCs below require service_role -- see
  // supabase/migrations/0036_entitlement_usage_and_monitors.sql's grants.
  const service = createServiceClient();
  const policy = await getUserEntitlementPolicy(service, user.id);

  const reservation = await reserveUsageSlot(service, {
    profileId: user.id,
    usageKey: "manual_dashboard_scan",
    limit: policy.manualDashboardScansPerDay,
    requestId: randomUUID(),
  });

  if (reservation.status === "quota_exceeded") {
    return NextResponse.json(
      {
        error: "Daily manual dashboard scan limit reached for your plan.",
        manualDashboardScansPerDay: policy.manualDashboardScansPerDay,
        used: reservation.currentCount,
      },
      { status: 429 },
    );
  }
  const reservationId = reservation.reservationId!;

  try {
    const { universe } = await getUniversePolicy(service);
    // Run all scans in parallel so a 10-stock batch takes roughly as
    // long as a single scan, not 10x as long.
    const results = await Promise.all(
      tickers.map((ticker) => scanTicker(ticker, undefined, undefined, undefined, universe)),
    );

    const execute = results.filter((r) => r.decision.outputState === "Execute");
    const watch = results.filter((r) => r.decision.outputState === "Watch");
    const reject = results.filter((r) => r.decision.outputState === "Reject");

    // Only Execute/Watch results with a real direction are the "qualifying
    // ranked Buy/Sell setups" the entitlement spec caps. Reject rows and
    // failed tickers are operational/informational, not a metered resource,
    // and pass through unfiltered below.
    const qualifying: RankedSetup<ScanResult>[] = results
      .filter((r) => !r.error && r.decision.outputState !== "Reject" && r.direction !== "none")
      .map((r) => ({
        side: r.direction === "bullish" ? ("buy" as const) : ("sell" as const),
        rank: visibilityRank(r),
        value: r,
      }));

    const { visible, metadata } = selectVisibleResults(qualifying, {
      maxSetupsPerScan: policy.maxDashboardSetupsPerScan,
      noviceDirectionalBackfill: policy.maxDashboardSetupsPerScan === 6,
      isTopTier: policy.maxDashboardSetupsPerScan === 30,
    });

    const visibleSymbols = new Set(visible.map((v) => v.value.symbol));
    // Everything the client actually receives: visible qualifying setups,
    // plus the untouched Reject/error rows. A qualifying setup that didn't
    // make the cap is dropped here -- not merely hidden client-side -- so
    // there is nothing in the response payload for a client to recover.
    const responseResults = results.filter(
      (r) => r.error || r.decision.outputState === "Reject" || visibleSymbols.has(r.symbol),
    );

    const scanExecutionId = await persistScanExecution(service, {
      profileId: user.id,
      policyVersion: null,
      eligibleCount: qualifying.length,
      visibleCount: visible.length,
      visible,
    });

    // What the Scanner page's History tab reads back later — one row per
    // symbol the user actually saw this run (responseResults, already
    // filtered to visible + Reject/error), so history never shows a
    // qualifying setup the entitlement cap hid from them this scan.
    await persistScanHistory(service, {
      profileId: user.id,
      scanExecutionId,
      results: responseResults,
    });

    if (scanExecutionId) {
      // Only visible results are monitor-eligible ("only visible entitled
      // results can be monitored") -- a qualifying setup the cap dropped
      // never reaches evaluateMonitor, so it can't be watched or alerted on
      // either. Reject/no-direction results for a symbol that already has
      // an open monitor invalidate it; a Reject with no existing monitor is
      // simply not evaluated at all -- there's nothing to invalidate.
      const rejectedSymbols = new Set(
        results.filter((r) => !r.error && (r.decision.outputState === "Reject" || r.direction === "none")).map((r) => r.symbol),
      );
      await evaluateMonitorsAndNotify(service, {
        profileId: user.id,
        source: "manual_dashboard",
        scanExecutionId,
        visible,
        rejectedSymbols,
        retired: retiredSignalsFrom(results),
        maxActiveWatchMonitors: policy.maxActiveWatchMonitors,
      });
    }

    await finalizeUsageReservation(service, {
      profileId: user.id,
      reservationId,
      status: "finalized",
    });

    return NextResponse.json({
      requestedAt: new Date().toISOString(),
      totalRequested: tickers.length,
      summary: {
        execute: execute.length,
        watch: watch.length,
        reject: reject.length,
      },
      resultVisibility: metadata,
      // The per-criterion breakdown is the scoring model; only its rollup ships.
      results: responseResults.map(redactScanResult),
      // Whether this tier sees the exact weighted score or the value rounded
      // to the nearest half point -- see lib/scoring/display.ts. `results[].
      // decision.score` itself stays exact (the client sorts by it); only the
      // UI's rendered number should be formatted through this flag.
      exactScoreDisplayEnabled: policy.exactScoreDisplayEnabled,
    });
  } catch (err) {
    // The scan attempt itself failed before producing anything -- release
    // the reservation rather than charge the user's daily quota for it.
    await finalizeUsageReservation(service, {
      profileId: user.id,
      reservationId,
      status: "released",
    }).catch(() => {
      // Best-effort: a failure here must not mask the original scan error.
    });
    throw err;
  }
}

async function persistScanExecution(
  service: ReturnType<typeof createServiceClient>,
  args: {
    profileId: string;
    policyVersion: string | null;
    eligibleCount: number;
    visibleCount: number;
    visible: RankedSetup<ScanResult>[];
  },
): Promise<string | null> {
  const { data: execution, error: executionError } = await service
    .from("scan_executions")
    .insert({
      profile_id: args.profileId,
      source: "manual_dashboard",
      policy_version: args.policyVersion,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      eligible_count: args.eligibleCount,
      visible_count: args.visibleCount,
      result_fresh_as_of: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (executionError || !execution) {
    console.error(`batch-scan: scan execution not recorded — ${executionError?.message}`);
    return null;
  }

  if (args.visible.length > 0) {
    const rows = args.visible.map((v, i) => ({
      scan_execution_id: execution.id,
      profile_id: args.profileId,
      symbol: v.value.symbol,
      side: v.side,
      rank: i + 1,
    }));

    const { error: resultsError } = await service.from("visible_scan_results").insert(rows);
    if (resultsError) {
      console.error(`batch-scan: visible scan results not recorded — ${resultsError.message}`);
    }
  }

  return execution.id as string;
}

/**
 * Persists the Scanner page's "History" tab source: one `scan_results` row
 * per symbol the caller actually saw this run. Redacted the same way the
 * response is (`redactScanResult`) — a user's own history is still not a
 * place to store the per-criterion scoring model, only the verdict it
 * produced. Best-effort: a failure here must not turn an already-returned
 * scan into an error, so nothing here throws.
 */
async function persistScanHistory(
  service: ReturnType<typeof createServiceClient>,
  args: {
    profileId: string;
    scanExecutionId: string | null;
    results: ScanResult[];
  },
): Promise<void> {
  // The live model the scan scored with, for the decision record (migration
  // 0161); a failed read records null rather than holding up history.
  const modelVersion = await getActiveWeightSet()
    .then((w) => w.version)
    .catch(() => null);
  const rows = args.results
    .filter((r) => !r.error)
    .map((r) => ({
      ...decisionRecordFields(r, modelVersion),
      user_id: args.profileId,
      scan_execution_id: args.scanExecutionId,
      symbol: r.symbol,
      asset_class: r.assetClass,
      direction: r.direction,
      score: r.decision.score,
      output_state: r.decision.outputState,
      entry: r.levels?.entry ?? null,
      stop_loss: r.levels?.stopLoss ?? null,
      take_profit_1: r.levels?.takeProfit1 ?? null,
      master_profit: r.levels?.masterProfit ?? null,
      detail: redactScanResult(r).decision.summary ?? {},
    }));

  if (rows.length === 0) return;

  const { error } = await service.from("scan_results").insert(rows);
  if (error) {
    console.error(`batch-scan: scan history not recorded — ${error.message}`);
  }
}
