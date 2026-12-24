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
 * - **Contract.** `pickOptionContract` with Gann's rule (owner, 2026-12-09:
 *   "Test the 30 day rule on paper"): 30 to 60 days out, nearest 30, the
 *   strike 3 points out of the money and never further, open interest of 100
 *   or more, a small spread. The same-day lane keeps today's expiration.
 * - **Entry gates.** `planEntryHold` (Monday to Thursday, not in the last 15
 *   minutes, two open at most, halted, floor), the account's loss lock and
 *   three-loss pause (`lib/risk/autoEntryHold.ts`), and the away and rest
 *   windows the manager already holds.
 * - **Exit watch.** Each pass: sold at +100% (+50% while the budget is small),
 *   at half its cost, back at its cost once it has been up 50%, when the
 *   stock breaks the plan's stop or reaches its TP1, and in the last 55
 *   minutes of its expiration day, or of a Friday when the owner's Friday
 *   switch is on (`planExit`, the same rules as the Alpaca plan). The
 *   reason an open contract is held is stored on its row.
 *
 * Two lanes, one watch. The plan lane above; and a same-day lane for the
 * most liquid funds (SPY, QQQ; owner, 2026-12-08), which buys today's
 * expiration when a fresh scan reads Execute grade with volume above its
 * average and volatility not low, open interest of 100 or more and a very
 * small spread, and sells before the bell. The owner's run to $15,000 uses the
 * lenient profile (`SIM_OPTION_PROFILE`): a bigger budget, more contracts at
 * once, entries on any weekday. The baseline is what a member would get.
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
import { scanTicker } from "@/lib/scanTicker";
import type { ScanResult } from "@/lib/types";
import { OPTION_PLAN, planEntryHold, readOptionPrefs, planExit, planTakeProfitGain, type PlanExitReason } from "@/lib/brokers/option-plan";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { isOwnerUserId } from "@/lib/auth/owner-id";
import { autoEntryHold } from "@/lib/risk/autoEntryHold";
import { tradingDisabled } from "@/lib/trade/kill-switch";
import { confirmEntry, placeSimulatedOrder, type OrderInput } from "@/lib/trade/place-order";
import { closePaperPosition } from "@/lib/trade/close-position";
import { pickOptionContract } from "@/lib/trade/option-pick";
import { getTradePlan } from "@/lib/lifecycle/store";
import { ledgerWriter } from "@/lib/supabase/ledger";
import { logOption, noticeOption } from "@/lib/trade/sim-option-log";
import { SURGE_SIGNAL, readMinuteBars, surgeEnabled, surgeEntryHold, surgeFaded } from "@/lib/trade/sim-option-surge";
import { WATCH_SCORE_THRESHOLD } from "@/lib/scoring/weights";
import type { Bar } from "@/lib/types";

/**
 * Engineering choices, labelled. The baseline is the general rule; the lenient
 * profile is the owner's, for the run to $15,000 (owner, 2026-12-08: "cautiously
 * aggressive"). Spreads are fractions of the ask.
 */
export const SIM_OPTION_PROFILE = {
  baseline: { budget: 500, maxOpen: OPTION_PLAN.maxOpen, spread: OPTION_PLAN.maxSpreadFrac, etfSpread: 0.05 },
  lenient: { budget: 1000, maxOpen: 4, spread: 0.1, etfSpread: 0.05 },
} as const;
export type SimOptionProfile = (typeof SIM_OPTION_PROFILE)[keyof typeof SIM_OPTION_PROFILE];
/** Today's expiration is bought only on these (the most liquid funds). */
export const SAME_DAY_ETFS: readonly string[] = ["SPY", "QQQ"];
/** Engineering choice: volume must be at least its average, to count as supported. */
export const SAME_DAY_MIN_RELATIVE_VOLUME = 1;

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

const EXIT_WORDS: Record<PlanExitReason | "take_profit" | "fade", string> = {
  trade_closed: "The stock trade was closed.",
  stock_stop: "The stock broke the plan's stop.",
  cut: "Worth half its cost.",
  break_even: "Back to its cost after a 50% gain.",
  tp1: "The stock reached the plan's first level.",
  close_out: "Closing out before the bell (its expiration day, or a Friday with the Friday switch on).",
  close_gain: "Closed the day up 20% or more.",
  expiry_window: "Two trading days or less to expiry.",
  take_profit: "Reached its profit target.",
  fade: "Volume faded after the surge.",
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
  same_day: boolean;
  /** "surge" for the surge lane (`sim-option-surge.ts`, migration 0168); null for the others. */
  entry_signal: string | null;
  opened_at: string | null;
}

/** The exit watch: one pass over every working option the trader holds. */
export async function watchSimOptions(supabase: SupabaseClient, userId: string, now = Date.now(), deps: WatchDeps = {}): Promise<OptionPassResult> {
  const out = empty();
  if (!enabled() || !(await isOwnerUserId(userId))) return out;
  const { data, error } = await supabase.from("sim_option_exits").select("*").eq("user_id", userId).eq("status", "working");
  if (error) {
    out.errors.push(`Could not read the option exits: ${error.message}`);
    return out;
  }
  const fridayCloseOut = (data ?? []).length > 0 ? (await readOptionPrefs(supabase, userId)).fridayCloseOut : false;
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
      same_day: r.same_day === true,
      entry_signal: typeof r.entry_signal === "string" ? r.entry_signal : null,
      opened_at: typeof r.opened_at === "string" ? r.opened_at : null,
    };
    try {
      await watchOne(supabase, userId, row, now, out, fridayCloseOut, deps);
    } catch (e) {
      out.errors.push(`${row.symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/** Deps the watch reads, replaceable in tests. */
export interface WatchDeps {
  minuteBars?: (symbols: readonly string[], now: Date) => Promise<Map<string, Bar[]>>;
}

async function watchOne(supabase: SupabaseClient, userId: string, row: OptionExitRow, now: number, out: OptionPassResult, fridayCloseOut = false, deps: WatchDeps = {}): Promise<void> {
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
  // A surge trade is an intraday trade: it closes out before the bell like a
  // same-day contract, and it is sold once the surge's volume fades.
  const surge = row.entry_signal === SURGE_SIGNAL;
  const openedMs = row.opened_at ? Date.parse(row.opened_at) : NaN;
  let faded = false;
  if (surge && Number.isFinite(openedMs)) {
    const bars = (await (deps.minuteBars ?? readMinuteBars)([row.underlying], new Date(now)).catch(() => new Map<string, Bar[]>())).get(row.underlying.toUpperCase()) ?? [];
    faded = surgeFaded(bars, row.stock_side, openedMs);
  }
  const reason: PlanExitReason | "take_profit" | "fade" | null =
    priced && premium >= row.entry_premium * (1 + row.take_profit_gain) - 1e-9
      ? "take_profit"
      : (planExit({
          avgEntry: row.entry_premium,
          current: priced ? premium : NaN,
          armed,
          stock: { side: row.stock_side, price: stockPrice ?? NaN, stop: row.stock_stop, tp1: row.stock_tp1 },
          toClose: closeMin,
          weekday: nyWeekday(now),
          sameDay: row.same_day || surge,
          fridayCloseOut,
          expiresToday: parseOccSymbol(row.symbol)?.expiration === nyDate(now),
        }) ?? (faded ? "fade" : null));
  // A same-day or surge contract closes out before the bell on any weekday.
  const words = reason === "close_out" && (row.same_day || surge) ? "Closing out before the bell." : reason ? EXIT_WORDS[reason] : "";
  const nowIso = new Date(now).toISOString();
  if (reason == null || (reason !== "close_out" && !marketOpenAt(now))) {
    const why = reason == null ? `Holding: ${priced ? `premium ${premium}` : "no premium quote"}, ${armed ? "break-even sell armed" : "not yet up 50%"}.` : `Held: market closed (${words}).`;
    await writer.from("sim_option_exits").update({ armed, held_reason: why, last_checked_at: nowIso }).eq("id", row.id).eq("status", "working");
    out.held.push(`${row.symbol}: ${why}`);
    // One record line a day per reason; the premium's change is not a new reason.
    await logOption(supabase, userId, "held", row.symbol, reason == null ? (armed ? "Holding: break-even sell armed." : "Holding: no exit rule has fired.") : why, now);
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
      close_reason: words,
      exit_premium: closed.order?.filled_avg_price ?? (priced ? premium : null),
      held_reason: null,
    })
    .eq("id", row.id)
    .eq("status", "working");
  out.closed.push(`${row.symbol}: ${words}`);
  const sold = closed.order?.filled_avg_price ?? (priced ? premium : null);
  const result = sold != null ? ` Paid $${row.entry_premium.toFixed(2)}, sold at $${Number(sold).toFixed(2)} a share (${(((Number(sold) - row.entry_premium) / row.entry_premium) * 100).toFixed(0)}%).` : "";
  await logOption(supabase, userId, "sold", row.symbol, `${words}${result}`, now);
  await noticeOption(supabase, userId, row.underlying, `Sold ${row.underlying} option`, `${row.symbol}: ${words}${result}`);
}

/** The owner runs the lenient profile for the run to $15,000; the baseline is what a member would get. */
function profileFor(): SimOptionProfile {
  return SIM_OPTION_PROFILE.lenient;
}

/** Why no entry is made this pass, or null. Weekday and last-hour rules are the same-day ones (any weekday, nothing in the last hour). */
function entryHold(now: number, open: number, profile: SimOptionProfile): string | null {
  return planEntryHold({
    minutes: nyMinutes(now),
    toClose: minutesToClose(now),
    weekday: nyWeekday(now),
    today: nyDate(now),
    marketOpen: marketOpenAt(now),
    halted: tradingDisabled(),
    // The simulated book has no day-trade rule; its loss lock and pause are `lossHold`'s.
    equity: Math.max(MOMENTUM_EQUITY_FLOOR, 1_000),
    lastEquity: Math.max(MOMENTUM_EQUITY_FLOOR, 1_000),
    // The plan's gate caps at `OPTION_PLAN.maxOpen`; a profile that allows more shifts the count.
    openContracts: Math.max(0, open - (profile.maxOpen - OPTION_PLAN.maxOpen)),
    dayTradesFree: Infinity,
    lossStreakDate: null,
    sameDay: true,
  });
}

/** The account's loss lock or pause (`lib/risk/autoEntryHold.ts`), or null. Entries only; the exit watch never asks. */
async function lossHold(supabase: SupabaseClient, userId: string, now: number): Promise<string | null> {
  return (await autoEntryHold(supabase, userId, new Date(now)))?.reason ?? null;
}

/**
 * The entries: an option for each armed plan that scores Execute grade and has
 * confirmed, while the gates allow, then the same-day lane on the liquid funds.
 * `scores` is keyed `SYMBOL:direction` as `readPlanScores` returns it.
 */
export async function openSimOptions(
  supabase: SupabaseClient,
  userId: string,
  candidates: readonly OptionCandidate[],
  scores: ReadonlyMap<string, number>,
  now = Date.now(),
  deps: { scan?: (symbol: string) => Promise<ScanResult> } = {},
): Promise<OptionPassResult> {
  const out = empty();
  if (!enabled() || !(await isOwnerUserId(userId))) return out;
  const profile = profileFor();

  const { data: working, error: workingError } = await supabase.from("sim_option_exits").select("plan_id, underlying").eq("user_id", userId).eq("status", "working");
  // Without the open contracts read, the count and the one-per-stock rule would pass anything: buy nothing.
  if (workingError) {
    out.errors.push(`open contracts: ${workingError.message}`);
    return out;
  }
  let open = (working ?? []).length;
  // One contract per underlying: two plans on one stock (a re-buy beside the first) must not double it.
  const carriedUnderlyings = new Set((working ?? []).map((r) => String((r as { underlying?: string }).underlying ?? "").toUpperCase()).filter(Boolean));
  const { data: everBought } =
    candidates.length > 0
      ? await supabase.from("sim_option_exits").select("plan_id").eq("user_id", userId).in("plan_id", candidates.map((c) => c.plan_id))
      : { data: [] };
  const taken = new Set((everBought ?? []).map((r) => String((r as { plan_id: string }).plan_id)));

  const ready = candidates
    .filter((c) => (scores.get(`${c.instrument.toUpperCase()}:${c.direction}`) ?? -1) >= OPTION_PLAN.minScore && !taken.has(c.plan_id))
    .sort((a, b) => (scores.get(`${b.instrument.toUpperCase()}:${b.direction}`) ?? 0) - (scores.get(`${a.instrument.toUpperCase()}:${a.direction}`) ?? 0));

  const note = async (symbol: string, bought: string | { symbol: string }) => {
    if (typeof bought === "string") {
      out.held.push(`${symbol}: ${bought}`);
      await logOption(supabase, userId, "held", symbol, bought, now);
    } else {
      open += 1;
      carriedUnderlyings.add(symbol.toUpperCase());
      out.opened.push(bought.symbol);
    }
  };

  for (const c of ready) {
    if (carriedUnderlyings.has(c.instrument.toUpperCase())) continue;
    const hold = entryHold(now, open, profile) ?? (await lossHold(supabase, userId, now));
    if (hold) {
      out.held.push(`${c.instrument}: ${hold}`);
      await logOption(supabase, userId, "held", c.instrument, hold, now);
      return out; // a gate that holds one holds all, the fund lane included
    }
    try {
      await note(c.instrument, await openFromPlan(supabase, userId, c, now, profile));
    } catch (e) {
      out.errors.push(`${c.instrument}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // The same-day lane: the most liquid funds, today's expiration.
  for (const symbol of SAME_DAY_ETFS) {
    if (carriedUnderlyings.has(symbol)) continue;
    const hold = entryHold(now, open, profile) ?? (await lossHold(supabase, userId, now));
    if (hold) {
      out.held.push(`${symbol}: ${hold}`);
      await logOption(supabase, userId, "held", symbol, hold, now);
      break;
    }
    try {
      await note(symbol, await openSameDayFund(supabase, userId, symbol, now, profile, deps.scan ?? ((s) => scanTicker(s))));
    } catch (e) {
      out.errors.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

async function openFromPlan(supabase: SupabaseClient, userId: string, c: OptionCandidate, now: number, profile: SimOptionProfile): Promise<string | { symbol: string }> {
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
  return buyContract(supabase, userId, {
    underlying: c.instrument,
    long,
    planId: c.plan_id,
    stop: Number(c.invalidation),
    tp1: plan?.coordinates?.takeProfit1 ?? null,
    sameDay: false,
    now,
    profile,
  });
}

/** A fresh scan of a liquid fund: Execute grade, volume above its average, volatility not low. */
async function openSameDayFund(
  supabase: SupabaseClient,
  userId: string,
  symbol: string,
  now: number,
  profile: SimOptionProfile,
  scan: (symbol: string) => Promise<ScanResult>,
): Promise<string | { symbol: string }> {
  // One same-day contract per fund per session.
  const since = new Date(now - 10 * 3_600_000).toISOString();
  const { data: today } = await supabase.from("sim_option_exits").select("id").eq("user_id", userId).eq("underlying", symbol).eq("same_day", true).gte("opened_at", since).limit(1);
  if ((today ?? []).length > 0) return "Already bought a same-day contract on this fund today.";

  const r = await scan(symbol);
  if (r.decision.outputState !== "Execute" || r.decision.resting) return `Not an Execute-grade setup now (${r.decision.outputState}, ${r.decision.score}/9).`;
  if (r.direction === "none" || !r.levels) return "No direction or levels to trade.";
  const rvol = r.volumeRead?.relativeVolumeIndex;
  if (rvol == null || !(rvol >= SAME_DAY_MIN_RELATIVE_VOLUME)) return "Volume does not support it (under its average).";
  if (!r.volatilityRead || r.volatilityRead.regime === "low") return "Volatility is too low to support it.";
  return buyContract(supabase, userId, {
    underlying: symbol,
    long: r.direction === "bullish",
    planId: null,
    stop: r.levels.stopLoss,
    tp1: r.levels.takeProfit1,
    sameDay: true,
    now,
    profile,
    price: r.currentPrice,
  });
}

async function buyContract(
  supabase: SupabaseClient,
  userId: string,
  q: { underlying: string; long: boolean; planId: string | null; stop: number; tp1: number | null; sameDay: boolean; now: number; profile: SimOptionProfile; price?: number; entrySignal?: typeof SURGE_SIGNAL },
): Promise<string | { symbol: string }> {
  const price = q.price ?? (await quotePrice(q.underlying, "us_equity"));
  if (price == null || !(price > 0)) return "No live price for the underlying.";
  const type = q.long ? "call" : "put";
  const got = await pickOptionContract({
    underlying: q.underlying,
    type,
    price,
    tp1: q.tp1,
    budget: q.profile.budget,
    now: new Date(q.now),
    sameDay: q.sameDay,
    maxSpreadFrac: q.sameDay ? q.profile.etfSpread : q.profile.spread,
    // The plan lane tests Gann's 30-day contract on paper (owner, 2026-12-09).
    ...(q.sameDay ? {} : { rule: "gann30" as const }),
  });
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
    intradaySourced: q.sameDay,
    optionDetail: { strike: pick.strike, type, expiration: pick.expiration, premium: pick.ask, contractCost: Number((pick.ask * 100).toFixed(2)), delta },
  };
  const placed = await placeSimulatedOrder(supabase, userId, input, { automated: true });
  if (placed.status < 200 || placed.status >= 300) return String(placed.body.error ?? placed.body.message ?? `Not placed (status ${placed.status}).`);

  const position = await getOpenPosition(supabase, userId, pick.symbol);
  const paid = position?.avg_entry_price && position.avg_entry_price > 0 ? Number(position.avg_entry_price) : pick.ask;
  const { error } = await ledgerWriter(supabase).from("sim_option_exits").insert({
    user_id: userId,
    plan_id: q.planId,
    symbol: pick.symbol,
    underlying: q.underlying.toUpperCase(),
    option_type: type,
    qty,
    entry_premium: paid,
    stock_side: q.long ? "long" : "short",
    stock_stop: q.stop,
    stock_tp1: q.tp1,
    take_profit_gain: planTakeProfitGain(pick.ask * 100 * qty),
    same_day: q.sameDay,
    // Only the surge lane writes the column, so the other lanes keep working
    // on a database without migration 0168.
    ...(q.entrySignal ? { entry_signal: q.entrySignal } : {}),
  });
  // The contract is held either way; without its row nothing would watch it,
  // so say so loudly instead of dropping the error.
  if (error) throw new Error(`Bought ${pick.symbol} but its exit watch could not be saved: ${error.message}`);
  const what = `Bought 1 ${q.underlying.toUpperCase()} ${type} (${pick.symbol}), strike ${pick.strike}, expires ${pick.expiration}, at about $${paid.toFixed(2)} a share ($${(paid * 100).toFixed(0)} a contract)${q.sameDay ? ", a same-day contract sold before the bell" : ""}${q.entrySignal === SURGE_SIGNAL ? ", on a volume surge; sold when the volume fades or before the bell" : ""}.`;
  await logOption(supabase, userId, "bought", pick.symbol, what, q.now);
  await noticeOption(supabase, userId, q.underlying.toUpperCase(), `Bought ${q.underlying.toUpperCase()} option`, what);
  return { symbol: pick.symbol };
}

/**
 * The surge lane's entries (`sim-option-surge.ts`): for each armed plan of
 * Watch grade or better, a contract when the minute bars show a surge in the
 * plan's direction. Run from the five-minute options watch. `plans` are the
 * trader's armed share plans; `scores` keyed `SYMBOL:direction`.
 */
export async function openSurgeOptions(
  supabase: SupabaseClient,
  userId: string,
  plans: readonly OptionCandidate[],
  scores: ReadonlyMap<string, number>,
  now = Date.now(),
  deps: WatchDeps = {},
): Promise<OptionPassResult> {
  const out = empty();
  if (!surgeEnabled() || !(await isOwnerUserId(userId))) return out;
  if (!marketOpenAt(now)) return out;
  const profile = profileFor();

  // The lane's column (migration 0168). Until it exists nothing is bought:
  // without it a surge contract could not be told from a plan contract, and
  // its fade exit would never run.
  const probe = await supabase.from("sim_option_exits").select("entry_signal").limit(1);
  if (probe.error) {
    out.held.push("surge: waiting for the option exits table to gain its entry-signal column (migration 0168).");
    return out;
  }
  const { data: working, error: workingError } = await supabase.from("sim_option_exits").select("underlying").eq("user_id", userId).eq("status", "working");
  if (workingError) {
    out.errors.push(`open contracts: ${workingError.message}`);
    return out;
  }
  let open = (working ?? []).length;
  const carried = new Set((working ?? []).map((r) => String((r as { underlying?: string }).underlying ?? "").toUpperCase()).filter(Boolean));
  // One surge contract per stock a session.
  const since = new Date(now - 10 * 3_600_000).toISOString();
  const { data: surgedToday, error: surgedError } = await supabase
    .from("sim_option_exits")
    .select("underlying")
    .eq("user_id", userId)
    .eq("entry_signal", SURGE_SIGNAL)
    .gte("opened_at", since);
  if (surgedError) {
    out.errors.push(`today's surge contracts: ${surgedError.message}`);
    return out;
  }
  for (const r of surgedToday ?? []) carried.add(String((r as { underlying?: string }).underlying ?? "").toUpperCase());

  const ready = plans
    .filter((p) => (scores.get(`${p.instrument.toUpperCase()}:${p.direction}`) ?? -1) >= WATCH_SCORE_THRESHOLD)
    .filter((p) => !carried.has(p.instrument.toUpperCase()));
  if (ready.length === 0) return out;
  const symbols = [...new Set(ready.map((p) => p.instrument.toUpperCase()))];
  const bars = await (deps.minuteBars ?? readMinuteBars)(symbols, new Date(now));

  for (const p of ready) {
    const symbol = p.instrument.toUpperCase();
    if (carried.has(symbol)) continue;
    const long = p.direction === "bullish";
    const stop = Number(p.invalidation);
    const why = surgeEntryHold(bars.get(symbol) ?? [], long ? "long" : "short", Number.isFinite(stop) ? stop : null);
    if (why) {
      out.held.push(`${symbol}: ${why}`);
      continue;
    }
    const hold = entryHold(now, open, profile) ?? (await lossHold(supabase, userId, now));
    if (hold) {
      out.held.push(`${symbol}: ${hold}`);
      await logOption(supabase, userId, "held", symbol, hold, now);
      break;
    }
    try {
      const plan = await getTradePlan(supabase, userId, p.plan_id).catch(() => null);
      const last = bars.get(symbol)?.at(-1)?.c;
      const bought = await buyContract(supabase, userId, {
        underlying: symbol,
        long,
        planId: p.plan_id,
        stop,
        tp1: plan?.coordinates?.takeProfit1 ?? null,
        sameDay: false,
        now,
        profile,
        ...(last != null && last > 0 ? { price: last } : {}),
        entrySignal: SURGE_SIGNAL,
      });
      if (typeof bought === "string") {
        out.held.push(`${symbol}: ${bought}`);
        await logOption(supabase, userId, "held", symbol, bought, now);
      } else {
        open += 1;
        carried.add(symbol);
        out.opened.push(bought.symbol);
      }
    } catch (e) {
      out.errors.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}
