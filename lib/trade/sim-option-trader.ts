/**
 * The automated trader's own options, in the simulated paper book (owner,
 * 2026-12-08: "currently we are unable to trade options independently").
 *
 * It buys and sells by the approved option rule table (owner, 2026-12-30), the
 * same code as the broker paper plan and the live plan
 * (`lib/brokers/option-plan.ts`):
 *
 * - **What to buy.** The owner's Execute setups (`lib/options/optionSetups.ts`),
 *   when one of the seven timing rules is active, in the one contract the
 *   rules choose (`lib/options/optionEntry.ts`): a call for a rise, a put for
 *   a fall. One contract a pass, the best that passes; none passing means it
 *   waits.
 * - **How much.** At most a tenth of the account as it stands, the premium
 *   being the whole risk (`optionBudget`, the `standard` policy).
 * - **When to sell.** `lib/options/optionHold.ts`: the last trading day before
 *   expiry, the stock's main trend turning against it, and, once its profit is
 *   protected, the raised stop. No sale at a percentage gain or loss, at the
 *   stock's first target, or because a setup left Execute.
 * - **Entry gates.** `planEntryHold` (halted, the last 15 minutes, four open
 *   at once) and the away and rest windows the manager holds.
 *
 * The automatic same-day and volume-surge lanes were stopped by the same table
 * (choice C8); a same-day contract stays a manual choice on the ticket.
 *
 * Paper only, owner only for now (`isOwnerUserId`), off with
 * `SIM_OPTIONS_DISABLED=true`. Engineering choices, labelled: four contracts
 * open at once and the pass cadence (the manager's schedule).
 *
 * Law of Creation: signal ⊗ contract. The third the join creates is the
 * option's own record (premium paid, premium sold, why), which neither the
 * share trade nor the chain holds alone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getOpenPosition, getOrCreateAccount, listOpenPositions, quotePrice } from "@/lib/brokers/simulator";
import { MOMENTUM_EQUITY_FLOOR, nyDate, nyMinutes, nyWeekday } from "@/lib/brokers/live-momentum";
import { OPTION_PLAN, planEntryHold, readOptionPrefs } from "@/lib/brokers/option-plan";
import type { ChainSnapshot } from "@/lib/brokers/live-options";
import { fetchOptionSnapshots } from "@/lib/data/alpaca";
import { equitySession } from "@/lib/market/session";
import { isEarlyClose } from "@/lib/market/calendar";
import { TIMING_WORDS, pickOptionToBuy, type HeldForEntry, type OptionPick } from "@/lib/options/optionEntry";
import { OPTION_SALE_WORDS, heldWords, readHeldOption, type HeldOption } from "@/lib/options/optionHold";
import { optionBudget } from "@/lib/options/optionRules";
import { readExecuteSetups } from "@/lib/options/optionSetups";
import { paperEquity } from "@/lib/portfolio/paper-equity";
import { isOwnerUserId } from "@/lib/auth/owner-id";
import { tradingDisabled } from "@/lib/trade/kill-switch";
import { placeSimulatedOrder, type OrderInput } from "@/lib/trade/place-order";
import { closePaperPosition } from "@/lib/trade/close-position";
import { ledgerWriter } from "@/lib/supabase/ledger";
import { logOption, noticeOption } from "@/lib/trade/sim-option-log";

/** Engineering choice, kept from the run to $15,000 (owner, 2026-12-08: "cautiously aggressive"). */
export const SIM_OPTION_MAX_OPEN = 4;
/** How long one entry pass may read charts and chains. */
const ENTRY_READ_MS = 20_000;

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

/** Minutes until the New York close (1:00 PM on an early close). */
const minutesToClose = (ms: number) => (isEarlyClose(nyDate(ms)) ? 13 : 16) * 60 - nyMinutes(ms);
const marketOpenAt = (ms: number) => equitySession(new Date(ms)) === "regular";
const numOrNull = (v: unknown): number | null => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Each contract's bid and ask; a contract with no two-sided quote is left out. */
async function readQuotes(symbols: string[]): Promise<Map<string, { bid: number; ask: number }>> {
  const out = new Map<string, { bid: number; ask: number }>();
  if (symbols.length === 0) return out;
  const snaps = (await fetchOptionSnapshots({ symbols })) as Record<string, ChainSnapshot>;
  for (const s of symbols) {
    const q = snaps[s.toUpperCase()]?.latestQuote;
    const [bid, ask] = [Number(q?.bp ?? NaN), Number(q?.ap ?? NaN)];
    if (bid >= 0 && ask > 0 && ask >= bid) out.set(s, { bid, ask });
  }
  return out;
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
  const rows = (data ?? []) as Record<string, unknown>[];
  if (rows.length === 0) return out;
  const [prefs, quotes] = await Promise.all([
    readOptionPrefs(supabase, userId),
    readQuotes(rows.map((r) => String(r.symbol))).catch((e) => {
      out.errors.push(`option quotes: ${e instanceof Error ? e.message : String(e)}`);
      return new Map<string, { bid: number; ask: number }>();
    }),
  ]);
  const fridayCloseOut = prefs.fridayCloseOut && nyWeekday(now) === 5 && minutesToClose(now) <= OPTION_PLAN.closeOutBeforeCloseMin;
  for (const r of rows) {
    try {
      await watchOne(supabase, userId, r, quotes.get(String(r.symbol)) ?? null, now, out, fridayCloseOut);
    } catch (e) {
      out.errors.push(`${String(r.symbol)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

async function watchOne(supabase: SupabaseClient, userId: string, r: Record<string, unknown>, quote: { bid: number; ask: number } | null, now: number, out: OptionPassResult, fridayCloseOut: boolean): Promise<void> {
  const id = String(r.id);
  const symbol = String(r.symbol);
  const underlying = String(r.underlying);
  const entryPremium = Number(r.entry_premium);
  const nowIso = new Date(now).toISOString();
  const update = async (patch: Record<string, unknown>) => {
    const { error } = await ledgerWriter(supabase).from("sim_option_exits").update(patch).eq("id", id).eq("status", "working");
    if (error) out.errors.push(`${symbol}: its record was not updated: ${error.message}`);
  };
  const held = await getOpenPosition(supabase, userId, symbol);
  if (!held) {
    // Closed by hand: the watch ends with it.
    await update({ status: "closed", closed_at: nowIso, close_reason: "Closed by hand." });
    return;
  }
  const contract: HeldOption = {
    symbol,
    entryPremium,
    boughtAt: strOrNull(r.opened_at) ?? nowIso,
    stockEntry: numOrNull(r.stock_entry),
    entryStop: numOrNull(r.stock_stop),
    movedStop: numOrNull(r.current_stop),
    stockProtectedAt: strOrNull(r.stock_protected_at),
    optionProtectedAt: strOrNull(r.option_protected_at),
  };
  // A quote or a price seen while the market is closed starts no protection and sells nothing.
  const open = marketOpenAt(now);
  const stockPrice = open ? await quotePrice(underlying, "us_equity") : null;
  const read = await readHeldOption(contract, { policy: "standard", now, quote: open ? quote : null, stockPrice: stockPrice != null && stockPrice > 0 ? stockPrice : null, fridayCloseOut });
  const state = { current_stop: read.currentStop, stock_protected_at: read.stockProtectedAt, option_protected_at: read.optionProtectedAt, last_checked_at: nowIso };
  const words = read.reason ? OPTION_SALE_WORDS[read.reason] : "";
  if (read.reason === null || !open) {
    const why = !open ? `Held: market closed${words ? ` (${words})` : ""}.` : heldWords(read);
    await update({ ...state, held_reason: why });
    out.held.push(`${symbol}: ${why}`);
    // One record line a day per reason.
    await logOption(supabase, userId, "held", symbol, why, now);
    return;
  }
  const closed = await closePaperPosition(supabase, userId, symbol);
  if (!closed.ok) {
    out.errors.push(`${symbol}: ${closed.error}`);
    await update(state);
    return;
  }
  const sold = closed.order?.filled_avg_price ?? null;
  await update({ ...state, status: "closed", closed_at: nowIso, close_reason: words, exit_premium: sold, held_reason: null });
  out.closed.push(`${symbol}: ${words}`);
  const result = sold != null ? ` Paid $${entryPremium.toFixed(2)}, sold at $${Number(sold).toFixed(2)} a share (${(((Number(sold) - entryPremium) / entryPremium) * 100).toFixed(0)}%).` : "";
  await logOption(supabase, userId, "sold", symbol, `${words}${result}`, now);
  await noticeOption(supabase, userId, underlying, `Sold ${underlying} option`, `${symbol}: ${words}${result}`);
}

/** Why no entry is made this pass, or null. */
function entryHold(now: number, open: number): string | null {
  return planEntryHold({
    toClose: minutesToClose(now),
    marketOpen: marketOpenAt(now),
    halted: tradingDisabled(),
    // The simulated book has no account floor and no day-trade rule.
    equity: Math.max(MOMENTUM_EQUITY_FLOOR, 1_000),
    openContracts: open,
    maxOpen: SIM_OPTION_MAX_OPEN,
    dayTradesFree: Infinity,
  });
}

/** The entry: the best option the rules allow on the owner's Execute setups, one a pass. */
export async function openSimOptions(supabase: SupabaseClient, userId: string, now = Date.now(), deps: { pick?: typeof pickOptionToBuy } = {}): Promise<OptionPassResult> {
  const out = empty();
  if (!enabled() || !(await isOwnerUserId(userId))) return out;

  // The columns the exit watch needs (migration 0185) are read here, so
  // nothing is bought that could not be watched; and without the open
  // contracts the count and the one-per-stock rule would pass anything.
  const { data: working, error: workingError } = await supabase
    .from("sim_option_exits")
    .select("symbol, underlying, option_type, entry_premium, opened_at, stock_entry, current_stop, stock_protected_at, option_protected_at, timing_rule")
    .eq("user_id", userId)
    .eq("status", "working");
  if (workingError) {
    out.errors.push(`open contracts: ${workingError.message}`);
    return out;
  }
  const open = (working ?? []) as Record<string, unknown>[];
  const say = async (symbol: string, why: string) => {
    out.held.push(`${symbol}: ${why}`);
    await logOption(supabase, userId, "held", symbol, why, now);
  };
  const hold = entryHold(now, open.length);
  if (hold) {
    await say("OPTIONS", hold);
    return out;
  }
  try {
    const setups = await readExecuteSetups(supabase, userId, now);
    if (setups.length === 0) {
      await say("OPTIONS", "No Execute setup to buy on.");
      return out;
    }
    const [bought, account, positions, quotes] = await Promise.all([
      supabase.from("sim_option_exits").select("plan_id").eq("user_id", userId).in("plan_id", setups.map((s) => s.id)),
      getOrCreateAccount(supabase, userId),
      listOpenPositions(supabase, userId),
      readQuotes(open.map((r) => String(r.symbol))).catch(() => new Map<string, { bid: number; ask: number }>()),
    ]);
    if (bought.error) throw new Error(`setups already bought: ${bought.error.message}`);
    // As placement reads it: a short is owed back, so it counts against the account.
    const equity = paperEquity(account.cash, positions.map((p) => ({ side: p.side, qty: p.qty, price: p.avg_entry_price })));
    const { pick, reasons } = await (deps.pick ?? pickOptionToBuy)(setups, {
      budget: optionBudget({ equity, cash: account.cash }, "standard"),
      now,
      deadline: Date.now() + ENTRY_READ_MS,
      taken: new Set(((bought.data ?? []) as { plan_id: string }[]).map((r) => String(r.plan_id))),
      held: open.map((r): HeldForEntry => ({
        symbol: String(r.symbol),
        underlying: String(r.underlying).toUpperCase(),
        type: r.option_type === "put" ? "put" : "call",
        entryPremium: Number(r.entry_premium),
        bid: quotes.get(String(r.symbol))?.bid ?? NaN,
        boughtAt: strOrNull(r.opened_at),
      })),
    });
    for (const why of reasons) {
      const [, symbol, text] = /^([A-Z]{1,5}): (.+)$/.exec(why) ?? [null, "OPTIONS", why];
      await say(symbol, text);
    }
    if (!pick) return out;
    const failed = await buyContract(supabase, userId, pick, now);
    if (failed) await say(pick.setup.symbol, failed);
    else out.opened.push(pick.choice.symbol);
  } catch (e) {
    out.errors.push(e instanceof Error ? e.message : String(e));
  }
  return out;
}

/** Buys the chosen contract at its current ask. Returns why it was not placed, or null. */
async function buyContract(supabase: SupabaseClient, userId: string, { setup, type, rules, stockPrice, choice, again }: OptionPick, now: number): Promise<string | null> {
  const input: OrderInput = {
    symbol: choice.symbol,
    assetClass: "option",
    side: "buy",
    qty: choice.qty,
    mode: "paper",
    entryMode: "now",
    limitPrice: choice.limitPrice,
    referencePrice: choice.ask,
    intradaySourced: false,
    optionDetail: { strike: choice.strike, type, expiration: choice.expiration, premium: choice.ask, contractCost: choice.cost / choice.qty },
  };
  const placed = await placeSimulatedOrder(supabase, userId, input, { automated: true });
  if (placed.status < 200 || placed.status >= 300) return String(placed.body.error ?? placed.body.message ?? `Not placed (status ${placed.status}).`);

  const position = await getOpenPosition(supabase, userId, choice.symbol);
  const paid = position?.avg_entry_price && position.avg_entry_price > 0 ? Number(position.avg_entry_price) : choice.ask;
  const { error } = await ledgerWriter(supabase).from("sim_option_exits").insert({
    user_id: userId,
    // A setup is bought once; a further option on a stock already held (rule 19) is not a first buy of it.
    plan_id: again ? null : setup.id,
    symbol: choice.symbol,
    underlying: setup.symbol,
    option_type: type,
    qty: choice.qty,
    entry_premium: paid,
    stock_side: setup.side,
    stock_stop: setup.stop,
    stock_tp1: setup.target,
    stock_entry: stockPrice,
    timing_rule: rules.join(","),
    opened_at: new Date(now).toISOString(),
  });
  // The contract is held either way; without its row nothing would watch it,
  // so say so loudly instead of dropping the error.
  if (error) throw new Error(`Bought ${choice.symbol} but its exit watch could not be saved: ${error.message}`);
  const what = `Bought ${choice.qty} ${setup.symbol} ${type} (${choice.symbol}), strike ${choice.strike}, expires ${choice.expiration}, at $${paid.toFixed(2)} a share ($${(paid * 100 * choice.qty).toFixed(0)}, the most it can lose). Signal: ${rules.map((x) => TIMING_WORDS[x]).join("; ")}. Sold by ${choice.lastDay} at the latest.`;
  await logOption(supabase, userId, "bought", choice.symbol, what, now);
  await noticeOption(supabase, userId, setup.symbol, `Bought ${setup.symbol} option`, what);
  return null;
}
