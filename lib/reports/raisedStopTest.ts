/**
 * A member's test of their own raised stop (owner, 2026-12-29; the approved
 * rule table, "test"): their own past paper stock buys followed from the same
 * fills, once with today's stops and once with their two numbers. The walk is
 * the record's own (`followTrade`), on one-minute candles.
 *
 * Read-only: it writes no row and places no order. The result is the member's
 * own measured record with the number of trades, never a promise.
 *
 * Left out, and counted: trades with levels attached by hand (the fill's time
 * isn't on the row), a stop at or above the fill (moved by hand since), a
 * fill the candles don't match (a split since), and trades whose bars or
 * settings can't be read. Trades still open under today's stops are counted
 * apart. Not followed: shares sold by hand, bad-news offers, later adds.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";
import { regularSessionBars } from "@/lib/gann/intradayExit";
import { readStoredLots } from "@/lib/gann/pyramid";
import { getMarketDataProvider } from "@/lib/data/provider";
import { assertLiveMarketData } from "@/lib/data/feed-mode";
import { etDateKey } from "@/lib/market/session";
import { completedDailyBars } from "@/lib/trade/gann-exit-live";
import { positionExitStyle, traderExitPrefs } from "@/lib/trade/exit-style";
import { readStoredProfile } from "@/lib/trade/exit-profile-plan";
import { autoTraderTrades } from "@/lib/trade/exit-manager-sim";
import { profitLockApplies, profitLockAtr } from "@/lib/trade/profit-lock";
import type { RaisedStopNumbers } from "@/lib/trade/raised-stop-setting";
import { followTrade, summariseRecord, type ArmResult, type ArmSummary, type FollowArm } from "@/lib/reports/profitLockRecord";

/** The most recent trades one test follows (an engineering choice, for the time a member waits). */
export const TEST_TRADES_MAX = 25;
/** No further trade is started after this. */
export const TEST_BUDGET_MS = 30_000;
const TEST_AT_ONCE = 4;
/** Most trades end within this, so later candles are read only for one that hasn't. */
const FIRST_READ_MS = 14 * 86_400_000;
const PRIOR_MS = 10 * 86_400_000; // the intraday trail's own swings

export interface RaisedStopTest {
  /** Trades both versions closed: what the figures count. */
  trades: number;
  placedByYou: number;
  placedByAutoTrader: number;
  stillOpen: number;
  leftOut: number;
  /** More past trades than one test follows. */
  older: number;
  today: ArmSummary;
  yours: ArmSummary;
}

interface PastRow {
  symbol: string;
  user_id: string;
  entry_price: unknown;
  stop_loss: unknown;
  take_profit_1: unknown;
  master_profit: unknown;
  entry_order_id: string | null;
  exit_profile: unknown;
  lots: unknown;
  created_at: string;
}

export interface TestDeps {
  minutes?: (symbol: string, from: Date, to: Date | null) => Promise<Bar[]>;
  charts?: (symbol: string, now: Date) => Promise<{ bars: Bar[]; monthly: Bar[] }>;
  now?: () => number;
}

async function readMinutes(symbol: string, from: Date, to: Date | null): Promise<Bar[]> {
  const provider = getMarketDataProvider();
  assertLiveMarketData(`follow ${symbol}'s past paper trade`, provider);
  return provider.fetchBars(symbol, "1Min", from, to, "us_equity");
}

/** The test for one member, or null when their trades can't be read. */
export async function testRaisedStop(supabase: SupabaseClient, userId: string, numbers: RaisedStopNumbers, deps: TestDeps = {}): Promise<RaisedStopTest | null> {
  const now = deps.now ?? Date.now;
  const deadline = now() + TEST_BUDGET_MS;
  const { data, error } = await supabase
    .from("protocol_exits")
    .select("symbol, user_id, entry_price, stop_loss, take_profit_1, master_profit, entry_order_id, exit_profile, lots, created_at")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("side", "long")
    .eq("status", "closed")
    .is("merged_into", null)
    .order("created_at", { ascending: false })
    .limit(500);
  if (error || !data) return null;
  const past = (data as PastRow[]).filter((r) => profitLockApplies(r.symbol, "long"));
  const rows = past.slice(0, TEST_TRADES_MAX);
  const [auto, prefs] = await Promise.all([autoTraderTrades(supabase, rows), traderExitPrefs(supabase, userId)]);
  if (!auto) return null;

  const arms: FollowArm[] = [{ key: "today", lock: null }, { key: "yours", lock: numbers }];
  const minutes = deps.minutes ?? readMinutes;
  const charts = deps.charts ?? completedDailyBars;
  const follow = async (r: PastRow): Promise<Record<string, ArmResult> | null> => {
    const lots = readStoredLots(r.lots);
    const entry = lots ? lots[0].price : Number(r.entry_price); // the first lot's, on a line added to since
    const stop = Number(r.stop_loss);
    if (r.entry_order_id == null || !(entry > 0) || !(stop > 0) || stop >= entry) return null;
    const filled = new Date(r.created_at);
    const [{ style }, { bars: daily, monthly }] = await Promise.all([
      positionExitStyle(supabase, prefs.styleHistory, r.created_at, r.entry_order_id, "id", r.symbol),
      charts(r.symbol, new Date(now())),
    ]);
    const atr = profitLockAtr(daily, etDateKey(filled));
    if (atr == null) return null;
    const intraday = style === "intraday";
    const trade = {
      symbol: r.symbol, openedAt: r.created_at, entry, stop, lock: { start: numbers.start, atr },
      profile: readStoredProfile(r.exit_profile), intraday, fast: style === "fast",
      protect: prefs.protectProfits ? { tp1: Number(r.take_profit_1), mtp: r.master_profit == null ? null : Number(r.master_profit) } : null,
    };
    const from = new Date(filled.getTime() - (intraday ? PRIOR_MS : 0));
    for (const to of [new Date(filled.getTime() + FIRST_READ_MS), null]) {
      const bars = regularSessionBars(await minutes(r.symbol, from, to && to.getTime() < now() ? to : null), false);
      const first = bars.find((b) => Date.parse(b.t) >= filled.getTime());
      if (!first || entry < first.l * 0.8 || entry > first.h * 1.25) return null;
      const followed = followTrade(trade, bars, daily, monthly, arms);
      if (!followed || !followed.today.open || to == null || to.getTime() >= now()) return followed;
    }
    return null;
  };

  const results: { row: PastRow; followed: Record<string, ArmResult> }[] = [];
  let next = 0;
  const worker = async () => {
    while (next < rows.length && now() < deadline) {
      const row = rows[next++];
      const followed = await follow(row).catch((err: unknown) => {
        console.error(`raised-stop test: ${row.symbol} not followed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
      if (followed) results.push({ row, followed });
    }
  };
  await Promise.all(Array.from({ length: TEST_AT_ONCE }, worker));

  const closed = results.filter((r) => !r.followed.today.open && !r.followed.yours.open);
  const summary = summariseRecord(closed.map((r) => r.followed), ["today", "yours"]);
  const byAuto = closed.filter((r) => auto(r.row)).length;
  return {
    trades: closed.length,
    placedByYou: closed.length - byAuto,
    placedByAutoTrader: byAuto,
    stillOpen: results.length - closed.length,
    leftOut: rows.length - results.length,
    older: past.length - rows.length,
    today: summary.today,
    yours: summary.yours,
  };
}
