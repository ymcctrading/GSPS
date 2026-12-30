/**
 * The raised stop: an auto-trader stock buy that is far enough ahead keeps half of its best
 * gain (owner, 2026-12-28: "the autotrader should stop the trade in profit by
 * moving up the stop loss before “fading back to a small gain” should even be
 * allowed to happen."). Paper only until the owner gives a separate yes, and
 * the auto-trader's trades only (owner, 2026-12-29: "I meant only the auto
 * trader."): the exit manager reads whose trade it is (`autoTraderTrades`,
 * `lib/trade/exit-manager-sim.ts`). A trade placed by hand keeps today's stop,
 * unless its owner had switched on their own raised stop when it was filled
 * (owner, 2026-12-29; `lib/trade/raised-stop-setting.ts`). Every stock buy
 * stores the tier's start, so that alone never means a member chose it: only
 * `StoredProfitLock.own` does (`lockInForce`).
 * -----------------------------------------------------------------------------
 * The approved rule table, row by row:
 *   - Starts once the best price since the fill is above the fill by the
 *     tier's share of the 14-session average true range (owner: "1/4 for
 *     novice and pro, and 1/2 for expert and wall st";
 *     `lib/entitlements/policy.ts#profitLockStart`). Tier and range are read
 *     once, for the fill, and stay for that trade (`StoredProfitLock`).
 *   - Stop = the fill plus half of the gain to the best price (a member's own
 *     setting may keep 1/4 or 3/4 instead).
 *   - It only rises, and the tighter of it and today's rules is used.
 *   - Never less than $0.04 a share above the fill.
 *   - Until the trade closes. Partial sales, TP1 and the MTP are unchanged.
 * Stock buys only: no shorts, coins or option contracts.
 *
 * The live account copies the simulator's stop (`lib/brokers/paper-mirror.ts`),
 * so the stop today's rules would hold is kept beside it
 * (`protocol_exits.stop_without_lock`), and the live copy reads that one.
 *
 * The replay walks the same function (`ReplayOptions.profitLock`).
 *
 * Basis: ref: SRC-005 ch. II (raise the stop once a profit shows);
 * half the gain is this project's reading of the halfway point, and $0.04 is
 * an engineering figure for costs. No periodicity claim. Rhythm and Polarity.
 * The result is not measured yet.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";
import { atr } from "@/lib/analysis/pivots";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { getEntitlementPolicy } from "@/lib/entitlements/policy";
import { etDateKey } from "@/lib/market/session";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { TIER_ORDER, type PlatformTier } from "@/lib/tiers";
import { readGannRulePrefs } from "@/lib/trade/away-notice";
import { raisedStopAt, readRaisedStopNumbers, type RaisedStopNumbers } from "@/lib/trade/raised-stop-setting";

/** Share of the best gain the stop keeps, unless a member's own setting says otherwise. */
export const PROFIT_LOCK_KEEP = 0.5;
/** The least the stop sits above the fill, a share: a normal fill is then a net profit. */
export const PROFIT_LOCK_MIN_ABOVE_FILL = 0.04;
/** Sessions in the average true range. */
export const PROFIT_LOCK_ATR_SESSIONS = 14;

/** What a trade carries from its fill (`protocol_exits.profit_lock`). */
export interface StoredProfitLock {
  /** The tier's share of the average true range the trade must be ahead by. */
  start: number;
  /** The 14-session average true range before the fill's session, in dollars. */
  atr: number;
  /** Share of the best gain kept; `PROFIT_LOCK_KEEP` when absent. Set by `lockInForce`, never stored. */
  keep?: number;
  /** The member's own numbers, stored only when they had them switched on at the fill. Used only on a trade placed by hand. */
  own?: RaisedStopNumbers;
  /**
   * Set only on a trade whose raised stop was first worked out after price had
   * already come back through it (one open before the rule began): prices
   * before this time (ISO) don't raise it, so a stop that was never in force
   * can't sell the trade.
   */
  since?: string;
  /** Set when the raised stop closed the trade; `stop_without_lock` then keeps today's stop as it stood. */
  closed?: true;
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** The stored column, validated; null for anything unusable. */
export function readStoredProfitLock(raw: unknown): StoredProfitLock | null {
  if (raw == null || typeof raw !== "object") return null;
  const { start, atr: range, since, own: ownRaw } = raw as Record<string, unknown>;
  if (!positive(start) || !positive(range)) return null;
  const own = readRaisedStopNumbers(ownRaw);
  return {
    start,
    atr: range,
    ...(own ? { own } : {}),
    ...(typeof since === "string" && Number.isFinite(Date.parse(since)) ? { since } : {}),
  };
}

/**
 * The lock a trade runs on: the auto-trader's keeps the tier's start and half
 * the gain; one placed by hand runs on its owner's numbers, or on none.
 */
export function lockInForce(stored: StoredProfitLock | null, autoTrader: boolean): StoredProfitLock | null {
  if (!stored) return null;
  const { own, ...tier } = stored;
  if (autoTrader) return tier;
  return own ? { ...tier, start: own.start, keep: own.keep } : null;
}

/** Whether the rule covers this trade: a stock bought, not a short, a coin or an option contract. */
export function profitLockApplies(symbol: string, side: "long" | "short"): boolean {
  return side === "long" && !isCryptoSymbol(symbol) && parseOccSymbol(symbol) === null;
}

/**
 * The stop that keeps its share of the best gain, or null while the trade is not
 * far enough ahead. To the cent: the share rounds down, the least gain rounds
 * up, so rounding never takes it under $0.04.
 */
export function profitLockStop(input: { entry: number; best: number | null; lock: StoredProfitLock | null }): number | null {
  const { entry, best, lock } = input;
  if (!lock || !positive(entry) || !positive(best)) return null;
  if (best - entry < lock.start * lock.atr - 1e-9) return null;
  const share = Math.floor((entry + (lock.keep ?? PROFIT_LOCK_KEEP) * (best - entry)) * 100 + 1e-6) / 100;
  const least = Math.ceil((entry + PROFIT_LOCK_MIN_ABOVE_FILL) * 100 - 1e-6) / 100;
  const stop = Math.max(share, least);
  // A gain too small to hold the least stop under the best price sets none.
  return stop < best ? stop : null;
}

/** The two starts the owner approved for the auto-trader's record and the replay; nothing else is measured without his yes. */
export const PROFIT_LOCK_STARTS = [0.25, 0.5] as const;
export type ProfitLockStart = (typeof PROFIT_LOCK_STARTS)[number];

/** The lock a replayed fill carries: as a paper fill's, at the start the run asks for. Null when the rule doesn't cover it. */
export function replayProfitLock(symbol: string, long: boolean, start: ProfitLockStart | undefined, daily: readonly Bar[], filledAt: string): StoredProfitLock | null {
  if (start === undefined || !profitLockApplies(symbol, long ? "long" : "short")) return null;
  const range = profitLockAtr(daily, filledAt.slice(0, 10));
  return range == null ? null : { start, atr: range };
}

/**
 * Where a candle fills the raised stop, for the replay's walks: at the stop, or
 * at the open when the candle opens through it. Null when it isn't reached, or
 * when the candle opens through the other rules' own stop too: that stop
 * answers then, as on paper.
 */
export function raisedStopFill(bar: Pick<Bar, "o" | "l">, raised: number | null, ownStop: number): number | null {
  if (raised == null || raised <= ownStop || bar.l > raised) return null;
  const fill = Math.min(raised, bar.o);
  return fill > ownStop ? fill : null;
}

/** The raised stop after a candle: the higher of the one in force and what the best price now earns. */
export function raiseStop(current: number | null, input: Parameters<typeof profitLockStop>[0]): number | null {
  const next = profitLockStop(input);
  return next != null && (current == null || next > current) ? next : current;
}

/** The average true range of the 14 sessions completed before `filledOn` (YYYY-MM-DD); null when they can't be read. */
export function profitLockAtr(daily: readonly Bar[], filledOn: string): number | null {
  // One more session than the range reads, for the first one's prior close.
  const prior = daily.filter((b) => b.t.slice(0, 10) < filledOn).slice(-(PROFIT_LOCK_ATR_SESSIONS + 1));
  if (prior.length <= PROFIT_LOCK_ATR_SESSIONS) return null;
  const range = atr(prior, PROFIT_LOCK_ATR_SESSIONS);
  return positive(range) ? range : null;
}

/** The member's tier; throws when it can't be read, so a failed read never picks the wrong start. */
async function readTier(supabase: SupabaseClient, userId: string): Promise<PlatformTier> {
  const { data, error } = await supabase.from("profiles").select("tier").eq("id", userId).maybeSingle();
  const tier = (data as { tier?: PlatformTier } | null)?.tier;
  if (error || !tier || !TIER_ORDER.includes(tier)) throw new Error("tier unread");
  return tier;
}

/** The member's own numbers as they stood at `at`, null when switched off; throws when they can't be read. */
async function readOwn(supabase: SupabaseClient, userId: string, at: Date): Promise<RaisedStopNumbers | null> {
  const prefs = await readGannRulePrefs(supabase, userId);
  if (!prefs) throw new Error("settings unread");
  return raisedStopAt(prefs.raisedStopHistory, at.toISOString());
}

/**
 * The lock a paper trade carries from its fill, or null (not a stock buy, or
 * the tier, the member's setting or the bars can't be read: the exit manager
 * tries again next pass). `filledAt` is when the shares were bought.
 */
export async function profitLockFor(
  supabase: SupabaseClient,
  userId: string,
  input: { symbol: string; side: "long" | "short"; filledAt: Date },
  deps: { tier?: typeof readTier; own?: typeof readOwn; bars?: (symbol: string, now: Date) => Promise<{ bars: Bar[] }> } = {},
): Promise<StoredProfitLock | null> {
  if (!profitLockApplies(input.symbol, input.side)) return null;
  try {
    const read = deps.bars ?? (await import("@/lib/trade/gann-exit-live")).completedDailyBars;
    const [tier, own, { bars }] = await Promise.all([
      (deps.tier ?? readTier)(supabase, userId),
      (deps.own ?? readOwn)(supabase, userId, input.filledAt),
      read(input.symbol, new Date()),
    ]);
    const range = profitLockAtr(bars, etDateKey(input.filledAt));
    return range == null ? null : { start: getEntitlementPolicy(tier).profitLockStart, atr: range, ...(own ? { own } : {}) };
  } catch {
    return null;
  }
}
