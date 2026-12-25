/**
 * How many positions a Novice or Pro auto-trader may hold at once, with no
 * shorts and no adds (owner-approved plan, build 4: "Novice auto-traders hold
 * 1 position at a time and Pro up to 2. Neither shorts nor adds to a position.
 * People get a warning, not a block").
 *
 * A position is one open symbol on the paper account, whoever opened it, as
 * the loss lock counts every close (`autoEntryHold.ts`). An entry still
 * resting counts before it fills, or two could each pass alone. At a resting
 * entry's own fill only the open positions count, or two could refuse each
 * other for ever.
 *
 * Asked before each order, so a pass that places several counts its own:
 * the tier accounts' trader (`lib/demo/auto-trade.ts`), member automations and
 * the Portfolio Manager, which places through them (`lib/automation/service.ts`),
 * automated adds (`pyramid-adds.ts`), and an automated order resting at its
 * fill (`lib/trade/resting-entry-guard.ts`). The strategy registry refuses
 * shorts and adds to every tier today; this refusal stays for Novice and Pro
 * if they are ever approved above them. Exits, stops and closes never ask.
 *
 * Intentional exceptions: Expert and Wall Street, which keep the five-stock
 * rule placement already applies (`gannCapital.ts`); the owner's private
 * option trader and the broker-held paper tests, which run under their own
 * rules and are no tier's auto-trader; an auto-trader's live orders, since no
 * strategy may trade live (`strategyRegistry.ts`); and the replay, which holds no account.
 * A person's own order, paper or live, Guided Mode's included, is warned
 * (`ownEntryPositionWarning`); a person's short already is
 * (`lib/trade/short-study.ts`).
 *
 * Basis: 1. The method spreads risk over several stocks (never-failing rule 8,
 * ref: SRC-005 pp.15-16); one and two are the owner's approved adaptation for
 * small accounts, and no edge is claimed. 2. Cycles: no periodicity claim.
 * 3. Polarity, the trade taken and the trade refused, and Cause and Effect:
 * the risk already on is what refuses the next trade.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getOpenOrdersNested, getPositions } from "@/lib/brokers/alpaca";
import { readLiveAlpacaConnection } from "@/lib/brokers/live-creds";
import { listWorkingPaperEntries, type SimPosition } from "@/lib/brokers/simulator";
import type { Limit } from "@/lib/entitlements/policy";
import { TIER_ORDER, type PlatformTier } from "@/lib/tiers";
import { isProtectiveOrder } from "@/lib/trade/kill-switch";
import { workingLiveEntries } from "@/lib/trade/live-working-entries";

/** Positions held at once. A tier with a number also takes no shorts and no adds. */
export const AUTO_MAX_POSITIONS: Record<PlatformTier, Limit> = {
  PRACTICE: 1,
  STANDARD: 2,
  INVESTOR_MODE: "unlimited",
  SYSTEM_MASTERY: "unlimited",
};

const TIER_NAME: Record<PlatformTier, string> = {
  PRACTICE: "Novice",
  STANDARD: "Pro",
  INVESTOR_MODE: "Expert",
  SYSTEM_MASTERY: "Wall Street",
};

const positions = (n: number) => `${n} position${n === 1 ? "" : "s"}`;

interface Book {
  open: { symbol: string; side: "long" | "short"; qty: number }[];
  /** Every symbol open or resting. */
  symbols: Set<string>;
}

/** The account's tier, or null when it can't be read (`getUserTier` would answer Novice). */
async function readTier(supabase: SupabaseClient, userId: string): Promise<PlatformTier | null> {
  const { data, error } = await supabase.from("profiles").select("tier").eq("id", userId).maybeSingle();
  const tier = (data as { tier?: PlatformTier } | null)?.tier;
  return !error && tier && TIER_ORDER.includes(tier) ? tier : null;
}

/** The paper book, or null when it can't be read (`listOpenPositions` would answer an empty one). */
async function readBook(supabase: SupabaseClient, userId: string, resting: boolean): Promise<Book | null> {
  const { data, error } = await supabase
    .from("positions")
    .select("symbol, side, qty")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("closed", false);
  if (error || !data) return null;
  const open = (data as Record<string, unknown>[]).map((p) => ({
    symbol: String(p.symbol).toUpperCase(),
    side: p.side === "short" ? ("short" as const) : ("long" as const),
    qty: Number(p.qty),
  }));
  const symbols = new Set(open.map((p) => p.symbol));
  if (resting) {
    const working = await listWorkingPaperEntries(supabase, userId, open as SimPosition[]);
    if (!working) return null;
    for (const w of working) symbols.add(w.symbol);
  }
  return { open, symbols };
}

/** The live book, from the broker, as placement reads it; null with no live account. */
async function readLiveBook(supabase: SupabaseClient, userId: string): Promise<Book | null> {
  const connection = await readLiveAlpacaConnection(supabase, userId);
  if (!connection) return null;
  const [positions, orders] = await Promise.all([getPositions(connection.creds), getOpenOrdersNested(connection.creds)]);
  const open = positions.map((p) => ({
    symbol: p.symbol.toUpperCase().replace("/", ""),
    side: p.side === "short" || Number(p.qty) < 0 ? ("short" as const) : ("long" as const),
    qty: Math.abs(Number(p.qty)),
  }));
  // Only the symbols are read here, so an order with no price needs no quote.
  const working = (await workingLiveEntries(orders, positions, async () => 1)) ?? [];
  return { open, symbols: new Set([...open.map((p) => p.symbol), ...working.map((w) => w.symbol)]) };
}

const UNREADABLE = "The account's open positions could not be read, so no new entry is placed.";

/**
 * Why this account's auto-trader may not open this trade, or null. With no
 * `entry`, only whether the account is already full. Fails closed.
 */
export async function autoPositionRefusal(
  supabase: SupabaseClient,
  userId: string,
  entry: { symbol: string; side: "buy" | "sell"; atFill?: boolean } | null,
): Promise<string | null> {
  const tier = await readTier(supabase, userId).catch(() => null);
  if (!tier) return UNREADABLE;
  const max = AUTO_MAX_POSITIONS[tier];
  if (max === "unlimited") return null;
  const who = `Automated trading on ${TIER_NAME[tier]}`;
  if (entry?.side === "sell") return `${who} takes no short sales.`;

  const book = await readBook(supabase, userId, entry?.atFill !== true).catch(() => null);
  if (!book) return UNREADABLE;
  const symbol = entry?.symbol.toUpperCase();
  if (symbol && book.symbols.has(symbol)) return `${who} doesn't add to a position, and ${symbol} is already held or waiting to fill.`;
  if (book.symbols.size >= max) return `${who} holds up to ${positions(max)} at a time, and ${book.symbols.size} ${book.symbols.size === 1 ? "is" : "are"} open or waiting to fill.`;
  return null;
}

/**
 * The warning for a Novice or Pro member's own order, paper or live, that goes
 * past the same limits. Read before the order is placed. Null for a close or
 * anything unreadable: a warning never stands in an order's way.
 */
export async function ownEntryPositionWarning(
  supabase: SupabaseClient,
  userId: string,
  order: { symbol: string; side: "buy" | "sell"; qty: number; mode: "paper" | "live" },
): Promise<string | null> {
  try {
    const tier = await readTier(supabase, userId);
    const max = tier ? AUTO_MAX_POSITIONS[tier] : "unlimited";
    if (!tier || max === "unlimited") return null;
    const book = order.mode === "live" ? await readLiveBook(supabase, userId) : await readBook(supabase, userId, true);
    if (!book) return null;
    // The broker lists a crypto position as BTCUSD; the paper book keeps the slash.
    const symbol = order.mode === "live" ? order.symbol.toUpperCase().replace("/", "") : order.symbol.toUpperCase();
    const held = book.open.find((p) => p.symbol === symbol);
    if (isProtectiveOrder(held?.side ?? null, order.side, order.qty, held?.qty ?? 0)) return null;
    if (book.symbols.has(symbol)) {
      return `Warning: this adds to ${symbol}, which you already hold or have an order waiting for, so more is at risk on one stock. Your own orders still go through.`;
    }
    if (book.symbols.size < max) return null;
    return `Warning: with this order you have ${positions(book.symbols.size + 1)} open or waiting to fill. The guide for a ${TIER_NAME[tier]} account is up to ${max} at a time. Your own orders still go through.`;
  } catch {
    return null;
  }
}
