/**
 * The owner's options plan (owner, 2026-11-13: "Go with A"; "Add the rules
 * to the live account as well. This what we're going to use to trade"). It
 * replaces the day's momentum rules on both of the owner's accounts: his
 * connected live account and, as practice at the live account's size, the
 * paper account. Plan text: project files, `options-plan/`, section 4.
 *
 * Each trade is a stock trade the app itself opened, carried as an option:
 * - **Selection.** An automated position the owner's Automated Portfolio
 *   Manager opened in the simulator (an armed plan, entered on the
 *   pullback once its entry confirmed on closed bars, `lib/trade/place-order.ts`),
 *   whose setup scores Execute grade (`EXECUTE_SCORE_THRESHOLD` or more of
 *   nine) in the trade's direction, followed within the hour. A call for a
 *   long, a put for a short. Monday to Thursday only, and not on the dates
 *   in `OPTION_PLAN.noEntryDates`.
 * - **Contract (owner, 2026-12-09).** About 30 days out (30 to 45), the
 *   strike inside the expected move (the stock's 14-session average daily
 *   range x trading days to expiry, `chooseLiveContract`'s `expectedMove`),
 *   closest to the money that the cash buys. This is the owner's rule for his
 *   two accounts, tested on paper first (live buys stay paused). The rest of
 *   this paragraph is the earlier rule, kept for same-day tests:
 *   at least 7 calendar days out (never the expiring week),
 *   a spread within 20% of the ask (half the ask while a trade's budget is
 *   under $200, the owner's choice for the small account), the strike
 *   nearest the trade's TP1 when it has one (the owner's way: a cheaper
 *   contract out of the money at the target, sold early on a profit), open interest of 100 or more, the one
 *   closest to the money that the cash above the $18 reserve buys, then the
 *   expiration nearest 30 days. None qualifying means no trade.
 * - **Exits, whichever first.** The stock reaches the trade's TP1, breaks
 *   its stop, or the app closes the stock trade; the option doubles (a
 *   resting limit at +100%, or +50% while a trade's budget is under $200,
 *   the owner's choice for the small account); it falls to half its cost; once it has been up
 *   50% it is sold back at its cost (break-even); and every contract is sold
 *   in the last two runs of its expiration day, or of a Friday session when
 *   the owner's Friday switch is on (owner, 2026-12-09: the Friday sale
 *   "should have been a suggestion to toggle on", off by default; migration
 *   0169). A long contract is never left to expire: one that finishes in the
 *   money is exercised, which the account cannot pay for.
 * - **Brakes.** At most two open (one under $20 of equity); none under $15
 *   or once the account is down 10% on the day; none on the day of a second
 *   loss in a row or the trading day after it, nor in a run that sold (its
 *   sale is not yet in the orders read); and one day trade always kept for
 *   an emergency same-day exit (a stop, a cut or the break-even) of each
 *   contract bought today, so a same-day take-profit uses a day trade only
 *   when another stays free.
 *
 * **Orders (owner, 2026-12-30).** A buy's limit is the ask it was chosen at,
 * never the budget. Each buy is recorded with its own reference before it is
 * sent (`plan_claim`, status `sending`) and looked up at the broker by that
 * reference (`accountForBuys`); nothing new is bought while one is
 * unaccounted for. A contract is not sold because its setup left Execute: it
 * is held on the stop it was bought on (`readTradesWithoutLine`), and only a
 * simulator trade that has really closed takes its contract with it.
 *
 * The half-hour schedule checks the stop, cut and break-even only twice an
 * hour: an option takes no stop order. Engineering choices, labelled: the
 * hour's follow window, the 15-minute entry cutoff, the Friday close-out
 * runs, the 45-day reach and the strike band read.
 */

import { DAY_TRADE_LIMIT_ACTIVE } from "@/lib/brokers/day-trade-rule";
import { settledCash } from "@/lib/brokers/settled-cash";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  cancelOrder,
  closePosition,
  getOpenOrdersNested,
  getOrder,
  getOrderByClientId,
  listOptionContracts,
  listOrders,
  placeOrder,
  type AlpacaAccount,
  type AlpacaCreds,
  type AlpacaOrder,
  type AlpacaPosition,
} from "@/lib/brokers/alpaca";
import { fetchDayRanges, fetchOptionSnapshots } from "@/lib/data/alpaca";
import { chooseLiveContract, ceilTick, liveOptionBudget, type ChainSnapshot } from "@/lib/brokers/live-options";
import { dayLossWarning, MOMENTUM_EQUITY_FLOOR, nyDate, nyMinutes, nyWeekday } from "@/lib/brokers/live-momentum";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { tradingDisabled } from "@/lib/trade/kill-switch";
import { EXECUTE_SCORE_THRESHOLD } from "@/lib/scoring/weights";
import { readEntryConfirmationNow } from "@/lib/lifecycle/confirmNow";
import { noticeLiveEvent } from "@/lib/brokers/live-notice";
import { GANN_OPTION_DAYS } from "@/lib/options/gannOptionPlan";
import { averageDailyRange } from "@/lib/brokers/live-options";
import { getMarketDataProvider } from "@/lib/data/provider";
import { holdHonoured, readLiveOverrides, type ContractOverride } from "@/lib/brokers/live-overrides";

/** The mean true range of the last 14 sessions closed before `now`'s New York date. */
export async function readDailyRange(symbol: string, now: number): Promise<number | null> {
  const from = new Date(now - 45 * 86_400_000);
  const bars = (await getMarketDataProvider().fetchBars(symbol, "1Day", from, null, "us_equity")) ?? [];
  const today = nyDate(now);
  const closed = bars.filter((b) => nyDate(Date.parse(String(b.t))) < today);
  return averageDailyRange(closed.map((b) => ({ h: Number(b.h), l: Number(b.l), c: Number(b.c) })));
}

export const OPTION_PLAN = {
  /** Owner's plan: the option doubles. */
  takeProfit: 1,
  /** Owner, 2026-11-13 ("$5 wins are good. smaller wins are ok"): the take-profit while a trade's budget is under `smallBudget`. */
  smallBudgetTakeProfit: 0.5,
  /** Owner's plan: sold at half its cost. */
  cut: 0.5,
  /** Owner's plan: once up this much, the stop is the cost. */
  breakEvenAfter: 0.5,
  maxOpen: 2,
  /** Under this equity, one open trade at a time. */
  smallAccount: 20,
  minDays: 7,
  maxDays: 45,
  maxSpreadFrac: 0.2,
  /**
   * Owner, 2026-11-13 (decision card, "Loosen the spread rule"): while a
   * trade's budget is under `smallBudget`, a spread up to half the ask is
   * taken. A contract must still be bid. Engineering choices: the half, and
   * $200 (the cheapest contract within 20% on that day's setups was $187).
   */
  smallBudgetSpreadFrac: 0.5,
  smallBudget: 200,
  minOpenInterest: 100,
  /** The most a contract may cost a share (owner, 2026-12-30, approved option rules; ref: SRC-001 Ch. 19A). */
  maxPremium: { call: 1.42, put: 1.37 },
  /**
   * Engineering choice: a buy the broker has no record of this long after it
   * was recorded never arrived. Sooner, it may still be on its way.
   */
  orderLostAfterMs: 2 * 60 * 1000,
  /** Owner, 2026-12-08: no contract under a delta of .24 ... */
  minDelta: 0.24,
  /**
   * ... but only once the account is over $200 (owner, 2026-12-08: the rule
   * "will not apply to my accounts until they are north of $200"). Under it the
   * strike may sit out of the money, bought cheap just before a move the
   * surge identifier sees.
   */
  deltaFloorEquity: 200,
  minScore: EXECUTE_SCORE_THRESHOLD,
  /** Losses in a row that raise a warning through the next trading day (never a hold, owner 2026-12-16). */
  lossesInARow: 2,
  /** Day trades always kept for an emergency same-day exit. */
  dayTradeReserve: 1,
  /** No new entries (the Thanksgiving week's change window). */
  noEntryDates: ["2026-11-25", "2026-11-27"] as readonly string[],
  /** Engineering choice: a simulator open older than this is not followed. */
  followWindowMs: 60 * 60 * 1000,
  /** Engineering choice: no entry this close to the close. */
  entryStopsBeforeCloseMin: 15,
  /** Engineering choice: Friday's sales start this close to the close (two runs). */
  closeOutBeforeCloseMin: 55,
  /**
   * The tested exit (owner, 2026-12-10, decision card "Build the tested rule
   * first"; /mnt options-study expected-move-vs-first-target-2026-12-09):
   * sold at the first close up 20%, out on the stock's stop, out 2 trading
   * days before expiry, and only on a narrow spread (under 10% of the ask).
   */
  testedCloseGain: 0.2,
  testedExitDaysBefore: 2,
  testedSpreadFrac: 0.1,
  /** Engineering choices: chains read in one run, and the strike band read. */
  chainsPerRun: 3,
  strikeBand: 0.5,
} as const;

/**
 * Same-day test days on the paper account only (owner, 2026-11-13: "Have
 * the paper account take some same day trades today, just to test"). On
 * these New York dates paper may enter on any weekday, follows the day's
 * Execute-grade setups as well as the app's own trades (the runner adds
 * them), may buy a contract expiring that day, needs momentum to enter
 * (`sameDayMomentum`), and sells everything before the close. Live has its
 * own list, `LIVE_SAME_DAY_DAYS`.
 */
export const PAPER_TEST_DAYS: readonly string[] = ["2026-11-13"];
/**
 * Same-day days on the live account (owner, 2026-11-13, asked whether live
 * should buy that day's expiring contracts too: "if there is clear evidence
 * that price is rising with momentum. then yes"). As a paper test day, plus:
 * every entry needs momentum (`sameDayMomentum`), and an entry keeps one day
 * trade beyond the emergency reserve so the next week can still trade.
 */
export const LIVE_SAME_DAY_DAYS: readonly string[] = ["2026-11-13"];
/** Engineering choice: "still running" is within this fraction of the day's high (a rise) or low (a fall). */
const SAME_DAY_RUNNING = 0.01;

/**
 * Clear momentum on a same-day day: price has cleared the setup's entry
 * level in the trade's direction and is still running (within 1% of the
 * day's high for a rise, its low for a fall).
 */
export function sameDayMomentum(side: "long" | "short", entry: number | null | undefined, r: { price: number; high: number; low: number } | undefined): boolean {
  if (!r || !(r.price > 0) || entry == null || !(entry > 0)) return false;
  return side === "long"
    ? r.price > entry && r.price >= r.high * (1 - SAME_DAY_RUNNING)
    : r.price < entry && r.price <= r.low * (1 + SAME_DAY_RUNNING);
}
/** Engineering choice: a same-day test buys nothing in the session's last hour. */
const PAPER_TEST_ENTRY_STOPS_BEFORE_CLOSE_MIN = 60;

const PDT_EQUITY = 25_000;
const PDT_MAX = 3;
const CLIENT_PREFIX = "gsps-plan-";
/** Engineering choice: past the longest contract bought (`maxDays`), so one held to its last days is still managed. */
const ORDER_LOOKBACK_DAYS = OPTION_PLAN.maxDays + 5;

/**
 * True when the owner has paused new live contracts: the newest of the two
 * marker events is the pause. A failed read counts as paused (fail closed).
 */
export async function entriesPaused(supabase: SupabaseClient): Promise<boolean> {
  const { data, error } = await supabase
    .from("paper_mirror_events")
    .select("action, created_at")
    .eq("mode", "live")
    .in("action", ["plan_entries_paused", "plan_entries_resumed"])
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  return data?.[0]?.action === "plan_entries_paused";
}

/** A stock trade the simulator holds, as the plan reads it. */
/** The owner's option preferences, read from his automation profile. */
export interface OptionPrefs {
  /** Sell everything before the Friday close (migration 0169). Off by default: held to the expiration day. */
  fridayCloseOut: boolean;
  /** The dial's directional bias: calls only, puts only, or both. */
  bias: "BULLISH_ONLY" | "BEARISH_ONLY" | "BOTH";
}

/**
 * The owner's option preferences (`user_automation_profiles`). Unset or
 * unreadable reads as Friday switch off (the owner's default, 2026-12-09) and
 * both directions (the plan's behaviour before the bias was read).
 */
export async function readOptionPrefs(supabase: SupabaseClient, userId: string): Promise<OptionPrefs> {
  // Read apart, so a missing Friday column never drops the bias.
  const read = async (col: string): Promise<unknown> => {
    try {
      const { data, error } = await supabase.from("user_automation_profiles").select(col).eq("user_id", userId).maybeSingle();
      if (error) {
        console.error(`option-plan: ${col} not read: ${error.message}`);
        return null;
      }
      return (data as Record<string, unknown> | null)?.[col] ?? null;
    } catch {
      return null;
    }
  };
  const [friday, bias] = await Promise.all([read("option_friday_close_out"), read("directional_bias")]);
  return {
    fridayCloseOut: friday === true,
    bias: bias === "BULLISH_ONLY" || bias === "BEARISH_ONLY" ? bias : "BOTH",
  };
}

/** Whether the bias lets a trade on `side` through (a call for a long, a put for a short). */
export function biasAllows(bias: OptionPrefs["bias"], side: "long" | "short"): boolean {
  return bias === "BOTH" || (bias === "BULLISH_ONLY" ? side === "long" : side === "short");
}

export interface PlanStockLine {
  positionId: string;
  symbol: string;
  side: "long" | "short";
  stop: number | null;
  tp1: number | null;
  openedAt: string;
  automated: boolean;
  /** Stocks when unset. */
  assetClass?: string;
  /** The setup's current score out of nine, in the trade's direction (null when unread). */
  score: number | null;
  /** The setup's entry level (the level price must clear), when known. */
  entry?: number | null;
  /** True for a setup read from the owner's monitors rather than a held trade: bought only once price has cleared its entry level. */
  requireCleared?: boolean;
  /** Buys nothing on this line; a contract already held on it is managed as before. */
  noBuy?: boolean;
}

/** A setup that has cleared its entry level (long above it, short below it); false when either is unknown. */
export function enteredLevel(side: "long" | "short", entry: number | null | undefined, price: number | undefined): boolean {
  if (entry == null || !(entry > 0) || price == null || !(price > 0)) return false;
  return side === "long" ? price > entry : price < entry;
}

export type PlanExitReason = "trade_closed" | "stock_stop" | "cut" | "break_even" | "tp1" | "close_out" | "close_gain" | "expiry_window";
/** Exits that may spend the reserved day trade. */
export const EMERGENCY_EXITS: ReadonlySet<PlanExitReason> = new Set(["trade_closed", "stock_stop", "cut", "break_even"]);

/** Why a held contract is sold this run, or null. */
export function planExit(p: {
  avgEntry: number;
  current: number;
  /** The option has been up `breakEvenAfter` at a run. */
  armed: boolean;
  /** The stock trade the contract carries, or null once the app has closed it. */
  stock: { side: "long" | "short"; price: number; stop: number | null; tp1: number | null } | null;
  toClose: number;
  weekday: number;
  /** A same-day test day (paper only): sold before the close on any weekday. */
  sameDay?: boolean;
  /** The owner's Friday switch (migration 0169): sell everything before the Friday close. Off unless set. */
  fridayCloseOut?: boolean;
  /** The contract expires today: sold before the close whatever the switch says. */
  expiresToday?: boolean;
  /**
   * `tested` (the owner's accounts, 2026-12-10): the stock's stop, the cut,
   * the first close up 20% and out 2 trading days before expiry; no
   * break-even, no TP1 sale. Unset: the earlier plan.
   */
  rule?: "tested";
  /** Trading days (weekdays) from today to the contract's expiration; read by the tested rule. */
  daysToExpiry?: number;
}): PlanExitReason | null {
  if (!p.stock) return "trade_closed";
  const { side, price, stop, tp1 } = p.stock;
  if (Number.isFinite(price) && stop != null && (side === "long" ? price <= stop : price >= stop)) return "stock_stop";
  const priced = Number.isFinite(p.current) && p.avgEntry > 0;
  if (priced && p.current <= p.avgEntry * (1 - OPTION_PLAN.cut) + 1e-9) return "cut";
  if (p.rule === "tested") {
    // Read at the session's last two runs, so a "close" is the day's close.
    const atClose = !(p.toClose > OPTION_PLAN.closeOutBeforeCloseMin);
    if (!atClose) return null;
    if (p.expiresToday || (p.daysToExpiry != null && p.daysToExpiry <= OPTION_PLAN.testedExitDaysBefore)) return "expiry_window";
    if (priced && p.current >= p.avgEntry * (1 + OPTION_PLAN.testedCloseGain) - 1e-9) return "close_gain";
    if (p.sameDay || (p.fridayCloseOut === true && p.weekday === 5)) return "close_out";
    return null;
  }
  if (priced && p.armed && p.current <= p.avgEntry) return "break_even";
  if (Number.isFinite(price) && tp1 != null && (side === "long" ? price >= tp1 : price <= tp1)) return "tp1";
  const closingDay = p.sameDay || p.expiresToday || (p.fridayCloseOut === true && p.weekday === 5);
  if (closingDay && !(p.toClose > OPTION_PLAN.closeOutBeforeCloseMin)) return "close_out";
  return null;
}

const EXIT_NOTE: Record<PlanExitReason, string> = {
  trade_closed: "The app closed the stock trade; sold.",
  stock_stop: "The stock broke the trade's stop; sold.",
  cut: "Worth half its cost; sold.",
  break_even: "Back to its cost after a 50% gain; sold at break-even.",
  tp1: "The stock reached the trade's TP1; sold.",
  close_out: "Close-out before the bell (its expiration day, a Friday with the Friday switch on, or a same-day test); sold.",
  close_gain: "Closing the day up 20% or more; sold at the close.",
  expiry_window: "Two trading days or less to expiry; sold at the close.",
};

export interface PlanGateInput {
  minutes: number;
  toClose: number;
  weekday: number;
  today: string;
  marketOpen: boolean;
  halted: boolean;
  equity: number;
  lastEquity: number;
  openContracts: number;
  /** Day trades free after those spoken for (Infinity at $25,000 and over). */
  dayTradesFree: number;
  /** The New York date of the second loss in a row, when the last two closed trades lost. */
  lossStreakDate: string | null;
  /** A same-day test day (paper only): any weekday, entries stop an hour before the close. */
  sameDay?: boolean;
  /** The broker's options level for the account; under 2 it may not buy calls or puts. Unchecked when unset. */
  optionsLevel?: number;
}

/** The next weekday after `day` (YYYY-MM-DD). */
export function nextWeekday(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  do d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

/**
 * The losses-in-a-row warning, or null. It never holds an entry, paper or
 * live (owner, 2026-12-16: "Paper trading should never be “locked out” or
 * prevented from practice trades. And the live trades should only give a
 * warning. Never restrict."); the run records it beside the entry.
 */
export function planLossStreakWarning(g: Pick<PlanGateInput, "today" | "lossStreakDate">): string | null {
  if (g.lossStreakDate && (g.today === g.lossStreakDate || g.today === nextWeekday(g.lossStreakDate))) {
    return `Warning: ${OPTION_PLAN.lossesInARow} losses in a row (the last on ${g.lossStreakDate}). Nothing is held.`;
  }
  return null;
}

/** Why no entry is made this run, or null when one may be. */
export function planEntryHold(g: PlanGateInput): string | null {
  if (g.halted) return "Trading is halted.";
  if (!g.marketOpen) return "Market closed.";
  if (g.sameDay) {
    if (!(g.toClose >= PAPER_TEST_ENTRY_STOPS_BEFORE_CLOSE_MIN)) return "Same-day test: no entry in the last hour.";
  } else {
    if (g.weekday < 1 || g.weekday > 4) return "Entries Monday to Thursday only (held overnight; flat by Friday's close).";
    if (OPTION_PLAN.noEntryDates.includes(g.today)) return `No new entries on ${g.today} (the plan's holiday window).`;
    if (!(g.toClose >= OPTION_PLAN.entryStopsBeforeCloseMin)) return "Too close to the close for an entry.";
  }
  if (!(g.equity >= MOMENTUM_EQUITY_FLOOR)) return `Account under the $${MOMENTUM_EQUITY_FLOOR} floor.`;
  // Down on the day warns and never holds (owner, 2026-12-16): `dayLossWarning`.
  const cap = g.equity < OPTION_PLAN.smallAccount ? 1 : OPTION_PLAN.maxOpen;
  if (g.openContracts >= cap) return `${cap} trade${cap === 1 ? "" : "s"} already open${cap === 1 ? ` (under $${OPTION_PLAN.smallAccount})` : ""}.`;
  if (!(g.dayTradesFree >= OPTION_PLAN.dayTradeReserve)) return "No day trade free to keep in reserve for an emergency exit.";
  if (g.optionsLevel != null && !(g.optionsLevel >= 2)) {
    return `The account's options level is ${Number.isFinite(g.optionsLevel) ? g.optionsLevel : "unknown"}; buying calls and puts needs level 2 (Alpaca: Account, Options).`;
  }
  return null;
}

/** The automatic loss cap on a filled live buy: the plan's cut (half the premium), in dollars, to the cent. */
export function autoLossCap(premium: number, qty: number): number {
  if (!(premium > 0) || !(qty > 0)) return 0;
  return Math.round(premium * 100 * qty * OPTION_PLAN.cut * 100) / 100;
}

/** Weekdays after `today` up to and including `expiration` (YYYY-MM-DD); 0 on the expiration day. Holidays are not taken out (engineering choice). */
export function weekdaysToExpiry(today: string, expiration: string): number {
  let n = 0;
  for (let d = today; d < expiration && n < 400; d = nextWeekday(d)) n++;
  return n;
}

/** The widest spread taken, as a fraction of the ask, at this trade budget (the tested rule: 10% at any budget). */
export function planSpreadLimit(budget: number, rule?: "tested"): number {
  if (rule === "tested") return OPTION_PLAN.testedSpreadFrac;
  return budget < OPTION_PLAN.smallBudget - 1e-6 ? OPTION_PLAN.smallBudgetSpreadFrac : OPTION_PLAN.maxSpreadFrac;
}

/** The account's options level: the lower of its trading and approved levels, NaN when neither is reported. */
export function optionsLevelOf(account: AlpacaAccount): number {
  const levels = [account.options_trading_level, account.options_approved_level].map((v) => num(v)).filter((n) => Number.isFinite(n));
  return levels.length > 0 ? Math.min(...levels) : NaN;
}

/** The take-profit gain at this trade budget: +50% while small, else +100%. */
export function planTakeProfitGain(budget: number): number {
  return budget < OPTION_PLAN.smallBudget - 1e-6 ? OPTION_PLAN.smallBudgetTakeProfit : OPTION_PLAN.takeProfit;
}

/** The resting sell at `gain` (default +100%): in cents, or on the coarse tick. */
export function planTakeProfit(avg: number, gain: number = OPTION_PLAN.takeProfit): { fine: number; coarse: number } {
  const target = avg * (1 + gain);
  return { fine: Number((Math.ceil(target * 100 - 1e-7) / 100).toFixed(2)), coarse: ceilTick(target) };
}

const num = (v: unknown): number => (typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DONE = ["filled", "canceled", "expired", "rejected", "done_for_day"];

/** The simulator position a plan order carries in its client order id. */
export function planTradeId(clientOrderId: string | undefined): string | null {
  const m = /^gsps-plan-(?:tp-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(clientOrderId ?? "");
  return m ? m[1] : null;
}

/**
 * The New York date of the second of the last two closed trades when both
 * lost, else null. A trade is a contract the plan bought that is no longer
 * held, priced by its filled buys and sells.
 */
export function lossStreakDate(orders: AlpacaOrder[], heldSymbols: Set<string>): string | null {
  const planSyms = new Set(orders.filter((o) => o.side === "buy" && (o.client_order_id ?? "").startsWith(CLIENT_PREFIX) && num(o.filled_qty) > 0).map((o) => o.symbol));
  const trades: { pnl: number; at: number }[] = [];
  for (const sym of planSyms) {
    if (heldSymbols.has(sym)) continue;
    const filled = orders.filter((o) => o.symbol === sym && num(o.filled_qty) > 0 && Number.isFinite(num(o.filled_avg_price)));
    const side = (s: string) => filled.filter((o) => o.side === s);
    const avg = (os: AlpacaOrder[]) => {
      const q = os.reduce((a, o) => a + num(o.filled_qty), 0);
      return q > 0 ? os.reduce((a, o) => a + num(o.filled_qty) * num(o.filled_avg_price), 0) / q : NaN;
    };
    const sells = side("sell");
    const at = Math.max(...sells.map((o) => Date.parse(o.filled_at ?? o.updated_at ?? "")).filter(Number.isFinite));
    const pnl = avg(sells) - avg(side("buy"));
    if (sells.length > 0 && Number.isFinite(pnl) && Number.isFinite(at)) trades.push({ pnl, at });
  }
  trades.sort((a, b) => b.at - a.at);
  const last = trades.slice(0, OPTION_PLAN.lossesInARow);
  if (last.length < OPTION_PLAN.lossesInARow || !last.every((t) => t.pnl < 0)) return null;
  return nyDate(last[0].at);
}

export interface PlanResult {
  placed: number;
  held: string[];
  errors: string[];
}

interface EventRow {
  position_id: string;
  symbol: string;
  side: "long";
  action: string;
  qty: number | null;
  sim_price: number | null;
  stop_price: number | null;
  broker_order_id: string | null;
  /** The reference a buy was sent with (migration 0184). */
  client_order_id?: string;
  status: string;
  note: string | null;
  fill_price?: number | null;
  filled_qty?: number | null;
  filled_at?: string | null;
}

async function logEvent(supabase: SupabaseClient, row: EventRow, mode: "paper" | "live"): Promise<void> {
  const { error } = await supabase.from("paper_mirror_events").insert({ ...row, mode });
  if (error) throw new Error(`paper_mirror_events: ${error.message}`);
  // A live fill reaches the account's owner at once: bell and phone (owner, 2026-12-09).
  if (mode === "live") await noticeLiveEvent(supabase, row);
}

/**
 * Each live take-profit limit that filled in the last two days and has no
 * `plan_tp_filled` row yet gets one, and the owner a notice. Keyed by the
 * broker's order id, so a fill is recorded once.
 */
async function recordTakeProfitFills(supabase: SupabaseClient, orders: AlpacaOrder[], now: number): Promise<void> {
  const tps = orders.filter(
    (o) => o.side === "sell" && (o.client_order_id ?? "").startsWith(`${CLIENT_PREFIX}tp-`) && o.status === "filled" && o.filled_at != null && now - Date.parse(o.filled_at) <= 2 * 86_400_000,
  );
  if (tps.length === 0) return;
  const { data, error } = await supabase.from("paper_mirror_events").select("broker_order_id").eq("mode", "live").eq("action", "plan_tp_filled").in("broker_order_id", tps.map((o) => o.id));
  if (error) throw new Error(error.message);
  const seen = new Set((data ?? []).map((r) => r.broker_order_id as string));
  for (const o of tps) {
    if (seen.has(o.id)) continue;
    await logEvent(supabase, {
      position_id: planTradeId(o.client_order_id) ?? randomUUID(), symbol: o.symbol, side: "long", action: "plan_tp_filled", qty: num(o.filled_qty), sim_price: null, stop_price: null,
      broker_order_id: o.id, status: "filled", note: "The take-profit limit filled.", ...fills(o),
    }, "live");
  }
}

const fills = (o: AlpacaOrder | null) =>
  o?.status === "filled" ? { fill_price: num(o.filled_avg_price), filled_qty: num(o.filled_qty), filled_at: o.filled_at ?? null } : {};

async function settle(creds: AlpacaCreds, id: string): Promise<AlpacaOrder> {
  let o = await getOrder(creds, id);
  for (let i = 0; i < 3 && !DONE.includes(o.status); i++) {
    await sleep(500);
    o = await getOrder(creds, id);
  }
  return o;
}

/** The order sent under `ref`, or null when the broker has none or can't be read now. */
async function findSentOrder(creds: AlpacaCreds, ref: string): Promise<AlpacaOrder | null> {
  for (let i = 0; i < 3; i++) {
    if (i > 0) await sleep(500);
    const o = await getOrderByClientId(creds, ref).catch(() => null);
    if (o) return o;
  }
  return null;
}

/** The order's final state: one still working is cancelled first. It may come back unfinished. */
async function finishBuy(creds: AlpacaCreds, id: string): Promise<AlpacaOrder> {
  const o = await settle(creds, id);
  if (DONE.includes(o.status)) return o;
  await cancelOrder(creds, id).catch(() => undefined);
  return settle(creds, id);
}

/** A buy as recorded before it was sent. */
interface BuyClaim {
  position_id: string;
  symbol: string;
  qty: number | null;
  sim_price: number | null;
  stop_price: number | null;
  client_order_id: string;
  note: string | null;
}

/**
 * Writes a finished buy: its `plan_open` row, on live the loss cap a filled
 * contract carries, and last its claim as accounted for. A write that fails
 * throws and leaves the claim `sending`, so the next run finishes the record;
 * `written` names the rows an earlier try already wrote.
 *
 * Live: every filled buy carries its own loss cap at the plan's cut (half the
 * premium paid), so the minute guard (`live-loss-guard.ts`) holds the loss
 * between the plan's half-hourly runs (owner, 2026-12-09: "This $50 is all
 * you get. So it must be traded precisely"). The member may change or lift it
 * on the Automation page.
 */
async function recordBuy(supabase: SupabaseClient, mode: "paper" | "live", claim: BuyClaim, o: AlpacaOrder, note: string, written: { open: boolean; cap: boolean } = { open: false, cap: false }): Promise<void> {
  const got = num(o.filled_qty);
  const paid = num(o.filled_avg_price);
  const { position_id, symbol, client_order_id } = claim;
  if (!written.open) {
    await logEvent(supabase, {
      position_id, symbol, side: "long", action: "plan_open", qty: claim.qty, sim_price: claim.sim_price, stop_price: claim.stop_price,
      broker_order_id: o.id, client_order_id, status: o.status, note,
      // A part-filled order that was cancelled still bought something.
      ...(got > 0 && paid > 0 ? { fill_price: paid, filled_qty: got, filled_at: o.filled_at ?? null } : {}),
    }, mode);
  }
  if (mode === "live" && got > 0 && paid > 0 && !written.cap) {
    const capDollars = autoLossCap(paid, got);
    await logEvent(supabase, {
      position_id, symbol, side: "long", action: "plan_loss_cap", qty: got, sim_price: null, stop_price: capDollars,
      broker_order_id: null, status: "active", note: `Automatic loss cap: half the premium paid ($${capDollars.toFixed(2)} on ${got} at ${paid}).`,
    }, mode);
  }
  await closeClaim(supabase, mode, client_order_id, { status: "accounted", broker_order_id: o.id });
}

async function closeClaim(supabase: SupabaseClient, mode: "paper" | "live", ref: string, patch: { status: string; broker_order_id?: string }): Promise<void> {
  const { error } = await supabase.from("paper_mirror_events").update(patch).eq("mode", mode).eq("action", "plan_claim").eq("client_order_id", ref);
  if (error) throw new Error(`paper_mirror_events: ${error.message}`);
}

/**
 * Accounts for every buy recorded as sent whose outcome was never written (a
 * lost reply, a run cut off, a write that failed): each is looked up at the
 * broker by its own reference and its fill, or its absence, recorded. Returns
 * why nothing may be bought this run, or null. A run that had one to account
 * for buys nothing even when it succeeds: its positions were read before the
 * order was found, so the next run decides on fresh ones.
 */
async function accountForBuys(supabase: SupabaseClient, creds: AlpacaCreds, mode: "paper" | "live", now: number, deadline: number, errors: string[]): Promise<string | null> {
  const { data, error } = await supabase
    .from("paper_mirror_events")
    .select("position_id, symbol, qty, sim_price, stop_price, client_order_id, note, created_at")
    .eq("mode", mode)
    .eq("action", "plan_claim")
    .eq("status", "sending")
    .not("client_order_id", "is", null)
    .order("created_at", { ascending: true })
    .limit(20);
  if (error) {
    errors.push(`plan order record: ${error.message}`);
    return "the record of sent orders could not be read, so nothing is bought.";
  }
  const claims = (data ?? []) as (BuyClaim & { created_at: string })[];
  if (claims.length === 0) return null;
  const open: string[] = [];
  for (const c of claims) {
    try {
      // Younger than this it may still be on its way, or another run's own.
      if (!(now - Date.parse(c.created_at) >= OPTION_PLAN.orderLostAfterMs) || Date.now() > deadline) {
        open.push(c.symbol);
        continue;
      }
      const found = await getOrderByClientId(creds, c.client_order_id);
      if (!found) {
        await closeClaim(supabase, mode, c.client_order_id, { status: "not_received" });
        continue;
      }
      const o = await finishBuy(creds, found.id);
      if (!DONE.includes(o.status)) {
        open.push(c.symbol);
        continue;
      }
      const [opened, caps] = await Promise.all([
        supabase.from("paper_mirror_events").select("id").eq("mode", mode).eq("action", "plan_open").eq("client_order_id", c.client_order_id).limit(1),
        // Any cap set since, the member's own included, stands.
        supabase.from("paper_mirror_events").select("id").eq("mode", mode).eq("action", "plan_loss_cap").eq("symbol", c.symbol).gte("created_at", c.created_at).limit(1),
      ]);
      if (opened.error || caps.error) throw new Error((opened.error ?? caps.error)!.message);
      await recordBuy(supabase, mode, c, o, `Found at the broker by its own reference after its outcome went unrecorded. ${c.note ?? ""}`.trim(), { open: (opened.data ?? []).length > 0, cap: (caps.data ?? []).length > 0 });
    } catch (err) {
      open.push(c.symbol);
      errors.push(`plan order ${c.client_order_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return open.length > 0
    ? `an earlier order is not yet accounted for (${open.join(", ")}), so nothing is bought.`
    : "an earlier order was accounted for this run; the next run decides any entry on fresh positions.";
}

/** What is known of a held contract's trade when no current line carries it. */
interface TradeWithoutLine {
  /** The simulator trade it copied has closed. */
  closed: boolean;
  /** The stock's stop when the contract was bought. */
  stop: number | null;
}

/**
 * The trades behind held contracts that no line carries this run. A line is
 * missing when the simulator closed the stock trade, which sells the
 * contract, and also when a setup left Execute, aged out of the read or gave
 * way to a simulator trade in the same stock, none of which is a reason to
 * sell (owner, 2026-12-30). A closed trade is told apart by its own row. An
 * unread row never sells: the contract keeps its other exits.
 */
async function readTradesWithoutLine(supabase: SupabaseClient, mode: "paper" | "live", ids: string[], errors: string[]): Promise<Map<string, TradeWithoutLine>> {
  const out = new Map<string, TradeWithoutLine>(ids.map((id) => [id, { closed: false, stop: null }]));
  if (ids.length === 0) return out;
  const [trades, bought] = await Promise.all([
    supabase.from("positions").select("id").eq("closed", true).in("id", ids),
    supabase.from("paper_mirror_events").select("position_id, stop_price").eq("mode", mode).in("action", ["plan_claim", "plan_open"]).in("position_id", ids).order("created_at", { ascending: true }),
  ]);
  if (trades.error) errors.push(`plan trade read: ${trades.error.message}`);
  if (bought.error) errors.push(`plan stop read: ${bought.error.message}`);
  for (const r of (trades.error ? [] : (trades.data ?? [])) as { id: string }[]) {
    const t = out.get(r.id);
    if (t) t.closed = true;
  }
  // Oldest first, so the newest purchase's stop is the one kept.
  for (const r of (bought.error ? [] : (bought.data ?? [])) as { position_id: string; stop_price: unknown }[]) {
    const t = out.get(r.position_id);
    if (t && num(r.stop_price) > 0) t.stop = num(r.stop_price);
  }
  return out;
}

async function restTakeProfit(creds: AlpacaCreds, symbol: string, qty: number, avg: number, clientOrderId: string, gain: number): Promise<{ order: AlpacaOrder; tp: number }> {
  const { fine, coarse } = planTakeProfit(avg, gain);
  try {
    return { order: (await placeOrder(creds, { symbol, side: "sell", qty, type: "limit", limitPrice: fine, timeInForce: "day", clientOrderId })) as AlpacaOrder, tp: fine };
  } catch (err) {
    if (coarse === fine) throw err;
    return { order: (await placeOrder(creds, { symbol, side: "sell", qty, type: "limit", limitPrice: coarse, timeInForce: "day", clientOrderId: `${clientOrderId}-c` })) as AlpacaOrder, tp: coarse };
  }
}

/**
 * One pass of the plan on one account. `lines` are the simulator's open
 * stock trades for the owner (with their scores); `mirrorSymbols` are
 * symbols the mirror owns (never touched). Only contracts the plan bought
 * are managed: an option traded by hand, or by the retired momentum rules,
 * is left alone.
 */
export async function optionPlanPass(
  supabase: SupabaseClient,
  creds: AlpacaCreds,
  account: AlpacaAccount,
  positions: AlpacaPosition[],
  clock: { isOpen: boolean; nextClose: number },
  lines: PlanStockLine[],
  mirrorSymbols: Set<string>,
  deadline: number,
  now = Date.now(),
  opts: {
    mode?: "paper" | "live";
    fixedBudget?: number;
    prefs?: OptionPrefs;
    /** The entry confirmation every placement path uses; injectable for tests. */
    confirm?: typeof readEntryConfirmationNow;
    /** The stock's average daily range over closed sessions; injectable for tests. */
    dailyRange?: (symbol: string, now: number) => Promise<number | null>;
    /**
     * The contract rule. `expected_move` (the owner's accounts, 2026-12-09):
     * about 30 days out, strike inside the expected move. `tp1` (the earlier
     * rule, the default for any other caller): 7 to 45 days, strike aimed at
     * TP1 and never past it.
     */
    contractRule?: "expected_move" | "tp1";
  } = {},
): Promise<PlanResult> {
  const mode = opts.mode ?? "live";
  const fridayCloseOut = opts.prefs?.fridayCloseOut === true;
  const bias = opts.prefs?.bias ?? "BOTH";
  const confirm = opts.confirm ?? readEntryConfirmationNow;
  const sameDay = (mode === "paper" ? PAPER_TEST_DAYS : LIVE_SAME_DAY_DAYS).includes(nyDate(now));
  // A same-day test may buy a contract expiring that day (owner, 2026-11-13:
  // "because today is the end of the week, we can find some sameday
  // contracts that should qualify"); it is sold before the close.
  // The owner's accounts (owner, 2026-12-09): contracts about 30 days out
  // (ref: SRC-001 Ch. 19A, PDF 447, "good 30 days"), strike inside the
  // expected move. A same-day test keeps today's expiration.
  const expectedMove = !sameDay && opts.contractRule === "expected_move";
  // The expected-move contract carries the tested exit (owner, 2026-12-10).
  const exitRule: "tested" | undefined = opts.contractRule === "expected_move" ? "tested" : undefined;
  const minDays = sameDay ? 0 : expectedMove ? GANN_OPTION_DAYS : OPTION_PLAN.minDays;
  const dailyRange = opts.dailyRange ?? readDailyRange;
  const result: PlanResult = { placed: 0, held: [], errors: [] };
  if (!clock.isOpen) return result;
  const minutes = nyMinutes(now);
  const toClose = (clock.nextClose - now) / 60_000;
  const today = nyDate(now);
  const weekday = nyWeekday(now);
  // Before the orders are read, so a buy found here is among them.
  const unaccounted = await accountForBuys(supabase, creds, mode, now, deadline, result.errors);
  const equity = num(account.equity);
  const dayTrades = num(account.daytrade_count ?? NaN);
  // A contract is known as the plan's by its buy, so the read reaches past the longest hold.
  const recent = await listOrders(creds, { since: new Date(now - ORDER_LOOKBACK_DAYS * 86_400_000), maxPages: 4 });
  const optionsBp = num((account as unknown as { options_buying_power?: string }).options_buying_power);
  const brokerCash = Number.isFinite(optionsBp) ? Math.min(num(account.cash), optionsBp) : num(account.cash);
  // Live is a cash account: a buy spends settled cash only (lib/brokers/settled-cash.ts).
  const cash = mode === "live" ? settledCash(brokerCash, recent, now) : brokerCash;
  const budget = opts.fixedBudget != null ? Math.min(opts.fixedBudget, liveOptionBudget(equity, cash)) : liveOptionBudget(equity, cash);
  // The take-profit follows today's trade budget (the cash above the reserve): +50% while small.
  const tpGain = planTakeProfitGain(opts.fixedBudget != null ? opts.fixedBudget : budget);
  const tpLabel = `+${Math.round(tpGain * 100)}%`;

  const planBuys = recent.filter((o) => o.side === "buy" && (o.client_order_id ?? "").startsWith(CLIENT_PREFIX) && num(o.filled_qty) > 0);
  // A resting take-profit that filled at the broker since the last run: on
  // live, its own record and a notice to the owner (owner, 2026-12-09).
  if (mode === "live") await recordTakeProfitFills(supabase, recent, now).catch((e) => result.errors.push(`plan take-profit record: ${e instanceof Error ? e.message : String(e)}`));
  const planSymbols = new Set(planBuys.map((o) => o.symbol));
  const held = positions.filter((p) => parseOccSymbol(p.symbol) && planSymbols.has(p.symbol) && !mirrorSymbols.has(p.symbol) && num(p.qty) > 0);
  const boughtAt = (o: AlpacaOrder) => o.filled_at ?? o.updated_at ?? o.submitted_at ?? o.created_at ?? null;
  const boughtToday = new Set(planBuys.filter((o) => { const t = boughtAt(o); return t != null && nyDate(Date.parse(t)) === today; }).map((o) => o.symbol));
  const tradeIdFor = (symbol: string) => planTradeId(planBuys.find((o) => o.symbol === symbol)?.client_order_id);
  const lineById = new Map(lines.map((l) => [l.positionId, l]));
  const contractSide = (symbol: string): "long" | "short" => (parseOccSymbol(symbol)?.type === "put" ? "short" : "long");
  // A line on the other side is a different setup under the same id, not this contract's.
  const lineFor = (symbol: string) => {
    const l = lineById.get(tradeIdFor(symbol) ?? "");
    return l && l.side === contractSide(symbol) ? l : undefined;
  };
  let open = await getOpenOrdersNested(creds);
  const restingSells = (symbol: string) => open.filter((o) => o.symbol === symbol && o.side === "sell");

  // The stock price behind each contract held.
  const underlyings = [...new Set(held.map((p) => parseOccSymbol(p.symbol)?.underlying ?? "").filter(Boolean))];
  const ranges = underlyings.length > 0 ? await fetchDayRanges(underlyings).catch(() => new Map<string, { price: number }>()) : new Map<string, { price: number }>();

  // Contracts already up 50% at an earlier run.
  const ids = held.map((p) => tradeIdFor(p.symbol)).filter((x): x is string => !!x);
  const armed = new Set<string>();
  if (ids.length > 0) {
    const { data, error } = await supabase.from("paper_mirror_events").select("position_id").eq("mode", mode).eq("action", "plan_breakeven_armed").in("position_id", ids);
    if (error) result.errors.push(`plan break-even read: ${error.message}`);
    for (const r of data ?? []) armed.add(r.position_id as string);
  }

  const withoutLine = await readTradesWithoutLine(supabase, mode, held.filter((p) => !lineFor(p.symbol)).map((p) => tradeIdFor(p.symbol)).filter((x): x is string => !!x), result.errors);

  // The member's own holds (lib/brokers/live-overrides.ts): live only, and
  // only under a standing loss cap, which the minute guard enforces.
  const overrides: Map<string, ContractOverride> = mode === "live" && held.length > 0 ? await readLiveOverrides(supabase) : new Map();

  // Day trades: a same-day contract with a sell already resting holds one;
  // an emergency exit may take the last free one; any other same-day sell
  // only while one more stays free.
  let free = !DAY_TRADE_LIMIT_ACTIVE || equity >= PDT_EQUITY ? Infinity : Number.isFinite(dayTrades) ? Math.max(0, PDT_MAX - dayTrades) : 0;
  for (const p of held) if (boughtToday.has(p.symbol) && restingSells(p.symbol).length > 0) free -= 1;
  free = Math.max(free, 0);

  // Each contract is valued at the middle of its quote: on a wide spread the
  // bid alone would read a fresh buy as half its cost (and cut it), and the
  // last trade can be stale. The position's own price is the fallback.
  const quotes = held.length > 0
    ? ((await fetchOptionSnapshots({ symbols: held.map((p) => p.symbol) }).catch(() => ({}))) as Record<string, ChainSnapshot>)
    : {};
  const valueOf = (p: AlpacaPosition) => {
    const q = quotes[p.symbol]?.latestQuote;
    const ask = num(q?.ap);
    const bid = num(q?.bp);
    return ask > 0 && bid > 0 && bid <= ask ? (ask + bid) / 2 : num(p.current_price);
  };
  const plans = held.map((p) => {
    const id = tradeIdFor(p.symbol);
    const line = lineFor(p.symbol);
    const gone = line || !id ? undefined : withoutLine.get(id);
    const avg = num(p.avg_entry_price);
    const current = valueOf(p);
    const u = parseOccSymbol(p.symbol)?.underlying ?? "";
    const price = num(ranges.get(u)?.price);
    const stock = line
      ? { side: line.side, price, stop: line.stop, tp1: line.tp1 }
      : gone?.closed ? null : { side: contractSide(p.symbol), price, stop: gone?.stop ?? null, tp1: null };
    const expiration = parseOccSymbol(p.symbol)?.expiration;
    const expiresToday = expiration === today;
    const daysToExpiry = expiration ? weekdaysToExpiry(today, expiration) : undefined;
    const memberHold = holdHonoured(overrides.get(p.symbol.toUpperCase())) && !expiresToday;
    const planReason = planExit({ avgEntry: avg, current, armed: !!id && armed.has(id), stock, toClose, weekday, sameDay, fridayCloseOut, expiresToday, rule: exitRule, daysToExpiry });
    if (memberHold && planReason) result.held.push(`${p.symbol}: ${planReason} sale not made; the member is holding it under their own loss cap.`);
    return { p, id: id ?? randomUUID(), avg, current, reason: memberHold ? null : planReason, memberHold };
  });
  // Emergencies first, so they get the reserve.
  plans.sort((a, b) => Number(!!b.reason && EMERGENCY_EXITS.has(b.reason)) - Number(!!a.reason && EMERGENCY_EXITS.has(a.reason)));

  const stillHeld: typeof plans = [];
  // Sold this run; anything else (held back, an exit that errored, past the deadline) still counts as open.
  const sold = new Set<string>();
  for (const x of plans) {
    if (Date.now() > deadline) break;
    const { p, id, avg, current, reason } = x;
    try {
      if (!reason) {
        stillHeld.push(x);
        continue;
      }
      if (boughtToday.has(p.symbol) && restingSells(p.symbol).length === 0) {
        // On a same-day day the close-out is a must: the contract may expire today.
        const need = EMERGENCY_EXITS.has(reason) || (sameDay && reason === "close_out") ? 1 : 1 + OPTION_PLAN.dayTradeReserve;
        if (!(free >= need)) {
          result.held.push(`${p.symbol}: ${reason} sale held to the next session (day trades).`);
          stillHeld.push(x);
          continue;
        }
        free -= 1;
      }
      for (const o of restingSells(p.symbol)) {
        await cancelOrder(creds, o.id).catch(() => undefined);
        const c = await settle(creds, o.id).catch(() => null);
        if (c && c.status === "filled") throw new Error(`take-profit ${o.id} filled before the sale; nothing more to sell.`);
      }
      open = open.filter((o) => o.symbol !== p.symbol);
      let out: AlpacaOrder;
      try {
        out = (await closePosition(creds, p.symbol)) as AlpacaOrder;
      } catch {
        await sleep(1000);
        out = (await closePosition(creds, p.symbol)) as AlpacaOrder;
      }
      result.placed++;
      sold.add(p.symbol);
      const s = await settle(creds, out.id).catch(() => out);
      await logEvent(supabase, {
        position_id: id, symbol: p.symbol, side: "long", action: "plan_close", qty: num(p.qty), sim_price: current, stop_price: null,
        broker_order_id: out.id, status: s.status, note: `${EXIT_NOTE[reason]} (${current} against a cost of ${avg})`, ...fills(s),
      }, mode);
    } catch (err) {
      result.errors.push(`plan exit ${p.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const { p, id, avg, current, memberHold } of stillHeld) {
    if (Date.now() > deadline) break;
    // A held contract is the member's to run: no break-even arming, no resting take-profit.
    // The tested exit sells at the close instead of resting a take-profit.
    if (memberHold || exitRule === "tested") continue;
    try {
      if (avg > 0 && Number.isFinite(current) && current >= avg * (1 + OPTION_PLAN.breakEvenAfter) - 1e-9 && !armed.has(id)) {
        armed.add(id);
        await logEvent(supabase, { position_id: id, symbol: p.symbol, side: "long", action: "plan_breakeven_armed", qty: num(p.qty), sim_price: current, stop_price: avg, broker_order_id: null, status: "armed", note: `Up 50% (${current} against ${avg}); the stop is now the cost.` }, mode);
      }
      if (restingSells(p.symbol).length > 0 || !(avg > 0)) continue;
      if (boughtToday.has(p.symbol)) {
        if (!(free >= 1 + OPTION_PLAN.dayTradeReserve)) continue;
        free -= 1;
      }
      const { order: o, tp } = await restTakeProfit(creds, p.symbol, num(p.qty), avg, `${CLIENT_PREFIX}tp-${id}-${now}`, tpGain);
      result.placed++;
      await logEvent(supabase, { position_id: id, symbol: p.symbol, side: "long", action: "plan_take_profit", qty: num(p.qty), sim_price: null, stop_price: null, broker_order_id: o.id, status: o.status, note: `Limit ${tp} (${tpLabel}).` }, mode);
    } catch (err) {
      result.errors.push(`plan take-profit ${p.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const heldSyms = new Set(held.map((p) => p.symbol).filter((sym) => !sold.has(sym)));
  // A sale this run is not in this run's order read, so the loss streak
  // can't see it: a run that sold buys nothing, and the next run reads it.
  if (sold.size > 0) {
    result.held.push("plan: sold this run; the next run decides any entry on fresh orders.");
    return result;
  }
  if (unaccounted) {
    result.held.push(`plan: ${unaccounted}`);
    return result;
  }
  // One day trade kept for each contract bought today with no sell resting,
  // and one more for the contract an entry would add.
  const sameDayUnreserved = [...heldSyms].filter((sym) => boughtToday.has(sym) && restingSells(sym).length === 0).length;
  const gate: PlanGateInput = {
    minutes, toClose, weekday, today, marketOpen: clock.isOpen, halted: tradingDisabled(), equity, lastEquity: num(account.last_equity),
    openContracts: heldSyms.size, dayTradesFree: free - sameDayUnreserved - (sameDay && mode === "live" ? 1 : 0), lossStreakDate: lossStreakDate(recent, heldSyms), sameDay,
    // The live account's level is read; one the broker doesn't report fails closed. Paper is level 3.
    optionsLevel: mode === "live" ? optionsLevelOf(account) : undefined,
  };
  const hold = planEntryHold(gate);
  // Losses in a row warn and never hold (owner, 2026-12-16).
  const streakWarning = planLossStreakWarning(gate);
  if (streakWarning) result.held.push(`plan: ${streakWarning}`);
  // So does a day's loss (owner, 2026-12-16).
  const lossWarning = dayLossWarning(gate);
  if (lossWarning) result.held.push(`plan: ${lossWarning}`);
  if (hold) {
    result.held.push(`plan: ${hold}`);
    return result;
  }
  // The owner's pause on new live contracts (a `plan_entries_paused` event, lifted by a later `plan_entries_resumed`).
  if (mode === "live" && (await entriesPaused(supabase).catch(() => true))) {
    result.held.push("plan: new live option purchases are paused by the owner until the expected-move test settles the contract rule.");
    return result;
  }

  // The app's own trades, Execute grade, opened within the hour, not yet carried.
  const carried = new Set(planBuys.map((o) => planTradeId(o.client_order_id)).filter(Boolean));
  const heldUnderlyings = new Set([...heldSyms].map((sym) => parseOccSymbol(sym)?.underlying ?? ""));
  let picks = lines
    .filter((l) => !l.noBuy)
    .filter((l) => l.automated && (l.assetClass ?? "us_equity") === "us_equity" && l.stop != null && !carried.has(l.positionId))
    .filter((l) => now - Date.parse(l.openedAt) <= OPTION_PLAN.followWindowMs && !heldUnderlyings.has(l.symbol.toUpperCase()))
    .filter((l) => l.score != null && l.score >= OPTION_PLAN.minScore)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || Date.parse(b.openedAt) - Date.parse(a.openedAt));
  if (picks.length === 0) {
    result.held.push("plan: no Execute-grade trade opened by the app within the hour.");
    return result;
  }
  // The owner's directional bias (the Automation page's dial): calls only, puts only, or both.
  const againstBias = picks.filter((l) => !biasAllows(bias, l.side));
  if (againstBias.length > 0) {
    picks = picks.filter((l) => biasAllows(bias, l.side));
    if (picks.length === 0) {
      result.held.push(`plan: ${againstBias.map((l) => l.symbol).join(", ")} ${againstBias.length === 1 ? "runs" : "run"} against the directional bias (${bias === "BULLISH_ONLY" ? "buy side only" : "sell side only"}).`.slice(0, 400));
      return result;
    }
  }
  const reasons: string[] = [];
  try {
    const prices = await fetchDayRanges(picks.map((l) => l.symbol.toUpperCase()));
    if (sameDay) {
      const moving = picks.filter((l) => sameDayMomentum(l.side, l.entry, prices.get(l.symbol.toUpperCase())));
      if (moving.length === 0) {
        result.held.push(`plan: no setup moving with clear momentum (${picks.map((l) => l.symbol).join(", ")}).`.slice(0, 400));
        return result;
      }
      picks = moving;
    }
    // A monitor's setup (not a held trade) is bought only once its entry has
    // confirmed on closed bars, by the same reading every placement path uses
    // (`lib/lifecycle/confirmNow.ts`; AGENTS.md "One entry rule on every
    // path"). Price merely sitting past the level is not an entry: MSTR's sell
    // (Dec 8) waited for a rally back up to $67.29 and a turn down there, and
    // a put was bought at $64.70 without that rally ever coming.
    const notCleared: PlanStockLine[] = [];
    for (const l of picks.filter((x) => x.requireCleared).slice(0, OPTION_PLAN.chainsPerRun * 2)) {
      const read = l.entry != null && l.entry > 0 && l.stop != null
        ? await confirm({ symbol: l.symbol.toUpperCase(), assetClass: "us_equity", direction: l.side === "long" ? "bullish" : "bearish", entryTrigger: l.entry, stopPrice: l.stop, ...(l.tp1 != null ? { takeProfit1: l.tp1 } : {}) }).catch(() => null)
        : null;
      if (read?.ready !== true) notCleared.push(l);
    }
    const unread = picks.filter((l) => l.requireCleared).slice(OPTION_PLAN.chainsPerRun * 2);
    notCleared.push(...unread);
    if (notCleared.length > 0) {
      picks = picks.filter((l) => !notCleared.includes(l));
      reasons.push(`entry not confirmed on closed bars yet: ${notCleared.map((l) => l.symbol).join(", ")}.`);
      if (picks.length === 0) {
        result.held.push(`plan: ${reasons.join(" | ")}`.slice(0, 400));
        return result;
      }
    }
    picks = picks.slice(0, OPTION_PLAN.chainsPerRun);
    for (const l of picks) {
      if (Date.now() > deadline) break;
      const sym = l.symbol.toUpperCase();
      const price = num(prices.get(sym)?.price);
      if (!(price > 0)) {
        reasons.push(`${sym}: no price.`);
        continue;
      }
      const type = l.side === "long" ? "call" : "put";
      const start = nyDate(now + minDays * 86_400_000);
      const end = nyDate(now + OPTION_PLAN.maxDays * 86_400_000);
      const band = OPTION_PLAN.strikeBand;
      const lo = type === "call" ? price * (1 - band / 5) : price * (1 - band);
      const hi = type === "call" ? price * (1 + band) : price * (1 + band / 5);
      const [chain, contracts] = await Promise.all([
        fetchOptionSnapshots({
          underlying: sym,
          filters: { type, expiration_date_gte: start, expiration_date_lte: end, strike_price_gte: String(Math.floor(lo)), strike_price_lte: String(Math.ceil(hi)) },
        }).catch(() => ({})) as Promise<Record<string, ChainSnapshot>>,
        listOptionContracts(creds, { underlying: sym, type, price, pct: band, expirationBefore: end }).catch(() => []),
      ]);
      const oi = new Map<string, number>();
      for (const c of contracts) {
        const n = num(c.open_interest);
        if (Number.isFinite(n)) oi.set(c.symbol.toUpperCase(), n);
      }
      const perDay = expectedMove ? await dailyRange(sym, now).catch(() => null) : null;
      const c = chooseLiveContract(chain, {
        underlying: sym, type, underlyingPrice: price, budget, today, minDays, maxDays: OPTION_PLAN.maxDays,
        maxSpreadFrac: planSpreadLimit(budget, exitRule), maxPremium: OPTION_PLAN.maxPremium[type], openInterest: oi, minOpenInterest: OPTION_PLAN.minOpenInterest, minDelta: equity >= OPTION_PLAN.deltaFloorEquity ? OPTION_PLAN.minDelta : undefined,
        ...(expectedMove ? { expectedMove: { perDay: perDay ?? NaN } } : { strikeTarget: l.tp1 }),
      });
      if ("reason" in c) {
        reasons.push(`${sym} (${l.score}/9): ${c.reason}`);
        continue;
      }
      if (Date.now() > deadline) break;
      // Written before the order goes out, on both accounts, so an order whose
      // reply is lost is looked up by its own reference and never bought twice
      // (`accountForBuys`). On live it also marks the paper trade as copied
      // (`lib/trade/exit-manager-sim.ts#copiedLive`). Not written: no order.
      const claim: BuyClaim = {
        position_id: l.positionId, symbol: c.symbol, qty: c.qty, sim_price: c.ask, stop_price: l.stop, client_order_id: `${CLIENT_PREFIX}${l.positionId}-${now}`,
        note: `${sym} ${l.side} (${l.score}/9) at ${price}, stop ${l.stop}, TP1 ${l.tp1 ?? "none"}; ${type} ${c.strike} ${c.expiration}, limit ${c.limitPrice} (budget $${budget.toFixed(2)}).`,
      };
      await logEvent(supabase, { ...claim, side: "long", action: "plan_claim", broker_order_id: null, status: "sending" }, mode);
      let order: AlpacaOrder;
      try {
        order = (await placeOrder(creds, { symbol: c.symbol, side: "buy", qty: c.qty, type: "limit", limitPrice: c.limitPrice, timeInForce: "day", clientOrderId: claim.client_order_id })) as AlpacaOrder;
      } catch (err) {
        const sent = await findSentOrder(creds, claim.client_order_id);
        if (!sent) throw err;
        order = sent;
      }
      result.placed++;
      const s = await finishBuy(creds, order.id);
      if (!DONE.includes(s.status)) {
        result.held.push(`plan: ${c.symbol}: the order is still ${s.status} at the broker; nothing more is bought until it is accounted for.`);
        return result;
      }
      await recordBuy(supabase, mode, claim, s, claim.note ?? "");
      const got = num(s.filled_qty);
      // Bought today: its take-profit rests today only with a day trade to spare beyond the reserve.
      // The tested exit rests none: it sells at the close.
      if (exitRule !== "tested" && got > 0 && free >= 1 + OPTION_PLAN.dayTradeReserve) {
        const { order: tpOrder, tp } = await restTakeProfit(creds, c.symbol, got, num(s.filled_avg_price), `${CLIENT_PREFIX}tp-${l.positionId}-${now}`, tpGain);
        result.placed++;
        await logEvent(supabase, { position_id: l.positionId, symbol: c.symbol, side: "long", action: "plan_take_profit", qty: got, sim_price: null, stop_price: null, broker_order_id: tpOrder.id, status: tpOrder.status, note: `Limit ${tp} (${tpLabel}).` }, mode);
      }
      return result;
    }
    result.held.push(`plan: nothing bought. ${reasons.join(" | ")}`.slice(0, 800));
  } catch (err) {
    result.errors.push(`plan entry: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}
