/**
 * Simulated paper broker.
 * -----------------------------------------------------------------------------
 * Every signed-in user used to trade "paper" against the same real Alpaca
 * paper account (one set of API keys in server env vars — see the removed
 * `envCreds("paper")` call sites). A brand-new signup saw, and could act on,
 * whatever that shared account already held. There is no real broker here
 * anymore for paper mode: fills happen synchronously against live market
 * prices and are written straight to this app's own `positions` / `orders` /
 * `paper_accounts` tables, which already carry `user_id` and RLS — the same
 * isolation every other per-user table in this app relies on.
 *
 * A real broker is asynchronous: an order is *accepted*, and the fill (and its
 * price) arrives later, which is why the rest of this codebase has a pending →
 * settle two-step for trade logs (`lib/portfolio/trade-log-settle.ts`) and a
 * reconcile-against-the-broker poll (`lib/portfolio/reconcile.ts`). Neither is
 * needed here: this module *is* the fill, so the price is known the instant it
 * happens and every write below is synchronous and final.
 *
 * Scope. Equities are fully simulated: live quotes from the market-data
 * provider already used everywhere else in the app. Options try a live
 * per-contract quote first (`quoteOptionPrice`, Alpaca's options trades
 * endpoint) and fall back to the ticket's own known premium when that isn't
 * available — no options market-data subscription on the account, or the
 * contract hasn't traded recently. A leg marked from the fallback is
 * end-of-day accurate rather than tick-by-tick.
 */

import { getMarketDataProvider } from "@/lib/data/provider";
import { syntheticDataRefusal } from "@/lib/data/feed-mode";
import { isCryptoSymbol, fetchOptionLatestTrade, fetchOptionQuoteSnapshot, type OptionQuoteSnapshot } from "@/lib/data/alpaca";
import { equitySession } from "@/lib/market/session";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import {
  isInvalidatedByStop,
  invalidationReason,
  type InvalidatableOrder,
} from "@/lib/trade/invalidate-pending";
import { sendOrderInvalidatedEmail } from "@/lib/notifications/resend-handler";
import { emailOptedIn } from "@/lib/notifications/email-opt-in";
import { deliverKeyNotice, PORTFOLIO_PATH } from "@/lib/notifications/keyNotice";
import { checkBracket } from "@/lib/trade/bracket";
import { insertTradeLog, TRADE_LOG_ATTEMPTS } from "@/lib/portfolio/trade-log-insert";
import { planProtocolExit } from "@/lib/trade/protocol-exit";
import { isProtectiveOrder } from "@/lib/trade/kill-switch";
import type { createClient } from "@/lib/supabase/server";
import type { AssetClass } from "@/lib/types";
import { ledgerWriter } from "@/lib/supabase/ledger";
import { DEFAULT_STARTING_CASH } from "@/lib/portfolio/startingCash";
import { profileColumnsFor } from "@/lib/trade/exit-profile-plan";

type Supabase = Awaited<ReturnType<typeof createClient>>;

/** Every new simulated account starts with the same balance. */
export const STARTING_CASH = DEFAULT_STARTING_CASH;

export interface SimAccount {
  cash: number;
}

/** Reads the user's simulated cash balance, creating the account on first use. */
export async function getOrCreateAccount(supabase: Supabase, userId: string): Promise<SimAccount> {
  const { data } = await supabase
    .from("paper_accounts")
    .select("cash")
    .eq("user_id", userId)
    .maybeSingle();
  if (data) return { cash: Number(data.cash) };

  const { data: inserted, error } = await ledgerWriter(supabase)
    .from("paper_accounts")
    .insert({ user_id: userId, cash: STARTING_CASH })
    .select("cash")
    .maybeSingle();
  // A concurrent request may have created it first (unique on user_id) —
  // that's a lost race, not a failure, so read back what's actually there.
  if (error || !inserted) {
    const { data: existing } = await supabase
      .from("paper_accounts")
      .select("cash")
      .eq("user_id", userId)
      .maybeSingle();
    return { cash: Number(existing?.cash ?? STARTING_CASH) };
  }
  return { cash: Number(inserted.cash) };
}

/**
 * Move cash by `delta` (negative debits, positive credits) with a single
 * atomic statement — see migration 0011 for why a read-then-write update
 * isn't safe here. The account row has to exist first (`getOrCreateAccount`);
 * this only ever adjusts an existing one.
 */
export async function adjustCash(supabase: Supabase, userId: string, delta: number): Promise<void> {
  const { error } = await ledgerWriter(supabase).rpc("increment_paper_cash", { p_user_id: userId, p_delta: delta });
  if (error) throw new Error(`Cash update failed for user ${userId}: ${error.message}`);
}

/** The `positions` columns the simulator reads and writes. */
export interface SimPosition {
  id: string;
  symbol: string;
  asset_class: string;
  side: "long" | "short";
  qty: number;
  avg_entry_price: number;
  opened_at: string;
  stop_loss: number | null;
  take_profit: number | null;
  master_profit: number | null;
  scan_result_id: string | null;
}

/**
 * Both functions below are scoped to `mode = 'paper'` explicitly. This file
 * is the paper-trading simulator specifically (see the module header); a
 * live position lives in this same `positions` table (`lib/trade/
 * place-order.ts`'s `mode: "live"` insert branch) but must never be found,
 * priced, or closed by simulator logic — doing so would silently flatten a
 * real broker position's *database record* without ever placing a real
 * closing order at the broker, desyncing GSPS's view of the account from
 * what actually happened. Every caller of these two functions today
 * (`/api/portfolio`, `/api/positions/close`, `/api/orders`,
 * `lib/trade/place-order.ts`'s own paper branch, `lib/trade/
 * attach-protocol-exit.ts`, `lib/guided/service.ts`, `lib/demo/auto-trade.ts`)
 * is paper-only already; before this fix the missing filter meant a user who
 * also held a live position would have had it silently swept into every one
 * of those reads unfiltered by mode.
 */
export async function getOpenPosition(
  supabase: Supabase,
  userId: string,
  symbol: string,
): Promise<SimPosition | null> {
  const { data } = await supabase
    .from("positions")
    .select("*")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("symbol", symbol.toUpperCase())
    .eq("closed", false)
    .order("opened_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ? normalizePosition(data) : null;
}

export async function listOpenPositions(supabase: Supabase, userId: string): Promise<SimPosition[]> {
  const { data } = await supabase
    .from("positions")
    .select("*")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("closed", false)
    .order("opened_at", { ascending: false });
  return (data ?? []).map(normalizePosition);
}

/** A resting paper entry: an order the market has not reached yet. */
export interface WorkingPaperEntry {
  id: string;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  /** The limit it rests at. */
  price: number;
  stop: number | null;
}

/**
 * The paper account's resting entry orders (`status = 'new'`), the capital
 * they will take once they fill (review 2026-10-21, #376). Gann's capital
 * rules read the book an order joins, and a resting entry is part of it
 * before it fills: two resting limits placed one after the other must not
 * each pass alone and open a sixth stock together. A resting order that only
 * reduces a position held now is protective and left out, as are options.
 * Null when the orders can't be read, so the caller can fail closed.
 */
export async function listWorkingPaperEntries(
  supabase: Supabase,
  userId: string,
  open: SimPosition[],
): Promise<WorkingPaperEntry[] | null> {
  const { data, error } = await supabase
    .from("orders")
    .select("id, symbol, side, qty, limit_price, stop_price, asset_class")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("status", "new")
    .in("order_type", ["limit", "bracket"]);
  if (error) return null;
  const out: WorkingPaperEntry[] = [];
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    const symbol = String(row.symbol).toUpperCase();
    if (row.asset_class === "option" || isOption(symbol)) continue;
    const price = Number(row.limit_price);
    const qty = Number(row.qty);
    if (!Number.isFinite(price) || !(price > 0) || !(qty > 0)) continue;
    const side = row.side === "sell" ? "sell" : "buy";
    const held = open.find((p) => p.symbol.toUpperCase() === symbol);
    if (isProtectiveOrder(held?.side ?? null, side, qty, held?.qty ?? 0)) continue;
    const stop = row.stop_price == null ? NaN : Number(row.stop_price);
    out.push({ id: String(row.id), symbol, side, qty, price, stop: Number.isFinite(stop) ? stop : null });
  }
  return out;
}

/**
 * The live counterpart of `listOpenPositions` — read-only, and used only to
 * merge a connected live account's positions into the Portfolio page's
 * display alongside paper ones (see app/api/portfolio/route.ts). Never used
 * to price, size, or close anything: a live position's close goes through
 * the broker via `lib/trade/live-sync.ts`/`lib/portfolio/reconcile.ts`, not
 * through this module.
 */
export async function listLiveOpenPositions(supabase: Supabase, userId: string): Promise<SimPosition[]> {
  const { data } = await supabase
    .from("positions")
    .select("*")
    .eq("user_id", userId)
    .eq("mode", "live")
    .eq("closed", false)
    .order("opened_at", { ascending: false });
  return (data ?? []).map(normalizePosition);
}

function normalizePosition(row: Record<string, unknown>): SimPosition {
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    asset_class: String(row.asset_class ?? "us_equity"),
    side: row.side === "short" ? "short" : "long",
    qty: Number(row.qty),
    avg_entry_price: Number(row.avg_entry_price),
    opened_at: String(row.opened_at),
    stop_loss: row.stop_loss == null ? null : Number(row.stop_loss),
    take_profit: row.take_profit == null ? null : Number(row.take_profit),
    master_profit: row.master_profit == null ? null : Number(row.master_profit),
    scan_result_id: (row.scan_result_id as string | null) ?? null,
  };
}

/**
 * The live mark for a symbol. Equities and crypto read the same price feed
 * every other part of the app uses; an option symbol has no live per-contract
 * feed to read here (see the module header) — callers marking an option leg
 * fall back to its underlying's spot price or its entry price instead.
 */
export async function quotePrice(symbol: string, assetClass: AssetClass): Promise<number | null> {
  // No mark at all rather than a synthetic one: every caller already treats
  // null as "no price", so nothing fills, exits or prices a ceiling from it.
  const provider = getMarketDataProvider();
  if (syntheticDataRefusal(`quote ${symbol.toUpperCase()} for a paper fill or exit`, provider)) return null;
  try {
    return await provider.fetchLatestPrice(symbol, assetClass);
  } catch {
    return null;
  }
}

export function assetClassOf(symbol: string): AssetClass {
  return isCryptoSymbol(symbol) ? "crypto" : "us_equity";
}

export function isOption(symbol: string): boolean {
  return parseOccSymbol(symbol) !== null;
}

/**
 * Live per-contract price for an option leg, or null when there's nothing to
 * read — see the module header. Callers fall back to the underlying's spot
 * or the position's entry price; never treat null as "the contract is worth
 * nothing."
 */
export async function quoteOptionPrice(occSymbol: string): Promise<number | null> {
  return fetchOptionLatestTrade(occSymbol);
}

/** How old an option quote may be and still close a paper leg (the free feed runs about 15 minutes late). */
export const OPTION_QUOTE_FRESH_MS = 20 * 60_000;

/** The price a paper option leg closes at, and where it came from. */
export interface OptionCloseMark {
  price: number;
  /** "quote": the live bid (selling) or ask (buying); "last_trade": the contract's last real trade. */
  source: "quote" | "last_trade";
  /** When that quote or trade printed (ISO). */
  asOf: string;
}

/**
 * Where a paper option leg closes, from real data only ("Only the real").
 * A real close at market sells into the bid or buys from the ask, so a fresh
 * one-sided price on the side the close trades against is used first: fresh
 * means the regular session is open (options trade then only) and the quote
 * is under `OPTION_QUOTE_FRESH_MS` old. With no such quote (market closed, or
 * nobody bidding, as on a far out-of-the-money contract) the leg closes at
 * the contract's last real trade, whatever its age, and says so. With
 * neither, null: never an invented price, never the entry premium.
 */
export function optionClosePrice(
  snap: OptionQuoteSnapshot | null,
  closingSide: "buy" | "sell",
  now: Date = new Date(),
): OptionCloseMark | null {
  if (!snap) return null;
  const side = closingSide === "sell" ? snap.bid : snap.ask;
  const quoteMs = snap.quoteAt ? Date.parse(snap.quoteAt) : NaN;
  const fresh =
    equitySession(now) === "regular" &&
    Number.isFinite(quoteMs) &&
    now.getTime() - quoteMs <= OPTION_QUOTE_FRESH_MS &&
    quoteMs - now.getTime() <= 60_000;
  if (fresh && side != null && side > 0) return { price: side, source: "quote", asOf: snap.quoteAt! };
  if (snap.lastTrade != null && snap.lastTrade > 0 && snap.lastTradeAt) {
    return { price: snap.lastTrade, source: "last_trade", asOf: snap.lastTradeAt };
  }
  return null;
}

/**
 * The result of matching a fill against the position that was open before it.
 * A fill only ever does one of three things to a position: opens/adds to one
 * that agrees with its direction, reduces one that opposes it (partial or full
 * close), or — filling past what was held — closes it and opens the opposite
 * side with the leftover quantity, exactly like a real broker would.
 */
export interface FillOutcome {
  /** The position after this fill, or null if it's now fully flat. */
  position: { side: "long" | "short"; qty: number; avgEntryPrice: number } | null;
  /**
   * Set when this fill closed all or part of a pre-existing position — the
   * realized P/L on the closed portion, for the caller to decide whether (and
   * how) to log it.
   */
  closed: { qty: number; entryPrice: number; exitPrice: number; realizedPl: number } | null;
}

/**
 * Pure position arithmetic: no I/O, so it's exercised directly in tests
 * rather than through a database round-trip.
 *
 * `existing` is null for a fresh entry. `side`/`qty`/`price` describe the
 * fill itself — a `buy` fill against a `long` existing position adds to it at
 * a quantity-weighted average price; a `buy` against a `short` position
 * reduces (or flips) it.
 *
 * Fills at the exact quote — no spread, no slippage, no commission — by
 * design: paper trading here isolates "did the plan work" from "what would
 * execution have cost," and a real cost would be a per-fill dollar amount
 * whose distribution (better/worse than mid, order-type-dependent) has no
 * single honest value to hardcode into a deterministic simulator. That means
 * a paper P&L is *not* directly comparable to a backtested one: the backtest
 * already nets out an assumed round-trip cost
 * (`lib/trade/friction.ts`'s `DEFAULT_COST_PER_SHARE_USD`, currently 2¢/share),
 * a paper fill doesn't. Folding that cost into fills here would change every
 * paper account's realized P&L, so it's a deliberate product decision to make
 * explicitly, not a bug to silently patch over.
 */
export function applyFill(
  existing: { side: "long" | "short"; qty: number; avgEntryPrice: number } | null,
  side: "buy" | "sell",
  qty: number,
  price: number,
): FillOutcome {
  const fillDirection: "long" | "short" = side === "buy" ? "long" : "short";

  if (!existing) {
    return { position: { side: fillDirection, qty, avgEntryPrice: price }, closed: null };
  }

  if (existing.side === fillDirection) {
    // Same direction: blend into the average entry.
    const totalQty = existing.qty + qty;
    const avgEntryPrice = (existing.avgEntryPrice * existing.qty + price * qty) / totalQty;
    return { position: { side: existing.side, qty: totalQty, avgEntryPrice }, closed: null };
  }

  // Opposing fill: reduces, flattens, or flips the existing position.
  const closingQty = Math.min(existing.qty, qty);
  const perShare =
    existing.side === "long" ? price - existing.avgEntryPrice : existing.avgEntryPrice - price;
  const closed = {
    qty: closingQty,
    entryPrice: existing.avgEntryPrice,
    exitPrice: price,
    realizedPl: perShare * closingQty,
  };

  const remaining = existing.qty - qty;
  if (remaining > 1e-9) {
    return { position: { side: existing.side, qty: remaining, avgEntryPrice: existing.avgEntryPrice }, closed };
  }
  if (remaining < -1e-9) {
    // The fill overshot what was held — flat, then flipped to the opposite
    // side for the leftover quantity, priced at this fill.
    return { position: { side: fillDirection, qty: -remaining, avgEntryPrice: price }, closed };
  }
  return { position: null, closed };
}

export interface ExecuteFillInput {
  symbol: string;
  assetClass: AssetClass;
  side: "buy" | "sell";
  qty: number;
  price: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  masterProfit?: number | null;
  scanResultId?: string | null;
}

export interface ExecutedFill {
  price: number;
  qty: number;
  positionId: string | null;
  /** The closed portion's realized P/L, plus when the position that produced it was opened. */
  closed: (NonNullable<FillOutcome["closed"]> & { openedAt: string }) | null;
  /** Option closes only: whether the price was a live quote or the contract's last real trade. */
  priceSource?: OptionCloseMark["source"];
  /** Option closes only: when that quote or trade printed (ISO). */
  priceAsOf?: string;
}

/**
 * Execute one fill: debit/credit cash, and write the resulting `positions`
 * row (opened, added to, reduced, closed, or flipped — see `applyFill`).
 * Cash moves by the full notional either way — a sell credits it, a buy
 * debits it — which is what makes shorting and covering both just work as
 * the mirror image of buying and selling, without a separate margin model.
 *
 * The position write goes through `execute_position_fill` (migration
 * `0012`), which locks the row with `for update` for the length of the
 * fill — the same reasoning as `adjustCash`'s atomic increment: two fills
 * for the same user+symbol landing close together (a resting order filling
 * on one poll while a fresh order for it is submitted on another) serialize
 * on the lock instead of one clobbering the other's read.
 */
export async function executeFill(
  supabase: Supabase,
  userId: string,
  input: ExecuteFillInput,
): Promise<ExecutedFill> {
  const symbol = input.symbol.toUpperCase();

  const notional = input.price * input.qty;
  await getOrCreateAccount(supabase, userId); // ensures the row exists before the increment below
  const cashDelta = input.side === "buy" ? -notional : notional;

  const assetClass = input.assetClass === "crypto" ? "crypto" : isOption(symbol) ? "option" : "us_equity";
  const fill = {
    p_user_id: userId,
    p_symbol: symbol,
    p_asset_class: assetClass,
    p_side: input.side,
    p_qty: input.qty,
    p_price: input.price,
    p_stop_loss: input.stopLoss ?? null,
    p_take_profit: input.takeProfit ?? null,
    p_master_profit: input.masterProfit ?? null,
    p_scan_result_id: input.scanResultId ?? null,
  };
  // The cash and the position move in one transaction (review finding S-08,
  // migration 0094): before, the cash moved first, so a failed position write
  // left cash spent with no position. Until 0094 is applied the function is
  // missing and the two calls run as before.
  let { data, error } = await ledgerWriter(supabase).rpc("execute_paper_fill", { ...fill, p_cash_delta: cashDelta });
  if (error && isMissingFunction(error)) {
    await adjustCash(supabase, userId, cashDelta);
    ({ data, error } = await ledgerWriter(supabase).rpc("execute_position_fill", fill));
  }
  if (error) throw new Error(`Position fill failed for ${symbol}: ${error.message}`);

  const result = data as { positionId: string | null; closed: (NonNullable<FillOutcome["closed"]> & { openedAt: string }) | null };
  return { price: input.price, qty: input.qty, positionId: result.positionId, closed: result.closed };
}

/**
 * Whether a working protocol_exits plan currently owns this symbol. A closing
 * fill against a protocol-managed position must never also get a plain
 * trade-log write — `lib/trade/exit-manager-sim.ts` owns that log, blended
 * across every tranche, once the whole plan finishes.
 */
/** Whether a working paper exit plan runs `symbol`; null when it can't be read. */
export async function hasWorkingPlan(supabase: Supabase, userId: string, symbol: string): Promise<boolean | null> {
  const { data, error } = await supabase
    .from("protocol_exits")
    .select("id")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("symbol", symbol.toUpperCase())
    .eq("status", "working")
    .limit(1)
    .maybeSingle();
  if (error) return null;
  return data != null;
}

/** PostgREST's "no such function" (PGRST202) or Postgres's undefined_function (42883). */
function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return error.code === "PGRST202" || error.code === "42883";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Write the trade log for a fill that closed (all or part of) a plain,
 * non-protocol-managed position — the case `executeFill` on its own leaves
 * unlogged, since it has no way to know whether the caller already owns that
 * responsibility (the dedicated "Close position" action does, and writes its
 * own row). Used by callers where a close can happen incidentally — a plain
 * sell placed through the order ticket, or a resting limit order filling —
 * and nothing else would ever log it.
 */
export async function logPlainClose(
  supabase: Supabase,
  userId: string,
  symbol: string,
  assetClass: AssetClass,
  fillSide: "buy" | "sell",
  closed: NonNullable<ExecutedFill["closed"]>,
): Promise<void> {
  if (await hasWorkingPlan(supabase, userId, symbol)) return;

  // The closing fill's side is the opposite of the position it closed: a
  // sell closes a long (entered on a buy), a buy closes a short.
  const direction: "buy" | "sell" = fillSide === "sell" ? "buy" : "sell";
  const perShare = closed.qty > 0 ? closed.realizedPl / closed.qty : 0;
  const percent = closed.entryPrice === 0 ? null : round2((perShare / closed.entryPrice) * 100);

  const { error } = await insertTradeLog(supabase, "paper", {
    user_id: userId,
    symbol: symbol.toUpperCase(),
    asset_class: assetClass === "crypto" ? "crypto" : isOption(symbol) ? "option" : "us_equity",
    direction,
    quantity: closed.qty,
    entry_timestamp: closed.openedAt,
    entry_price: closed.entryPrice,
    exit_timestamp: new Date().toISOString(),
    exit_price: closed.exitPrice,
    outcome: closed.realizedPl >= 0 ? "profit" : "loss",
    profit_loss_dollars: round2(closed.realizedPl),
    profit_loss_percent: percent,
    exit_condition: "manual",
    signal_called: "manual order",
  });
  if (error) console.error(`simulator: trade log for ${symbol} not written after ${TRADE_LOG_ATTEMPTS} attempts — ${error.message}`);
}

/** Liquidate all (or `qty`) of an open position at the current market price. */
export async function closePositionSim(
  supabase: Supabase,
  userId: string,
  symbol: string,
  qty?: number,
): Promise<ExecutedFill | null> {
  const existing = await getOpenPosition(supabase, userId, symbol.toUpperCase());
  if (!existing) return null;
  const closingSide: "buy" | "sell" = existing.side === "long" ? "sell" : "buy";
  // An option leg reads its own contract's quote, never the stock feed: an
  // OCC symbol on the stock feed has no price, which left every paper option
  // position impossible to close (fixed 2026-11-12).
  let optionMark: OptionCloseMark | null = null;
  let price: number | null;
  if (isOption(symbol)) {
    optionMark = optionClosePrice(await fetchOptionQuoteSnapshot(symbol), closingSide);
    price = optionMark?.price ?? null;
    if (price == null) {
      throw new Error(`No real price for ${symbol.toUpperCase()}: no live quote, and the contract has no recorded trade. The close wasn't simulated.`);
    }
  } else {
    price = await quotePrice(symbol, assetClassOf(symbol));
    if (price == null) throw new Error(`No live price available for ${symbol} — the close wasn't simulated.`);
  }
  const closeQty = qty ? Math.min(qty, existing.qty) : existing.qty;
  const fill = await executeFill(supabase, userId, {
    symbol,
    assetClass: assetClassOf(symbol),
    side: closingSide,
    qty: closeQty,
    price,
  });
  return optionMark ? { ...fill, priceSource: optionMark.source, priceAsOf: optionMark.asOf } : fill;
}

/**
 * Whether a resting limit entry is marketable against `market`: a buy fills
 * once the market is at or below its price, a sell once it is at or above.
 *
 * Until 2026-10-15 an advised entry was a breakout trigger (a buy-stop above
 * the market), so this read the other way round. Since PLAN.md item 4 every
 * protocol entry is Gann's reaction buy: after a close 3 points past the old
 * level, the order rests at the level plus 1 point and fills when price
 * reacts back to it (W006 pp.20, 46-47), the way a real limit order does and
 * the way the live broker (`lib/brokers/alpaca.ts`) already rests it. Since
 * never-failing rule 9 (2026-10-16) the protocol's own entry goes at the
 * market once a closed bar reacts into the zone (`confirmEntry` in
 * `lib/trade/place-order.ts`), so this reads a limit the person priced
 * themselves, and protocol limits resting from before the change.
 */
export function isTriggered(side: "buy" | "sell", limitPrice: number, market: number): boolean {
  return side === "buy" ? market <= limitPrice : market >= limitPrice;
}

/**
 * Resting paper entries placed before the reaction rule went in were
 * breakout triggers (a buy-stop above the market, a sell-stop below), so they
 * keep that reading until they fill or are cancelled. Read as limits they
 * would fill on the first poll, below the trigger they were placed at. Three
 * such rows were resting in production on 2026-10-15, all from 2026-08-29.
 * The cutover is the merge to production (2026-10-16): no paper entry was
 * placed between the first cutover and the merge (checked read-only).
 */
export const REACTION_LIMIT_CUTOVER = "2026-10-16T20:30:00Z";

/** `isTriggered` for a resting row, honouring `REACTION_LIMIT_CUTOVER`. */
export function isRestingOrderTriggered(
  side: "buy" | "sell",
  limitPrice: number,
  market: number,
  createdAt: string | null | undefined,
): boolean {
  const created = createdAt ? Date.parse(createdAt) : NaN;
  if (Number.isFinite(created) && created < Date.parse(REACTION_LIMIT_CUTOVER)) {
    return side === "buy" ? market >= limitPrice : market <= limitPrice;
  }
  return isTriggered(side, limitPrice, market);
}

/**
 * Fill every resting simulated limit entry the market has now reached, at the
 * live market price (at or better than the limit, which is what a real limit
 * reports when price trades through it between polls). Before that, an order
 * whose planned stop the market has reached is cancelled instead: with a
 * limit entry the market can be at the stop and below the limit at once, and
 * a fill there is not the trade that was planned. Options are skipped:
 * without a live per-contract quote there's nothing to test against, so an
 * option order only ever fills (or doesn't) at placement time — see the
 * option branch in `POST /api/orders`. Covers both plain advised entries
 * (`order_type: "limit"`) and advised entries with protocol stop/target legs
 * attached (`order_type: "bracket"`).
 */
export async function evaluateRestingOrders(
  supabase: Supabase,
  userId: string,
  userEmail?: string | null,
): Promise<{ filled: number; invalidated: number; refused: number; error: string | null }> {
  const { data, error } = await supabase
    .from("orders")
    .select("id, symbol, side, qty, order_type, limit_price, stop_price, take_profit, master_profit, asset_class, created_at, source_plan_id")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("status", "new")
    .in("order_type", ["limit", "bracket"]);
  if (error) return { filled: 0, invalidated: 0, refused: 0, error: error.message };

  let filled = 0;
  let invalidated = 0;
  let refused = 0;
  for (const row of data ?? []) {
    const symbol = String(row.symbol);
    if (isOption(symbol)) continue;
    // Paper keeps live's hours (owner, 2026-12-10): a resting share order
    // fills only in the regular session; a coin trades around the clock.
    if (assetClassOf(symbol) !== "crypto" && equitySession() !== "regular") continue;
    const limitPrice = Number(row.limit_price);
    const side = row.side === "sell" ? "sell" : "buy";
    if (!Number.isFinite(limitPrice)) continue;

    const market = await quotePrice(symbol, assetClassOf(symbol));
    if (market == null) continue;

    // The market has hit the planned stop before the entry filled —
    // the setup is broken. Cancel rather than leave it resting indefinitely;
    // see lib/trade/invalidate-pending.ts.
    // A row with no stop has none: `Number(null)` is 0, which read a resting
    // sell with no stop as already through a stop at zero.
    const stopPrice = row.stop_price == null ? NaN : Number(row.stop_price);
    const invalidatable: InvalidatableOrder = {
      side,
      limit_price: limitPrice,
      stop_price: Number.isFinite(stopPrice) ? stopPrice : null,
    };
    if (isInvalidatedByStop(invalidatable, market)) {
      const reason = invalidationReason(invalidatable, market);
      const { data: claimed } = await ledgerWriter(supabase)
        .from("orders")
        .update({ status: "rejected", reject_reason: reason, updated_at: new Date().toISOString() })
        .eq("id", row.id)
        .eq("user_id", userId)
        .eq("status", "new")
        .select("id")
        .maybeSingle();
      if (!claimed) continue;
      invalidated++;

      // The bell and push carry it whatever the email does (keyNotice.ts,
      // 2026-10-29): an over-budget or refused email must not be the only word.
      await deliverKeyNotice(userId, {
        verdict: "Your trade",
        symbol,
        title: `${symbol}: resting order cancelled`,
        body: `Your resting ${side} order for ${Number(row.qty)} ${symbol} was cancelled. ${reason}`,
        url: PORTFOLIO_PATH,
        tag: `order-cancelled-${row.id}`,
      });

      // Email is opt-in (2026-10-22): only a member who turned it on in Settings.
      if (userEmail && (await emailOptedIn(supabase, userId))) {
        await sendOrderInvalidatedEmail({
          userEmail,
          symbol,
          side,
          qty: Number(row.qty),
          limitPrice,
          stopPrice: invalidatable.stop_price,
          reason,
        }).catch((err) => console.error(`invalidation email failed for ${symbol}:`, err));
      }
      continue;
    }

    if (isRestingOrderTriggered(side, limitPrice, market, row.created_at as string | null)) {
      // A resting bracket carries its protocol levels, and they have to come
      // with the fill: until 2026-10-21 it filled with no stop on the position
      // and no exit plan, so nothing would ever take it out (review finding
      // R-011). The same post-fill check placement makes runs first, so a fill
      // past the plan's own stop or target is refused, not opened unprotected.
      const bracket = row.order_type === "bracket" ? bracketOf(row) : null;
      if (row.order_type === "bracket") {
        const check = bracket ? checkBracket({ side, basePrice: market, stopLoss: bracket.stopLoss, takeProfit: bracket.takeProfit }) : null;
        if (!check?.ok) {
          const reason = `The market reached ${market} before this order filled, past its own stop or target. ${check?.reason ?? "Its levels couldn't be read."} Refresh the setup and resubmit.`;
          const { data: rejected } = await ledgerWriter(supabase)
            .from("orders")
            .update({ status: "rejected", reject_reason: reason, updated_at: new Date().toISOString() })
            .eq("id", row.id)
            .eq("user_id", userId)
            .eq("status", "new")
            .select("id")
            .maybeSingle();
          if (rejected) invalidated++;
          continue;
        }
      }

      // Gann's capital rules are read again on the book as it stands now
      // (review 2026-10-21, #376): five stocks, 30 points of capital a share
      // and a tenth of the unit at risk. The book can have changed since the
      // order was placed, and orders resting from before working entries were
      // counted at placement were never checked against each other. A refused
      // entry is cancelled, never filled. A resting order that only reduces a
      // position is protective and is never refused.
      const { restingEntryRefusal } = await import("@/lib/trade/resting-entry-guard");
      const refusal = await restingEntryRefusal(supabase, userId, {
        symbol,
        side,
        qty: Number(row.qty),
        stop: invalidatable.stop_price,
        price: market,
        automated: row.source_plan_id != null,
      });
      if (refusal) {
        const { data: cancelled } = await ledgerWriter(supabase)
          .from("orders")
          .update({ status: "rejected", reject_reason: refusal.error, updated_at: new Date().toISOString() })
          .eq("id", row.id)
          .eq("user_id", userId)
          .eq("status", "new")
          .select("id")
          .maybeSingle();
        if (cancelled) refused++;
        continue;
      }

      // Claim before executing, same reasoning as the exit manager's tranche
      // claim: a concurrent poll must not fill this same resting order twice.
      const { data: claimed } = await ledgerWriter(supabase)
        .from("orders")
        .update({ status: "filled", filled_qty: row.qty, filled_avg_price: market, updated_at: new Date().toISOString() })
        .eq("id", row.id)
        .eq("user_id", userId)
        .eq("status", "new")
        .select("id")
        .maybeSingle();
      if (!claimed) continue;

      const executed = await executeFill(supabase, userId, {
        symbol,
        assetClass: assetClassOf(symbol),
        side,
        qty: Number(row.qty),
        price: market,
        stopLoss: bracket?.stopLoss ?? null,
        takeProfit: bracket?.takeProfit ?? null,
        masterProfit: bracket?.masterProfit ?? null,
      });
      if (executed.closed) {
        await logPlainClose(supabase, userId, symbol, assetClassOf(symbol), side, executed.closed);
      }
      if (bracket) await attachRestingExitPlan(supabase, userId, String(row.id), symbol, side, Number(row.qty), market, bracket);
      filled++;
    }
  }
  return { filled, invalidated, refused, error: null };
}

/**
 * Every account's resting paper orders, on the scheduled run (review,
 * 2026-10-21). `evaluateRestingOrders` ran only when someone opened the
 * orders page, so a resting entry whose price had come waited, unfilled, for
 * its owner to look: the same shape the exits had before the scheduled run
 * managed them (`manageAllSimulatedExits`). Called with the service-role
 * client by `/api/automation/portfolio-manager/run`; each account is read on
 * its own, as the page reads it.
 */
export async function evaluateAllRestingOrders(
  supabase: Supabase,
): Promise<{ accounts: number; filled: number; invalidated: number; refused: number; errors: string[] }> {
  const out = { accounts: 0, filled: 0, invalidated: 0, refused: 0, errors: [] as string[] };
  const { data, error } = await supabase
    .from("orders")
    .select("user_id")
    .eq("mode", "paper")
    .eq("status", "new")
    .in("order_type", ["limit", "bracket"])
    .limit(1000);
  if (error) {
    out.errors.push(`Could not list resting paper orders: ${error.message}`);
    return out;
  }
  const users = [...new Set(((data ?? []) as { user_id: string }[]).map((r) => r.user_id))];
  for (const userId of users) {
    out.accounts++;
    const email = await accountEmail(supabase, userId);
    const run = await evaluateRestingOrders(supabase, userId, email).catch((err: unknown) => ({
      filled: 0,
      invalidated: 0,
      refused: 0,
      error: err instanceof Error ? err.message : String(err),
    }));
    out.filled += run.filled;
    out.invalidated += run.invalidated;
    out.refused += run.refused;
    if (run.error) out.errors.push(`${userId}: ${run.error}`);
  }
  return out;
}

/** The account's e-mail for the order-invalidated notice; null when it can't be read. */
async function accountEmail(supabase: Supabase, userId: string): Promise<string | null> {
  try {
    const { data } = await supabase.auth.admin.getUserById(userId);
    return data?.user?.email ?? null;
  } catch {
    return null;
  }
}

interface RestingBracket {
  stopLoss: number;
  takeProfit: number;
  masterProfit: number | null;
}

function bracketOf(row: Record<string, unknown>): RestingBracket | null {
  const stopLoss = Number(row.stop_price);
  const takeProfit = Number(row.take_profit);
  if (!(stopLoss > 0) || !(takeProfit > 0)) return null;
  const master = row.master_profit == null ? null : Number(row.master_profit);
  return { stopLoss, takeProfit, masterProfit: master != null && master > 0 ? master : null };
}

/**
 * The staged exit for a resting bracket that just filled, written the way
 * placement writes it for an order that fills at once (`placeSimulatedOrder`).
 */
async function attachRestingExitPlan(
  supabase: Supabase,
  userId: string,
  orderId: string,
  symbol: string,
  side: "buy" | "sell",
  qty: number,
  fillPrice: number,
  levels: RestingBracket,
): Promise<void> {
  const exitPlan = planProtocolExit(qty, {
    stopLoss: levels.stopLoss,
    takeProfit1: levels.takeProfit,
    masterProfit: levels.masterProfit,
  });
  const now = new Date().toISOString();
  const { data: plan, error } = await ledgerWriter(supabase)
    .from("protocol_exits")
    .insert({
      user_id: userId,
      symbol: symbol.toUpperCase(),
      side: side === "buy" ? "long" : "short",
      mode: "paper",
      qty,
      entry_price: fillPrice,
      entry_order_id: orderId,
      stop_loss: levels.stopLoss,
      take_profit_1: levels.takeProfit,
      master_profit: levels.masterProfit,
      scale_out_qty: exitPlan.scaleOutQty,
      master_qty: exitPlan.masterQty,
      runner_qty: exitPlan.runnerQty,
      exits_attached_at: now,
      applied_stop: levels.stopLoss,
      applied_stop_reason: "protocol",
      // The member's exit profile: reductions in steps (paper first).
      ...(exitPlan.runnerQty > 0 && exitPlan.scaleOutQty === 0
        ? await profileColumnsFor(supabase, userId, {
            symbol,
            side: side === "buy" ? "long" : "short",
            entry: fillPrice,
            stop: levels.stopLoss,
            tp1: levels.takeProfit,
            mtp: levels.masterProfit ?? null,
          })
        : {}),
    })
    .select("id")
    .maybeSingle();
  if (error) {
    console.error(`simulator: exit plan for resting ${symbol} order ${orderId} not recorded — ${error.message}`);
    return;
  }
  if (plan?.id) await ledgerWriter(supabase).from("orders").update({ exit_plan_id: plan.id }).eq("id", orderId).eq("user_id", userId);
}
