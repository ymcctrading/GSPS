/**
 * The owner's paper test trades (owner, 2026-12-08: "lets make some paper
 * option trades ... options, crypto and futures are on the site. We need to
 * buy/sell those as well for testing"). One tap opens one paper trade in a
 * market the automated trader does not reach: a coin, a commodity fund (the
 * stand-in for futures, `lib/market/otherMarkets.ts`) or an option contract.
 *
 * Paper only, owner only. It goes through `placeSimulatedOrder`, so the
 * capital rules, the kill switch, the exit plan and the exit profile apply
 * exactly as they do to any order. What it skips is only the Execute bar:
 * it takes the best long setup the latest scan found in that market, whatever
 * its grade, and says so. Stock shorts are forgone (owner), so these are long
 * only; an option is a call.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { assetClassOf, quotePrice } from "@/lib/brokers/simulator";
import { pickOptionContract } from "@/lib/trade/option-pick";
import { isFundMarket } from "@/lib/market/otherMarkets";
import { placeSimulatedOrder, type OrderInput } from "@/lib/trade/place-order";

export type TestMarket = "fund" | "crypto" | "option";

/** Engineering choices, labelled: what a test trade risks and spends. */
export const TEST_RISK_DOLLARS = 100;
export const TEST_MAX_NOTIONAL = 5_000;
export const TEST_OPTION_BUDGET = 500;

export interface TestTradeResult {
  market: TestMarket;
  symbol: string | null;
  placed: boolean;
  /** Plain words: what happened, or why nothing was placed. */
  message: string;
  detail?: Record<string, unknown>;
}

interface ScanRow {
  symbol: string;
  direction: string;
  score: number;
  output_state: string;
  entry: number | null;
  stop_loss: number | null;
  take_profit_1: number | null;
  master_profit: number | null;
}

const num = (v: unknown): number | null => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

async function latestLongSetups(supabase: SupabaseClient, market: TestMarket): Promise<ScanRow[]> {
  const { data: day } = await supabase.from("daily_scans").select("scan_date").order("scan_date", { ascending: false }).limit(1).maybeSingle();
  if (!day?.scan_date) return [];
  const { data } = await supabase
    .from("daily_scans")
    .select("symbol, direction, score, output_state, entry, stop_loss, take_profit_1, master_profit")
    .eq("scan_date", day.scan_date)
    .eq("direction", "bullish")
    .order("score", { ascending: false })
    .limit(400);
  return ((data ?? []) as Record<string, unknown>[])
    .map((r) => ({
      symbol: String(r.symbol),
      direction: String(r.direction),
      score: Number(r.score),
      output_state: String(r.output_state),
      entry: num(r.entry),
      stop_loss: num(r.stop_loss),
      take_profit_1: num(r.take_profit_1),
      master_profit: num(r.master_profit),
    }))
    .filter((r) => {
      const coin = r.symbol.includes("/");
      const fund = isFundMarket(r.symbol);
      return market === "crypto" ? coin : market === "fund" ? fund : !coin && !fund;
    });
}

/** The scan's own levels when they bracket the price; otherwise plain 5/5/10 percent test levels, said so. */
function levelsFor(price: number, row: ScanRow): { stop: number; tp1: number; mtp: number; from: "scan" | "test" } {
  const { stop_loss: stop, take_profit_1: tp1, master_profit: mtp } = row;
  if (stop != null && tp1 != null && stop > 0 && stop < price && tp1 > price) {
    return { stop, tp1, mtp: mtp != null && mtp > tp1 ? mtp : tp1 * 1.05, from: "scan" };
  }
  return { stop: price * 0.95, tp1: price * 1.05, mtp: price * 1.1, from: "test" };
}

const round = (n: number, dp: number) => Number(n.toFixed(dp));

export async function placeOwnerTestTrade(supabase: SupabaseClient, userId: string, market: TestMarket): Promise<TestTradeResult> {
  const setups = await latestLongSetups(supabase, market);
  if (setups.length === 0) {
    return { market, symbol: null, placed: false, message: "The latest scan has no long setup in this market, so there is nothing to base a test trade on." };
  }
  return market === "option" ? placeOptionTest(supabase, userId, setups) : placeSharesOrCoinTest(supabase, userId, market, setups);
}

async function placeSharesOrCoinTest(supabase: SupabaseClient, userId: string, market: TestMarket, setups: ScanRow[]): Promise<TestTradeResult> {
  for (const row of setups) {
    const price = await quotePrice(row.symbol, assetClassOf(row.symbol));
    if (price == null || !(price > 0)) continue;
    const lv = levelsFor(price, row);
    const perUnit = price - lv.stop;
    const coin = row.symbol.includes("/");
    const byRisk = TEST_RISK_DOLLARS / perUnit;
    const byCash = TEST_MAX_NOTIONAL / price;
    const raw = Math.min(byRisk, byCash);
    const qty = coin ? Math.floor(raw * 1e6) / 1e6 : Math.floor(raw);
    if (!(qty > 0)) continue;
    const input: OrderInput = {
      symbol: row.symbol,
      assetClass: "equity",
      side: "buy",
      qty,
      mode: "paper",
      entryMode: "now",
      referencePrice: price,
      attachLevels: { stopLoss: round(lv.stop, 2), takeProfit: round(lv.tp1, 2), masterProfit: round(lv.mtp, 2) },
      intradaySourced: false,
    };
    const placed = await placeSimulatedOrder(supabase, userId, input);
    const ok = placed.status >= 200 && placed.status < 300;
    return {
      market,
      symbol: row.symbol,
      placed: ok,
      message: ok
        ? `Bought ${qty} ${row.symbol} at about ${price}, stop ${round(lv.stop, 2)}, first level ${round(lv.tp1, 2)} (levels from the ${lv.from === "scan" ? "latest scan" : "test default; the scan's did not bracket the price"}; scan grade ${row.output_state}, ${row.score}/9).`
        : `Not placed: ${String(placed.body.error ?? placed.body.message ?? `status ${placed.status}`)}`,
      detail: { levelsFrom: lv.from, grade: row.output_state, score: row.score, status: placed.status },
    };
  }
  return { market, symbol: null, placed: false, message: "No setup in this market had a live price right now, so nothing was placed." };
}

async function placeOptionTest(supabase: SupabaseClient, userId: string, setups: ScanRow[]): Promise<TestTradeResult> {
  const reasons: string[] = [];
  for (const row of setups.slice(0, 6)) {
    const price = await quotePrice(row.symbol, "us_equity");
    if (price == null || !(price > 0)) continue;
    const got = await pickOptionContract({ underlying: row.symbol, type: "call", price, tp1: row.take_profit_1, budget: TEST_OPTION_BUDGET });
    if ("reason" in got) {
      reasons.push(`${row.symbol}: ${got.reason}`);
      continue;
    }
    const { pick, delta } = got;
    const input: OrderInput = {
      symbol: pick.symbol,
      assetClass: "option",
      side: "buy",
      qty: 1,
      mode: "paper",
      entryMode: "now",
      referencePrice: pick.ask,
      intradaySourced: false,
      optionDetail: {
        strike: pick.strike,
        type: "call",
        expiration: pick.expiration,
        premium: pick.ask,
        contractCost: round(pick.ask * 100, 2),
        delta,
      },
    };
    const placed = await placeSimulatedOrder(supabase, userId, input);
    const ok = placed.status >= 200 && placed.status < 300;
    return {
      market: "option",
      symbol: pick.symbol,
      placed: ok,
      message: ok
        ? `Bought 1 ${row.symbol} call (${pick.symbol}), strike ${pick.strike}, expires ${pick.expiration}, about $${round(pick.ask * 100, 2)} (scan grade ${row.output_state}, ${row.score}/9). An option takes no stop order, so it is closed by hand here or by the options plan on the broker paper account.`
        : `Not placed: ${String(placed.body.error ?? placed.body.message ?? `status ${placed.status}`)}`,
      detail: { underlying: row.symbol, grade: row.output_state, score: row.score, status: placed.status },
    };
  }
  return { market: "option", symbol: null, placed: false, message: `No contract fit. ${reasons.slice(0, 4).join("; ")}`.trim() };
}
