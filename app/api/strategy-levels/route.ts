/**
 * GSPS — /api/strategy-levels
 *
 * Reads one non-Gann Strategy Mode against GSPS's plan for a symbol
 * (AGENTS.md's "Strategy Modes" section; docs/STRATEGY_MODES.md). Since
 * 2026-10-22 (owner): a mode that aligns with the plan trades GSPS's plan and
 * sends only its reading of it; a mode that doesn't align sends its own entry,
 * stop and TP1, never an MTP (`lib/strategies/compare.ts`). Never wired into
 * scanning, scoring, SignalGates, the plan or Automation: it feeds the
 * technique lines a person sees, and the order ticket's Manual Override when
 * the person picks a technique's levels.
 *
 * `mode=gann` (or an unrecognized mode) is deliberately refused, not
 * silently satisfied some other way — a caller asking for the Gann trade
 * plan already has it from the scan result (`ScanResult.levels`); this
 * route's whole purpose is the opt-in, non-default modes.
 *
 * Tier-gated (2026-09-23, direct project-owner instruction): Novice has no
 * Strategy Mode access at all; Pro is scoped to MACD/RSI/EMA+SMA/VWAP;
 * Expert and Wall Street get every mode. See
 * `lib/entitlements/policy.ts#allowedStrategyModes` and
 * `lib/strategies/access.ts`.
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getMarketDataProvider } from "@/lib/data/provider";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { TF_LOOKBACK_DAYS, TF_MAX_BARS, parseTimeframe } from "@/lib/timeframe";
import { evaluateStrategyMode, isNonGannStrategyMode } from "@/lib/strategies/registry";
import { isStrategyModeAllowedForPolicy } from "@/lib/strategies/access";
import { STRATEGY_MODE_LABELS, type StrategyModeId } from "@/lib/strategies/types";
import { getUserEntitlementPolicy } from "@/lib/entitlements/policy";
import { explainPlan, parsePlanParams } from "@/lib/strategies/explain";
import { readTechnique } from "@/lib/strategies/compare";
import { barsQueryEnd, closedShortBars } from "@/lib/data/timeliness";

// Same reasoning as /api/bars and /api/indicators: a symbol fetch can queue
// behind the shared per-provider rate limiter, and 3 retries with backoff on
// a 429/5xx can exceed Vercel Hobby's 10s default.
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const symbol = searchParams.get("symbol");
  const mode = searchParams.get("mode");
  const timeframe = parseTimeframe(searchParams.get("timeframe"), "5Min");

  if (!symbol) {
    return NextResponse.json({ error: "Missing 'symbol'" }, { status: 400 });
  }
  if (!mode || !isNonGannStrategyMode(mode)) {
    return NextResponse.json(
      { error: `'mode' must be one of: ${Object.keys(STRATEGY_MODE_LABELS).filter((m) => m !== "gsps").join(", ")}` },
      { status: 400 },
    );
  }

  const policy = await getUserEntitlementPolicy(supabase, user.id);
  if (!isStrategyModeAllowedForPolicy(policy, mode)) {
    return NextResponse.json(
      { error: `Your plan doesn't include the '${mode}' strategy mode.` },
      { status: 403 },
    );
  }

  const provider = getMarketDataProvider();
  const assetClass = isCryptoSymbol(symbol) ? "crypto" : "us_equity";
  const requestedAt = Date.now();
  const start = new Date(requestedAt - TF_LOOKBACK_DAYS[timeframe] * 24 * 3600 * 1000);
  const end = barsQueryEnd({ assetClass, isLive: provider.isLive, source: provider.name });

  try {
    // Levels are read from closed bars only (`closedShortBars`).
    const bars = closedShortBars(
      await provider.fetchBars(symbol, timeframe, start, end, assetClass, TF_MAX_BARS[timeframe]),
      timeframe,
      assetClass,
      requestedAt,
    );
    if (!bars || bars.length === 0) {
      return NextResponse.json({ error: "No bar data available" }, { status: 404 });
    }

    // Aligned modes send no prices of their own (the plan sets them); the
    // rest send entry, stop and TP1 only, never an MTP (2026-10-22).
    const own = evaluateStrategyMode(mode, bars);
    const armed = own ? { direction: own.direction, rationale: own.rationale } : null;
    const plan = parsePlanParams(searchParams);
    const reading = plan ? explainPlan(mode, bars, plan) : null;
    const technique = readTechnique(mode, STRATEGY_MODE_LABELS[mode as StrategyModeId], plan, own, reading);
    return NextResponse.json({
      symbol: symbol.toUpperCase(),
      timeframe,
      mode: mode as StrategyModeId,
      label: STRATEGY_MODE_LABELS[mode as StrategyModeId],
      armed, // null when nothing is currently armed under this mode
      reading, // null without a plan, or when the mode has too few bars to read
      aligned: technique.aligned,
      levels: technique.ownLevels, // null when it aligns or has armed nothing
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 502 },
    );
  }
}
