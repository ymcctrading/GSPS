/**
 * The contract for an option trade on `underlying`: the right type, 7 to 45
 * days out (or today's expiration for a same-day contract), open interest of
 * 100 or more, a spread within 20% of the ask (tighter on request), the strike
 * nearest the setup's TP1 where it lies on the trade's side, affordable at
 * `budget`. One chooser (`chooseLiveContract`) for the owner's test trades and
 * the automated trader's options, so both pick the same way.
 */

import { envCreds, listOptionContracts } from "@/lib/brokers/alpaca";
import { fetchOptionSnapshots } from "@/lib/data/alpaca";
import { chooseLiveContract, type ChainSnapshot, type LiveContractPick } from "@/lib/brokers/live-options";
import { OPTION_PLAN } from "@/lib/brokers/option-plan";
import { GANN_OPTION_DAYS, gannOptionStrike } from "@/lib/options/gannOptionPlan";

/** Engineering choice: Gann's 30-day contract is searched up to this far out (the next monthly listing). */
export const GANN_OPTION_MAX_DAYS = 60;

export interface PickedContract {
  pick: LiveContractPick;
  delta: number | null;
}

export async function pickOptionContract(q: {
  underlying: string;
  type: "call" | "put";
  price: number;
  tp1: number | null;
  budget: number;
  now?: Date;
  /** Today's expiration only (a same-day contract on a highly liquid fund). */
  sameDay?: boolean;
  /** The widest bid-ask spread taken, as a fraction of the ask. Default `OPTION_PLAN.maxSpreadFrac`. */
  maxSpreadFrac?: number;
  /** The smallest open interest taken. Default `OPTION_PLAN.minOpenInterest`. */
  minOpenInterest?: number;
  /**
   * The smallest delta taken. Unset by default (owner, 2026-12-08: a high delta
   * sits at or in the money, which is not affordable on a small account).
   */
  minDelta?: number;
  /**
   * Gann's own contract (ref: SRC-001 Ch. 19A): about 30 days out ("good 30
   * days", PDF 447) and a strike several points away, read as 3 points out
   * of the money (`gannOptionStrike`), never further. Owner, 2026-12-09: the
   * rule for Novice and Pro, tested on paper first.
   */
  rule?: "gann30";
}): Promise<PickedContract | { reason: string }> {
  const creds = envCreds("paper");
  if (!creds) return { reason: "Options need the paper broker keys, which are not set here." };
  const now = q.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const gann = q.rule === "gann30" && !q.sameDay;
  const minDays = q.sameDay ? 0 : gann ? GANN_OPTION_DAYS : OPTION_PLAN.minDays;
  const maxDays = q.sameDay ? 0 : gann ? GANN_OPTION_MAX_DAYS : OPTION_PLAN.maxDays;
  const last = new Date(now.getTime() + maxDays * 86_400_000).toISOString().slice(0, 10);
  let contracts;
  try {
    contracts = await listOptionContracts(creds, { underlying: q.underlying, price: q.price, pct: q.sameDay ? 0.05 : 0.15, type: q.type, expirationBefore: q.sameDay ? today : last });
  } catch (e) {
    return { reason: e instanceof Error ? e.message : String(e) };
  }
  const symbols = contracts.map((c) => c.symbol).slice(0, 300);
  if (symbols.length === 0) return { reason: `no listed ${q.type}s near the price` };
  const snaps: Record<string, ChainSnapshot> = {};
  for (let i = 0; i < symbols.length; i += 100) Object.assign(snaps, await fetchOptionSnapshots({ symbols: symbols.slice(i, i + 100) }));
  const openInterest = new Map<string, number>();
  for (const c of contracts) {
    const n = Number(c.open_interest);
    if (Number.isFinite(n)) openInterest.set(c.symbol.toUpperCase(), n);
  }
  const pick = chooseLiveContract(snaps, {
    underlying: q.underlying,
    type: q.type,
    underlyingPrice: q.price,
    budget: q.budget,
    today,
    minDays,
    maxDays,
    maxSpreadFrac: q.maxSpreadFrac ?? OPTION_PLAN.maxSpreadFrac,
    openInterest,
    minOpenInterest: q.minOpenInterest ?? OPTION_PLAN.minOpenInterest,
    ...(q.minDelta != null ? { minDelta: q.minDelta } : {}),
    strikeTarget: gann ? gannOptionStrike(q.price, q.type) : q.tp1,
  });
  if ("reason" in pick) return pick;
  return { pick, delta: snaps[pick.symbol]?.greeks?.delta ?? null };
}
