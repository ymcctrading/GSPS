/**
 * The contract the owner's live account buys (owner, 2026-11-13: "You are to
 * buy options ... I ok'd trades up to 33% of what is currently in the
 * account (up until we've amassed enough money to use [the method])").
 * Read by the momentum pass (`lib/brokers/live-momentum.ts`).
 *
 * The method's option rules (ref: SRC-001 Ch. 19A, `lib/options/gannOptionPlan.ts`)
 * keep their premise: the premium is the whole risk, a call for a rise and a
 * put for a fall. Until the account can afford the method's own contract
 * (30 days, several points out), the owner's budget decides it: the cash
 * above the $18 the account keeps (owner, 2026-12-07), so the contract is the one closest to the money that
 * fits, with the method's 30 days as the tie-break between expirations. The
 * day windows are engineering choices.
 *
 * Pure: the chain is read by the caller.
 */

import { parseOccSymbol } from "@/lib/portfolio/occ";

/**
 * What the live account always keeps (owner, 2026-12-07: "You are NOT
 * LIMITED in the amount you can trade, but this is the only $50 you have, so
 * allowing it to get below $18 is highly unadvisedly"). It replaces the
 * 2026-11-13 third-of-the-account budget. A bought option can lose its whole
 * premium, so a buy may spend only the cash above this: if every contract
 * held went to nothing, the account would still hold it in cash.
 */
export const LIVE_ACCOUNT_RESERVE = 18;

/**
 * Engineering choice (owner, 2026-12-09, after a $35 put was bought on a $64
 * stock whose target was $58): with no usable target, a strike may sit no
 * further out of the money than this fraction of the stock's price.
 */
export const MAX_OTM_FRACTION = 0.1;
/** Engineering choice: no contract that expires inside a week (time decay eats a week's hold). */
export const LIVE_OPTION_MIN_DAYS = 7;
/** Engineering choice: the search reaches a little past the method's 30 days. */
export const LIVE_OPTION_MAX_DAYS = 45;
/** The method's holding term (ref: SRC-001 Ch. 19A, PDF 447): the tie-break between expirations. */
const PREFERRED_DAYS = 30;

const DAY_MS = 86_400_000;

/** What one trade may spend: the cash above `LIVE_ACCOUNT_RESERVE`, within 95% of the cash on hand. Never negative. */
export function liveOptionBudget(equity: number, cash: number): number {
  if (!(equity > 0) || !Number.isFinite(cash)) return 0;
  return Math.max(0, Math.min(0.95 * Math.max(cash, 0), cash - LIVE_ACCOUNT_RESERVE));
}

/** A snapshot as the data feed returns it (only what is read here). */
export interface ChainSnapshot {
  latestQuote?: { ap?: number; bp?: number } | null;
  greeks?: { delta?: number } | null;
}

export interface LiveContractPick {
  symbol: string;
  expiration: string;
  strike: number;
  ask: number;
  qty: number;
  /** The most a contract may cost (per share) and keep the trade within the budget. */
  limitPrice: number;
}

const daysBetween = (fromDay: string, toDay: string) => Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS);

/**
 * The coarse option tick, valid on every class: a nickel under $3, a dime
 * above (penny-pilot classes also take cents, which this never needs).
 */
const coarseTick = (price: number) => (price >= 3 ? 0.1 : 0.05);
const roundDown = (price: number, tick: number) => Number((Math.floor(price / tick + 1e-7) * tick).toFixed(2));

/**
 * The most to bid without passing `price`: on the coarse tick when that still
 * covers the ask, else in cents (only a penny-pilot class quotes off the
 * nickel, so cents are valid there).
 */
export function floorTick(price: number, ask = 0): number {
  const coarse = roundDown(price, coarseTick(price));
  return coarse >= ask && coarse > 0 ? coarse : roundDown(price, 0.01);
}

/** `price` rounded up to the coarse tick (valid on every class). */
export function ceilTick(price: number): number {
  const tick = coarseTick(price);
  return Number((Math.ceil(price / tick - 1e-7) * tick).toFixed(2));
}

/**
 * The contract to buy, or the reason none fits: the right type, inside the
 * day window (7 to 45 by default), quoted both ways, costing no more than the budget; of those, the one
 * closest to the money (largest delta where the feed gives it, else the
 * strike nearest the stock), then the expiration nearest 30 days.
 */
export function chooseLiveContract(
  snaps: Record<string, ChainSnapshot>,
  q: {
    underlying: string;
    type: "call" | "put";
    underlyingPrice: number;
    budget: number;
    today: string;
    minDays?: number;
    maxDays?: number;
    /** The widest bid-ask spread taken, as a fraction of the ask (none when unset). */
    maxSpreadFrac?: number;
    /** Open interest by contract; with `minOpenInterest`, a contract missing from it is not taken. */
    openInterest?: Map<string, number>;
    minOpenInterest?: number;
    /**
     * The smallest delta taken (owner, 2026-12-08: "a good strike price has a
     * delta north of .24"; under it the contract rarely pays). A contract whose
     * delta the feed does not give is not taken when this is set.
     */
    minDelta?: number;
    /**
     * The strike to aim for (the setup's TP1, owner 2026-11-13: buy the call
     * whose strike sits near where the move is expected to reach, cheaper for
     * being out of the money, and sell early on a profit). When it lies on
     * the trade's side of the price, the affordable contract whose strike is
     * nearest it is taken instead of the one closest to the money.
     */
    strikeTarget?: number | null;
    /**
     * The owner's expected-move rule (owner, 2026-12-09; his two accounts
     * only): the strike must lie inside the move the stock's average daily
     * range says it can make before the contract expires, `perDay` x the
     * trading days to expiry from the price. With it, no target is aimed at:
     * the contract closest to the money that fits is taken.
     */
    expectedMove?: { perDay: number };
  },
): LiveContractPick | { reason: string } {
  const budget = q.budget;
  const minDays = q.minDays ?? LIVE_OPTION_MIN_DAYS;
  const maxDays = q.maxDays ?? LIVE_OPTION_MAX_DAYS;
  if (!(budget > 0)) return { reason: "No cash for a contract." };
  type Cand = LiveContractPick & { delta: number | null; days: number };
  const cands: Cand[] = [];
  for (const [symbol, s] of Object.entries(snaps)) {
    const p = parseOccSymbol(symbol);
    if (!p || p.type !== q.type || p.underlying !== q.underlying.toUpperCase()) continue;
    const days = daysBetween(q.today, p.expiration);
    if (days < minDays || days > maxDays) continue;
    const ask = s.latestQuote?.ap;
    const bid = s.latestQuote?.bp;
    if (typeof ask !== "number" || !(ask > 0) || typeof bid !== "number" || !(bid > 0) || !Number.isFinite(ask)) continue;
    if (q.maxSpreadFrac != null && !((ask - bid) / ask <= q.maxSpreadFrac + 1e-9)) continue;
    if (q.minOpenInterest != null && !((q.openInterest?.get(symbol.toUpperCase()) ?? NaN) >= q.minOpenInterest)) continue;
    const cost = ask * 100;
    if (cost > budget) continue;
    const qty = Math.floor(budget / cost + 1e-9);
    if (qty < 1) continue;
    const limitPrice = floorTick(budget / (100 * qty), ask);
    if (!(limitPrice >= ask)) continue;
    const d = s.greeks?.delta;
    if (q.minDelta != null && !(typeof d === "number" && Number.isFinite(d) && Math.abs(d) >= q.minDelta)) continue;
    cands.push({ symbol: symbol.toUpperCase(), expiration: p.expiration, strike: p.strike, ask, qty, limitPrice, delta: typeof d === "number" && Number.isFinite(d) ? Math.abs(d) : null, days });
  }
  if (cands.length === 0) {
    const filters = [q.maxSpreadFrac != null ? `a spread within ${Math.round(q.maxSpreadFrac * 100)}% of the ask` : "", q.minOpenInterest != null ? `open interest of ${q.minOpenInterest} or more` : "", q.minDelta != null ? `a delta of ${q.minDelta} or more` : ""].filter(Boolean);
    return { reason: `No ${q.type} on ${q.underlying} ${minDays} to ${maxDays} days out${filters.length ? ` with ${filters.join(" and ")}` : ""} costs $${budget.toFixed(2)} or less (the cash above the $${LIVE_ACCOUNT_RESERVE} the account keeps).` };
  }
  // Distance out of the money, in the stock's price: negative is in the money.
  const out = (c: Cand) => (q.type === "call" ? c.strike - q.underlyingPrice : q.underlyingPrice - c.strike);
  // Closest to the money: delta nearest a half, else the strike nearest the stock.
  const allDeltas = cands.every((c) => c.delta != null);
  if (q.expectedMove) return pickInsideExpectedMove(cands, q.type, q.underlyingPrice, q.underlying, q.expectedMove.perDay, out);
  const t = q.strikeTarget;
  const aimed = t != null && Number.isFinite(t) && (q.type === "call" ? t > q.underlyingPrice : t < q.underlyingPrice);
  cands.sort((a, b) => {
    const near = aimed ? Math.abs(a.strike - (t as number)) - Math.abs(b.strike - (t as number)) : allDeltas ? Math.abs((a.delta as number) - 0.5) - Math.abs((b.delta as number) - 0.5) : Math.abs(out(a)) - Math.abs(out(b));
    if (Math.abs(near) > 1e-9) return near;
    return Math.abs(a.days - PREFERRED_DAYS) - Math.abs(b.days - PREFERRED_DAYS);
  });
  // The strike must lie within reach of the plan: no further out of the money
  // than the setup's target (a contract that pays only if the stock goes past
  // the target is a lottery ticket, not the trade). With no target on the
  // trade's side of the price, no further than MAX_OTM_FRACTION of the price.
  const reach = aimed ? (t as number) : q.type === "call" ? q.underlyingPrice * (1 + MAX_OTM_FRACTION) : q.underlyingPrice * (1 - MAX_OTM_FRACTION);
  // Callers that name a target (the plan's) get the rule; the legacy momentum buy names none and keeps its choice.
  const within = q.strikeTarget === undefined ? cands : cands.filter((c) => (q.type === "call" ? c.strike <= reach + 1e-9 : c.strike >= reach - 1e-9));
  if (within.length === 0) {
    const nearest = cands.reduce((a, b) => (out(a) <= out(b) ? a : b));
    return {
      reason: `No contract in budget within reach of the plan: a ${q.type} on ${q.underlying} must have a strike ${q.type === "call" ? "at or below" : "at or above"} $${reach.toFixed(2)} (${aimed ? "the first target" : `${Math.round(MAX_OTM_FRACTION * 100)}% from the price`}); the nearest affordable one is $${nearest.strike} (stock $${q.underlyingPrice}).`,
    };
  }
  const { symbol, expiration, strike, ask, qty, limitPrice } = within[0];
  return { symbol, expiration, strike, ask, qty, limitPrice };
}

/** Trading days in `days` calendar days (five in seven). */
export const tradingDaysIn = (days: number) => Math.max(1, Math.round((days * 5) / 7));

/**
 * The expected-move pick: among affordable contracts whose strike lies inside
 * price +/- `perDay` x trading days to its expiry, the one closest to the
 * money, then the expiration nearest 30 days.
 */
function pickInsideExpectedMove<C extends LiveContractPick & { days: number }>(
  cands: C[],
  type: "call" | "put",
  price: number,
  underlying: string,
  perDay: number,
  out: (c: C) => number,
): LiveContractPick | { reason: string } {
  if (!(perDay > 0) || !Number.isFinite(perDay)) return { reason: `No daily range read for ${underlying}, so the expected move is unknown.` };
  const reachOf = (c: C) => perDay * tradingDaysIn(c.days);
  const inside = cands.filter((c) => Math.abs(out(c)) <= reachOf(c) + 1e-9);
  if (inside.length === 0) {
    const nearest = cands.reduce((a, b) => (Math.abs(out(a)) <= Math.abs(out(b)) ? a : b));
    return {
      reason: `No contract in budget inside the expected move: a ${type} on ${underlying} must have a strike within $${reachOf(nearest).toFixed(2)} of $${price} by its expiry; the nearest affordable one is $${nearest.strike}.`,
    };
  }
  inside.sort((a, b) => {
    const near = Math.abs(out(a)) - Math.abs(out(b));
    if (Math.abs(near) > 1e-9) return near;
    return Math.abs(a.days - PREFERRED_DAYS) - Math.abs(b.days - PREFERRED_DAYS);
  });
  const { symbol, expiration, strike, ask, qty, limitPrice } = inside[0];
  return { symbol, expiration, strike, ask, qty, limitPrice };
}

/** The mean true range of the last `n` closed daily bars (null under n + 1 bars). */
export function averageDailyRange(bars: readonly { h: number; l: number; c: number }[], n = 14): number | null {
  if (bars.length < n + 1) return null;
  let sum = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    const { h, l } = bars[i];
    const pc = bars[i - 1].c;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (!Number.isFinite(tr)) return null;
    sum += tr;
  }
  return sum / n;
}
