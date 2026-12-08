/**
 * The automated trader's own options, in the simulated paper book (owner,
 * 2026-12-08: "currently we are unable to trade options independently").
 *
 * Until now an option was bought only by hand, or as a carried copy of a share
 * trade on the Alpaca paper account (`lib/brokers/option-plan.ts`). This module
 * opens an option on the trader's own signal and watches it to its exit:
 *
 * - **Signal.** An armed plan whose setup scores Execute grade (`OPTION_PLAN.minScore`
 *   of nine) in the plan's direction, whose entry has confirmed on closed bars
 *   (the same confirmation placement uses, `confirmEntry`). A call for a
 *   bullish plan, a put for a bearish one: stock shorts are forgone, so a put
 *   is the way to act on a fall (owner).
 * - **Contract.** `pickOptionContract` (7 to 45 days, delta .24 or more, spread
 *   within 20%, strike nearest the setup's TP1).
 * - **Entry gates.** `planEntryHold` (Monday to Thursday, not in the last 15
 *   minutes, two open at most, halted, loss streak, floor) and the away and
 *   rest windows the manager already holds.
 * - **Exit watch.** Each pass: sold at +100% (+50% while the budget is small),
 *   at half its cost, back at its cost once it has been up 50%, when the
 *   stock breaks the plan's stop or reaches its TP1, and in the last 55
 *   minutes of a Friday (`planExit`, the same rules as the Alpaca plan). The
 *   reason an open contract is held is stored on its row.
 *
 * Paper only, owner only for now (`isOwnerUserId`), off with
 * `SIM_OPTIONS_DISABLED=true`. Engineering choices, labelled: the $500
 * premium budget per contract and the pass cadence (the manager's schedule).
 *
 * Law of Creation: signal ⊗ contract. The third the join creates is the
 * option's own record (premium paid, premium sold, why), which neither the
 * share trade nor the chain holds alone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { quotePrice, quoteOptionPrice, getOpenPosition } from "@/lib/brokers/simulator";
import { MOMENTUM_EQUITY_FLOOR, nyDate, nyMinutes, nyWeekday } from "@/lib/brokers/live-momentum";
import { OPTION_PLAN, planEntryHold, planExit, planTakeProfitGain, type PlanExitReason } from "@/lib/brokers/option-plan";
import { isOwnerUserId } from "@/lib/auth/owner-id";
import { tradingDisabled } from "@/lib/trade/kill-switch";
import { confirmEntry, placeSimulatedOrder, type OrderInput } from "@/lib/trade/place-order";
import { closePaperPosition } from "@/lib/trade/close-position";
import { pickOptionContract } from "@/lib/trade/option-pick";
import { getTradePlan } from "@/lib/lifecycle/store";
import { ledgerWriter } from "@/lib/supabase/ledger";

/** Engineering choice: what one contract may cost, in dollars. */
export const SIM_OPTION_BUDGET = 500;

export interface OptionCandidate {
  plan_id: string;
  instrument: string;
  direction: "bullish" | "bearish";
  entry_trigger: number;
  invalidation: number;
}

export interface OptionPassResult {
  opened: string[];
  closed: string[];
  held: string[];
  errors: string[];
}

const empty = (): OptionPassResult => ({ opened: [], closed: [], held: [], errors: [] });

function enabled(): boolean {
  return process.env.SIM_OPTIONS_DISABLED !== "true";
}

/** Minutes until the 4:00 PM New York close. */
const minutesToClose = (ms: number) => 16 * 60 - nyMinutes(ms);

function marketOpenAt(ms: number): boolean {
  const day = nyWeekday(ms);
  const m = nyMinutes(ms);
  return day >= 1 && day <= 5 && m >= 9 * 60 + 30 && m < 16 * 60;
}

const EXIT_WORDS: Record<PlanExitReason | "take_profit", string> = {
  trade_closed: "The stock trade was closed.",
  stock_stop: "The stock broke the plan's stop.",
  cut: "Worth half its cost.",
  break_even: "Back to its cost after a 50% gain.",
  tp1: "The stock reached the plan's first level.",
  close_out: "Closing out before the Friday bell.",
  take_profit: "Reached its profit target.",
};

interface OptionExitRow {
  id: string;
  symbol: string;
  underlying: string;
  qty: number;
  entry_premium: number;
  stock_side: "long" | "short";
  stock_stop: number | null;
  stock_tp1: number | null;
  take_profit_gain: number;
  armed: boolean;
  plan_id: string | null;
}

/** The exit watch: one pass over every working option the trader holds. */
export async function watchSimOptions(supabase: SupabaseClient, userId: string, now = Date.now()): Promise<OptionPassResult> {
  const out = empty();
  if (!enabled() || !(await isOwnerUserId(userId))) return out;
  const { data, error } = await supabase.from("sim_option_exits").select("*").eq("user_id", userId).eq("status", "working");
  if (error) {
    out.errors.push(`Could not read the option exits: ${error.message}`);
    return out;
  }
  for (const r of (data ?? []) as Record<string, unknown>[]) {
    const row: OptionExitRow = {
      id: String(r.id),
      symbol: String(r.symbol),
      underlying: String(r.underlying),
      qty: Number(r.qty),
      entry_premium: Number(r.entry_premium),
      stock_side: r.stock_side === "short" ? "short" : "long",
      stock_stop: r.stock_stop == null ? null : Number(r.stock_stop),
      stock_tp1: r.stock_tp1 == null ? null : Number(r.stock_tp1),
      take_profit_gain: Number(r.take_profit_gain),
      armed: r.armed === true,
      plan_id: (r.plan_id as string | null) ?? null,
    };
    try {
      await watchOne(supabase, userId, row, now, out);
    } catch (e) {
      out.errors.push(`${row.symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

async function watchOne(supabase: SupabaseClient, userId: string, row: OptionExitRow, now: number, out: OptionPassResult): Promise<void> {
  const writer = ledgerWriter(supabase);
  const held = await getOpenPosition(supabase, userId, row.symbol);
  if (!held) {
    // Closed by hand: the watch ends with it.
    await writer.from("sim_option_exits").update({ status: "closed", closed_at: new Date(now).toISOString(), close_reason: "Closed by hand." }).eq("id", row.id).eq("status", "working");
    return;
  }
  const premium = await quoteOptionPrice(row.symbol);
  const stockPrice = await quotePrice(row.underlying, "us_equity");
  const priced = premium != null && Number.isFinite(premium) && premium > 0;
  const armed = row.armed || (priced && premium >= row.entry_premium * (1 + OPTION_PLAN.breakEvenAfter));
  const closeMin = minutesToClose(now);
  const reason: PlanExitReason | "take_profit" | null =
    priced && premium >= row.entry_premium * (1 + row.take_profit_gain) - 1e-9
      ? "take_profit"
      : planExit({
          avgEntry: row.entry_premium,
          current: priced ? premium : NaN,
          armed,
          stock: { side: row.stock_side, price: stockPrice ?? NaN, stop: row.stock_stop, tp1: row.stock_tp1 },
          toClose: closeMin,
          weekday: nyWeekday(now),
        });
  const nowIso = new Date(now).toISOString();
  if (reason == null || (reason !== "close_out" && !marketOpenAt(now))) {
    const why = reason == null ? `Holding: ${priced ? `premium ${premium}` : "no premium quote"}, ${armed ? "break-even sell armed" : "not yet up 50%"}.` : `Held: market closed (${EXIT_WORDS[reason]}).`;
    await writer.from("sim_option_exits").update({ armed, held_reason: why, last_checked_at: nowIso }).eq("id", row.id).eq("status", "working");
    out.held.push(`${row.symbol}: ${why}`);
    return;
  }
  const closed = await closePaperPosition(supabase, userId, row.symbol);
  if (!closed.ok) {
    out.errors.push(`${row.symbol}: ${closed.error}`);
    return;
  }
  await writer
    .from("sim_option_exits")
    .update({
      status: "closed",
      armed,
      closed_at: nowIso,
      last_checked_at: nowIso,
      close_reason: EXIT_WORDS[reason],
      exit_premium: closed.order?.filled_avg_price ?? (priced ? premium : null),
      held_reason: null,
    })
    .eq("id", row.id)
    .eq("status", "working");
  out.closed.push(`${row.symbol}: ${EXIT_WORDS[reason]}`);
}

/**
 * The entries: an option for each armed plan that scores Execute grade and has
 * confirmed, while the gates allow. `scores` is keyed `SYMBOL:direction` as
 * `readPlanScores` returns it.
 */
export async function openSimOptions(
  supabase: SupabaseClient,
  userId: string,
  candidates: readonly OptionCandidate[],
  scores: ReadonlyMap<string, number>,
  now = Date.now(),
): Promise<OptionPassResult> {
  const out = empty();
  if (!enabled() || candidates.length === 0 || !(await isOwnerUserId(userId))) return out;

  const { data: working } = await supabase.from("sim_option_exits").select("plan_id").eq("user_id", userId).eq("status", "working");
  let open = (working ?? []).length;
  const { data: everBought } = await supabase.from("sim_option_exits").select("plan_id").eq("user_id", userId).in("plan_id", candidates.map((c) => c.plan_id));
  const taken = new Set((everBought ?? []).map((r) => String((r as { plan_id: string }).plan_id)));

  const ready = candidates
    .filter((c) => (scores.get(`${c.instrument.toUpperCase()}:${c.direction}`) ?? -1) >= OPTION_PLAN.minScore && !taken.has(c.plan_id))
    .sort((a, b) => (scores.get(`${b.instrument.toUpperCase()}:${b.direction}`) ?? 0) - (scores.get(`${a.instrument.toUpperCase()}:${a.direction}`) ?? 0));

  for (const c of ready) {
    const hold = planEntryHold({
      minutes: nyMinutes(now),
      toClose: minutesToClose(now),
      weekday: nyWeekday(now),
      today: nyDate(now),
      marketOpen: marketOpenAt(now),
      halted: tradingDisabled(),
      // The simulated book has no day-trade rule and no day-loss lock of its own here.
      equity: Math.max(MOMENTUM_EQUITY_FLOOR, 1_000),
      lastEquity: Math.max(MOMENTUM_EQUITY_FLOOR, 1_000),
      openContracts: open,
      dayTradesFree: Infinity,
      lossStreakDate: null,
    });
    if (hold) {
      out.held.push(`${c.instrument}: ${hold}`);
      break; // a gate that holds one holds all
    }
    try {
      const bought = await openOne(supabase, userId, c, now);
      if (typeof bought === "string") out.held.push(`${c.instrument}: ${bought}`);
      else {
        open += 1;
        out.opened.push(bought.symbol);
      }
    } catch (e) {
      out.errors.push(`${c.instrument}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

async function openOne(supabase: SupabaseClient, userId: string, c: OptionCandidate, now: number): Promise<string | { symbol: string }> {
  const long = c.direction === "bullish";
  // The entry must have confirmed on closed bars, as for a share entry.
  const confirm = await confirmEntry(supabase, userId, {
    symbol: c.instrument,
    assetClass: "equity",
    side: long ? "buy" : "sell",
    sourcePlanId: c.plan_id,
    entryStop: Number(c.invalidation),
  });
  if (confirm.refusal) return String(confirm.refusal.body.error ?? "The entry has not confirmed yet.");

  const plan = await getTradePlan(supabase, userId, c.plan_id).catch(() => null);
  const tp1 = plan?.coordinates?.takeProfit1 ?? null;
  const price = await quotePrice(c.instrument, "us_equity");
  if (price == null || !(price > 0)) return "No live price for the stock.";
  const got = await pickOptionContract({ underlying: c.instrument, type: long ? "call" : "put", price, tp1, budget: SIM_OPTION_BUDGET, now: new Date(now) });
  if ("reason" in got) return got.reason;
  const { pick, delta } = got;
  const qty = 1;
  const input: OrderInput = {
    symbol: pick.symbol,
    assetClass: "option",
    side: "buy",
    qty,
    mode: "paper",
    entryMode: "now",
    referencePrice: pick.ask,
    intradaySourced: false,
    optionDetail: { strike: pick.strike, type: long ? "call" : "put", expiration: pick.expiration, premium: pick.ask, contractCost: Number((pick.ask * 100).toFixed(2)), delta },
  };
  const placed = await placeSimulatedOrder(supabase, userId, input, { automated: true });
  if (placed.status < 200 || placed.status >= 300) return String(placed.body.error ?? placed.body.message ?? `Not placed (status ${placed.status}).`);

  const position = await getOpenPosition(supabase, userId, pick.symbol);
  const paid = position?.avg_entry_price && position.avg_entry_price > 0 ? Number(position.avg_entry_price) : pick.ask;
  const gain = planTakeProfitGain(pick.ask * 100 * qty);
  const { error } = await ledgerWriter(supabase).from("sim_option_exits").insert({
    user_id: userId,
    plan_id: c.plan_id,
    symbol: pick.symbol,
    underlying: c.instrument.toUpperCase(),
    option_type: long ? "call" : "put",
    qty,
    entry_premium: paid,
    stock_side: long ? "long" : "short",
    stock_stop: Number(c.invalidation),
    stock_tp1: tp1,
    take_profit_gain: gain,
  });
  // The contract is held either way; without its row nothing would watch it,
  // so say so loudly instead of dropping the error.
  if (error) throw new Error(`Bought ${pick.symbol} but its exit watch could not be saved: ${error.message}`);
  return { symbol: pick.symbol };
}
