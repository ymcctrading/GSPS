/**
 * The owner's options plan (owner, 2026-11-13: "Go with A"; "Add the rules
 * to the live account as well. This what we're going to use to trade"), on
 * his connected live account and, as practice, on the paper account.
 *
 * It buys and sells by the approved option rule table (owner, 2026-12-30),
 * the same code as the simulated option trader (`lib/trade/sim-option-trader.ts`):
 *
 * - **What to buy.** The owner's Execute setups when one of the seven timing
 *   rules is active, in the one contract the rules choose
 *   (`lib/options/optionEntry.ts`): a call for a rise, a put for a fall. The
 *   live account also keeps to the owner's directional dial; paper takes both
 *   sides (rule 1).
 * - **How much.** Paper: at most a tenth of the account, the premium being the
 *   whole risk (the `standard` policy). Live, by the owner's exception of
 *   2026-12-28: about $20 a trade, above the $18 the account keeps (`owner_live`).
 * - **When to sell.** `lib/options/optionHold.ts`: the last trading day before
 *   expiry, the stock's main trend turning, and the raised stop once its
 *   profit is protected; on live also the stock's stop or half the cost. No
 *   sale at a percentage gain, at the first target, or because a setup left
 *   Execute. The owner's Friday switch (migration 0169, off by default) still
 *   sells before a Friday close.
 * - **Brakes (choice C7).** At most two open (one under $20 of equity), none
 *   under the $18 floor, none in the last 15 minutes, none in a run that sold.
 *   Losses in a row and a down day warn and never hold (owner, 2026-12-16).
 * - **Live buying is paused** until the owner resumes it himself (`entriesPaused`).
 *
 * **Orders (owner, 2026-12-30).** A buy's limit is the ask it was chosen at,
 * never the budget. Each buy is recorded with its own reference before it is
 * sent (`plan_claim`, status `sending`) and looked up at the broker by that
 * reference (`accountForBuys`); nothing new is bought while one is
 * unaccounted for. What a held contract must remember (the stock at its buy,
 * its moved stop, when a protection began) is read back from its own rows
 * (`readHeldRecords`, migration 0185).
 *
 * The half-hour schedule reads the sell rules twice an hour: an option takes
 * no stop order. On live the minute guard (`live-loss-guard.ts`) holds the
 * half-cost exit between runs.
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
  listOrders,
  placeOrder,
  type AlpacaAccount,
  type AlpacaCreds,
  type AlpacaOrder,
  type AlpacaPosition,
} from "@/lib/brokers/alpaca";
import { fetchDayRanges, fetchOptionSnapshots } from "@/lib/data/alpaca";
import type { ChainSnapshot } from "@/lib/brokers/live-options";
import { dayLossWarning, MOMENTUM_EQUITY_FLOOR, nyDate, nyWeekday } from "@/lib/brokers/live-momentum";
import { pickOptionToBuy, type HeldForEntry } from "@/lib/options/optionEntry";
import { OPTION_SALE_WORDS, heldWords, readHeldOption, type HeldOption, type HeldOptionRead, type OptionSaleReason } from "@/lib/options/optionHold";
import { OPTION_RULES, optionBudget, type OptionPolicy } from "@/lib/options/optionRules";
import type { OptionSetup } from "@/lib/options/optionSetups";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { tradingDisabled } from "@/lib/trade/kill-switch";
import { noticeLiveEvent } from "@/lib/brokers/live-notice";
import { holdHonoured, readLiveOverrides, type ContractOverride } from "@/lib/brokers/live-overrides";

export const OPTION_PLAN = {
  maxOpen: 2,
  /** Under this equity, one open trade at a time. */
  smallAccount: 20,
  /**
   * Engineering choice: a buy the broker has no record of this long after it
   * was recorded never arrived. Sooner, it may still be on its way.
   */
  orderLostAfterMs: 2 * 60 * 1000,
  /** Losses in a row that raise a warning through the next trading day (never a hold, owner 2026-12-16). */
  lossesInARow: 2,
  /** Day trades always kept for an emergency same-day exit. */
  dayTradeReserve: 1,
  /** Engineering choice: no entry this close to the close. */
  entryStopsBeforeCloseMin: 15,
  /** Engineering choice: the Friday switch's sales start this close to the close (two runs). */
  closeOutBeforeCloseMin: 55,
} as const;

const PDT_EQUITY = 25_000;
const PDT_MAX = 3;
const CLIENT_PREFIX = "gsps-plan-";
/** Engineering choice: past the longest contract bought (`OPTION_RULES.maxDays`), so one held to its last days is still managed. */
const ORDER_LOOKBACK_DAYS = OPTION_RULES.maxDays + 5;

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

/** Sales that may not spend the reserved day trade: a month's turn can wait a day, the rest cannot. */
const PATIENT_SALES: ReadonlySet<OptionSaleReason> = new Set(["trend_turned"]);

export interface PlanGateInput {
  toClose: number;
  marketOpen: boolean;
  halted: boolean;
  equity: number;
  openContracts: number;
  /** The most open at once; `OPTION_PLAN.maxOpen` when unset. */
  maxOpen?: number;
  /** Day trades free after those spoken for (Infinity at $25,000 and over). */
  dayTradesFree: number;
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
export function planLossStreakWarning(g: { today: string; lossStreakDate: string | null }): string | null {
  if (g.lossStreakDate && (g.today === g.lossStreakDate || g.today === nextWeekday(g.lossStreakDate))) {
    return `Warning: ${OPTION_PLAN.lossesInARow} losses in a row (the last on ${g.lossStreakDate}). Nothing is held.`;
  }
  return null;
}

/** Why no entry is made this run, or null when one may be. */
export function planEntryHold(g: PlanGateInput): string | null {
  if (g.halted) return "Trading is halted.";
  if (!g.marketOpen) return "Market closed.";
  if (!(g.toClose >= OPTION_PLAN.entryStopsBeforeCloseMin)) return "Too close to the close for an entry.";
  if (!(g.equity >= MOMENTUM_EQUITY_FLOOR)) return `Account under the $${MOMENTUM_EQUITY_FLOOR} floor.`;
  // Down on the day warns and never holds (owner, 2026-12-16): `dayLossWarning`.
  const cap = g.equity < OPTION_PLAN.smallAccount ? 1 : (g.maxOpen ?? OPTION_PLAN.maxOpen);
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
  return Math.round(premium * 100 * qty * OPTION_RULES.ownerLiveCut * 100) / 100;
}

/** The account's options level: the lower of its trading and approved levels, NaN when neither is reported. */
export function optionsLevelOf(account: AlpacaAccount): number {
  const levels = [account.options_trading_level, account.options_approved_level].map((v) => num(v)).filter((n) => Number.isFinite(n));
  return levels.length > 0 ? Math.min(...levels) : NaN;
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
  /** The stock's price at a buy, and the timing rule it was bought on (migration 0185). */
  stock_price?: number | null;
  timing_rule?: string | null;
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
  stock_price?: number | null;
  timing_rule?: string | null;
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
      broker_order_id: o.id, client_order_id, status: o.status, note, stock_price: claim.stock_price ?? null, timing_rule: claim.timing_rule ?? null,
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
    .select("position_id, symbol, qty, sim_price, stop_price, client_order_id, stock_price, timing_rule, note, created_at")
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

/** A sent buy as recorded, and what the plan has since written of the contract. */
type HeldRecord = Omit<HeldOption, "symbol" | "entryPremium" | "boughtAt">;

/**
 * What each held contract must remember, from its own rows: the stock's price
 * and the setup's stop at the buy (`plan_claim`), the stop as last moved
 * (`plan_stop`) and when each protection began. Only rows since the contract's
 * latest buy are read, so an earlier hold of the same contract never leaks
 * into this one. `refs` maps a contract to the reference of that buy.
 */
async function readHeldRecords(supabase: SupabaseClient, mode: "paper" | "live", refs: Map<string, string>): Promise<Map<string, HeldRecord>> {
  const out = new Map<string, HeldRecord>();
  if (refs.size === 0) return out;
  const { data, error } = await supabase
    .from("paper_mirror_events")
    .select("symbol, action, stop_price, stock_price, client_order_id, created_at")
    .eq("mode", mode)
    .in("action", ["plan_claim", "plan_stop", "plan_protect_stock", "plan_protect_option"])
    .in("symbol", [...refs.keys()])
    .order("created_at", { ascending: true });
  if (error) throw new Error(`paper_mirror_events: ${error.message}`);
  const price = (v: unknown) => (num(v) > 0 ? num(v) : null);
  for (const r of (data ?? []) as { symbol: string; action: string; stop_price: unknown; stock_price: unknown; client_order_id: string | null; created_at: string }[]) {
    if (r.action === "plan_claim") {
      if (r.client_order_id !== refs.get(r.symbol)) continue;
      out.set(r.symbol, { stockEntry: price(r.stock_price), entryStop: price(r.stop_price), movedStop: null, stockProtectedAt: null, optionProtectedAt: null });
      continue;
    }
    const rec = out.get(r.symbol);
    if (!rec) continue; // written before this buy
    if (r.action === "plan_stop") rec.movedStop = price(r.stop_price) ?? rec.movedStop;
    else if (r.action === "plan_protect_stock") rec.stockProtectedAt ??= r.created_at;
    else rec.optionProtectedAt ??= r.created_at;
  }
  return out;
}

/**
 * One pass of the plan on one account. `setups` are the owner's Execute
 * setups; `mirrorSymbols` are symbols the mirror owns (never touched). Only
 * contracts the plan bought are managed: an option traded by hand, or by the
 * retired momentum rules, is left alone.
 */
export async function optionPlanPass(
  supabase: SupabaseClient,
  creds: AlpacaCreds,
  account: AlpacaAccount,
  positions: AlpacaPosition[],
  clock: { isOpen: boolean; nextClose: number },
  setups: OptionSetup[],
  mirrorSymbols: Set<string>,
  deadline: number,
  now = Date.now(),
  opts: {
    mode?: "paper" | "live";
    prefs?: OptionPrefs;
    /** The shared entry and hold rules; injectable for tests. */
    pick?: typeof pickOptionToBuy;
    hold?: typeof readHeldOption;
  } = {},
): Promise<PlanResult> {
  const mode = opts.mode ?? "live";
  // The exception is the live account's alone (approved table, rules 13 to 15).
  const policy: OptionPolicy = mode === "live" ? "owner_live" : "standard";
  const result: PlanResult = { placed: 0, held: [], errors: [] };
  if (!clock.isOpen) return result;
  const toClose = (clock.nextClose - now) / 60_000;
  const today = nyDate(now);
  const fridayCloseOut = opts.prefs?.fridayCloseOut === true && nyWeekday(now) === 5 && toClose <= OPTION_PLAN.closeOutBeforeCloseMin;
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
  const budget = optionBudget({ equity, cash }, policy);

  const boughtAt = (o: AlpacaOrder) => o.filled_at ?? o.updated_at ?? o.submitted_at ?? o.created_at ?? null;
  // Newest first, so the first buy found of a contract is its latest.
  const planBuys = recent
    .filter((o) => o.side === "buy" && (o.client_order_id ?? "").startsWith(CLIENT_PREFIX) && num(o.filled_qty) > 0)
    .sort((a, b) => (Date.parse(boughtAt(b) ?? "") || 0) - (Date.parse(boughtAt(a) ?? "") || 0));
  const buyOf = (symbol: string) => planBuys.find((o) => o.symbol === symbol);
  const held = positions.filter((p) => parseOccSymbol(p.symbol) && buyOf(p.symbol) && !mirrorSymbols.has(p.symbol) && num(p.qty) > 0);
  const boughtToday = new Set(planBuys.filter((o) => { const t = boughtAt(o); return t != null && nyDate(Date.parse(t)) === today; }).map((o) => o.symbol));
  const open = held.length > 0 ? await getOpenOrdersNested(creds) : [];
  const restingSells = (symbol: string) => open.filter((o) => o.symbol === symbol && o.side === "sell");

  // The stock and the quote behind each contract held, and its own record.
  const underlyings = [...new Set(held.map((p) => parseOccSymbol(p.symbol)!.underlying))];
  const note = (what: string) => (err: unknown) => void result.errors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  const [ranges, quotes, records] = held.length === 0
    ? [new Map<string, { price: number }>(), {} as Record<string, ChainSnapshot>, new Map<string, HeldRecord>()]
    : await Promise.all([
        fetchDayRanges(underlyings).catch((e) => (note("plan stock prices")(e), new Map<string, { price: number }>())),
        (fetchOptionSnapshots({ symbols: held.map((p) => p.symbol) }) as Promise<Record<string, ChainSnapshot>>).catch((e) => (note("plan option quotes")(e), {} as Record<string, ChainSnapshot>)),
        readHeldRecords(supabase, mode, new Map(held.map((p) => [p.symbol, buyOf(p.symbol)!.client_order_id ?? ""]))).catch((e) => (note("plan held record")(e), null)),
      ]);
  const quoteOf = (symbol: string): { bid: number; ask: number } | null => {
    const q = quotes[symbol]?.latestQuote;
    const [bid, ask] = [num(q?.bp), num(q?.ap)];
    return bid >= 0 && ask > 0 && ask >= bid ? { bid, ask } : null;
  };

  // The member's own holds (lib/brokers/live-overrides.ts): live only, and
  // only under a standing loss cap, which the minute guard enforces.
  const overrides: Map<string, ContractOverride> = mode === "live" && held.length > 0 ? await readLiveOverrides(supabase) : new Map();

  // Day trades: a same-day sale may take the last free one, except a patient one.
  let free = !DAY_TRADE_LIMIT_ACTIVE || equity >= PDT_EQUITY ? Infinity : Number.isFinite(dayTrades) ? Math.max(0, PDT_MAX - dayTrades) : 0;

  const plans: { p: AlpacaPosition; id: string; avg: number; bid: number | null; reason: OptionSaleReason | null }[] = [];
  for (const p of held) {
    const id = planTradeId(buyOf(p.symbol)?.client_order_id) ?? randomUUID();
    const avg = num(p.avg_entry_price);
    const quote = quoteOf(p.symbol);
    const stockPrice = num(ranges.get(parseOccSymbol(p.symbol)!.underlying)?.price);
    const rec = records?.get(p.symbol) ?? { stockEntry: null, entryStop: null, movedStop: null, stockProtectedAt: null, optionProtectedAt: null };
    let reason: OptionSaleReason | null = null;
    try {
      const read: HeldOptionRead = await (opts.hold ?? readHeldOption)(
        { symbol: p.symbol, entryPremium: avg, boughtAt: boughtAt(buyOf(p.symbol)!) ?? new Date(now).toISOString(), ...rec },
        { policy, now, quote, stockPrice: stockPrice > 0 ? stockPrice : null, fridayCloseOut },
      );
      reason = read.reason;
      if (reason === null) result.held.push(`${p.symbol}: ${heldWords(read)}`);
      // An unread record is not written over: the next run reads it and decides again.
      if (records !== null) {
        const row = { position_id: id, symbol: p.symbol, side: "long" as const, qty: num(p.qty), sim_price: quote?.bid ?? null, broker_order_id: null, status: "active" };
        if (read.currentStop !== null && read.currentStop !== (rec.movedStop ?? rec.entryStop)) await logEvent(supabase, { ...row, action: "plan_stop", stop_price: read.currentStop, note: `The stock's stop moved to ${read.currentStop}.` }, mode);
        if (read.stockProtectedAt && !rec.stockProtectedAt) await logEvent(supabase, { ...row, action: "plan_protect_stock", stop_price: read.currentStop, note: "The stock is well past the strike; the profit is followed with the stock's stop." }, mode);
        if (read.optionProtectedAt && !rec.optionProtectedAt) await logEvent(supabase, { ...row, action: "plan_protect_option", stop_price: read.currentStop, note: "Up by half its cost; the stop now rises with each higher daily bottom." }, mode);
      }
    } catch (err) {
      note(`plan hold ${p.symbol}`)(err);
    }
    if (reason && holdHonoured(overrides.get(p.symbol.toUpperCase())) && parseOccSymbol(p.symbol)!.expiration !== today) {
      result.held.push(`${p.symbol}: ${reason} sale not made; the member is holding it under their own loss cap.`);
      reason = null;
    }
    plans.push({ p, id, avg, bid: quote?.bid ?? null, reason });
  }
  // The sales that can't wait first, so they get the reserve.
  const urgent = (r: OptionSaleReason | null) => r !== null && !PATIENT_SALES.has(r);
  plans.sort((a, b) => Number(urgent(b.reason)) - Number(urgent(a.reason)));

  // Sold this run; anything else (held back, an exit that errored, past the deadline) still counts as open.
  const sold = new Set<string>();
  for (const { p, id, avg, bid, reason } of plans) {
    if (!reason) continue;
    if (Date.now() > deadline) break;
    try {
      if (boughtToday.has(p.symbol)) {
        if (!(free >= (urgent(reason) ? 1 : 1 + OPTION_PLAN.dayTradeReserve))) {
          result.held.push(`${p.symbol}: ${reason} sale held to the next session (day trades).`);
          continue;
        }
        free -= 1;
      }
      for (const o of restingSells(p.symbol)) {
        await cancelOrder(creds, o.id).catch(() => undefined);
        const c = await settle(creds, o.id).catch(() => null);
        if (c && c.status === "filled") throw new Error(`resting sale ${o.id} filled before this one; nothing more to sell.`);
      }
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
        position_id: id, symbol: p.symbol, side: "long", action: "plan_close", qty: num(p.qty), sim_price: bid, stop_price: null,
        broker_order_id: out.id, status: s.status, note: `${OPTION_SALE_WORDS[reason]} Sold (${bid === null ? "no quote read" : `bid ${bid}`} against a cost of ${avg}).`, ...fills(s),
      }, mode);
    } catch (err) {
      note(`plan exit ${p.symbol}`)(err);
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
  // One day trade kept for each contract bought today.
  const sameDayHeld = [...heldSyms].filter((sym) => boughtToday.has(sym)).length;
  // Losses in a row and a day's loss warn and never hold (owner, 2026-12-16).
  const streakWarning = planLossStreakWarning({ today, lossStreakDate: lossStreakDate(recent, heldSyms) });
  if (streakWarning) result.held.push(`plan: ${streakWarning}`);
  const lossWarning = dayLossWarning({ equity, lastEquity: num(account.last_equity) });
  if (lossWarning) result.held.push(`plan: ${lossWarning}`);
  const hold = planEntryHold({
    toClose, marketOpen: clock.isOpen, halted: tradingDisabled(), equity,
    openContracts: heldSyms.size, dayTradesFree: free - sameDayHeld,
    // The live account's level is read; one the broker doesn't report fails closed. Paper is level 3.
    optionsLevel: mode === "live" ? optionsLevelOf(account) : undefined,
  });
  if (hold) {
    result.held.push(`plan: ${hold}`);
    return result;
  }
  // The owner's pause on new live contracts (a `plan_entries_paused` event, lifted by a later `plan_entries_resumed`).
  if (mode === "live" && (await entriesPaused(supabase).catch(() => true))) {
    result.held.push("plan: new live option purchases are paused by the owner.");
    return result;
  }

  // The owner's directional dial (the Automation page) is the live account's.
  const bias = mode === "live" ? (opts.prefs?.bias ?? "BOTH") : "BOTH";
  const againstBias = setups.filter((s) => !biasAllows(bias, s.side));
  if (againstBias.length > 0) {
    result.held.push(`plan: ${againstBias.map((s) => s.symbol).join(", ")} ${againstBias.length === 1 ? "runs" : "run"} against the directional bias (${bias === "BULLISH_ONLY" ? "buy side only" : "sell side only"}).`.slice(0, 400));
    if (againstBias.length === setups.length) return result;
  }
  try {
    const { pick, reasons } = await (opts.pick ?? pickOptionToBuy)(setups.filter((s) => biasAllows(bias, s.side)), {
      creds, budget, now, deadline,
      taken: new Set(planBuys.map((o) => planTradeId(o.client_order_id)).filter((id): id is string => id !== null)),
      held: held.map((p): HeldForEntry => {
        const occ = parseOccSymbol(p.symbol)!;
        return { symbol: p.symbol, underlying: occ.underlying, type: occ.type, entryPremium: num(p.avg_entry_price), bid: quoteOf(p.symbol)?.bid ?? NaN, boughtAt: boughtAt(buyOf(p.symbol)!) };
      }),
    });
    if (!pick) {
      result.held.push(`plan: nothing bought. ${reasons.join(" | ")}`.slice(0, 800));
      return result;
    }
    if (Date.now() > deadline) {
      result.held.push(`plan: ${pick.choice.symbol} was chosen too late in this run to send; the next run decides again.`);
      return result;
    }
    const { setup, choice: c } = pick;
    // Written before the order goes out, on both accounts, so an order whose
    // reply is lost is looked up by its own reference and never bought twice
    // (`accountForBuys`). Not written: no order.
    const claim: BuyClaim = {
      position_id: setup.id, symbol: c.symbol, qty: c.qty, sim_price: c.ask, stop_price: setup.stop, client_order_id: `${CLIENT_PREFIX}${setup.id}-${now}`,
      stock_price: pick.stockPrice, timing_rule: pick.rules.join(","),
      note: `${setup.symbol} ${setup.side} (${setup.score}/9) at ${pick.stockPrice}, stop ${setup.stop}, target ${setup.target}; ${pick.type} ${c.strike} ${c.expiration}, limit ${c.limitPrice} (budget $${budget.toFixed(2)}).`,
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
  } catch (err) {
    note("plan entry")(err);
  }
  return result;
}
