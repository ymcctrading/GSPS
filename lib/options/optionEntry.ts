/**
 * Which option to buy now, if any, from a list of Execute setups: the approved
 * option rule table's rules 1 to 14, 19 and 22 (2026-12-30), read for the
 * simulated option trader, the broker paper plan and the live plan alike. The
 * rules themselves are `optionTiming.ts` (when) and `optionRules.ts` (which
 * contract); this module reads the bars and the chain they need.
 *
 * Nothing here waits for the stock plan's own pullback: any one timing rule is
 * enough, each read on closed daily bars, and rule 6 buys the close through the
 * level itself.
 *
 * READINGS THE TABLE DOES NOT STATE, labelled as engineering choices:
 *  - a setup whose stop the price has already broken is not bought;
 *  - rule 19's "next month" is a later calendar month than the last buy, and
 *    its "old top is crossed" is a fresh close past a level (rules 6 and 8);
 *  - a price band's chains are all read before any is chosen, a better band
 *    first; one cut off by the deadline is named, and the best of those read is taken.
 */

import { envCreds, listOptionContracts, type AlpacaCreds } from "@/lib/brokers/alpaca";
import { averageDailyRange } from "@/lib/brokers/live-options";
import { fetchDayRanges, fetchOptionSnapshots } from "@/lib/data/alpaca";
import { getMarketDataProvider } from "@/lib/data/provider";
import { readMonthlyMainTrend } from "@/lib/gann/mainTrend";
import { etDateKey } from "@/lib/market/session";
import { OPTION_RULES, buyAgain, chooseOption, crossedLongRange, optionExpiry, optionPriceRank, rankOptionCandidates, type OptionChoice, type OptionQuote } from "@/lib/options/optionRules";
import { optionTypeFor, type OptionSetup } from "@/lib/options/optionSetups";
import { readOptionTiming, type OptionTimingRule, type OptionTimingSignal, type OptionType } from "@/lib/options/optionTiming";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { completedDailyBars } from "@/lib/trade/gann-exit-live";
import type { Bar } from "@/lib/types";

const DAY_MS = 86_400_000;
/** Two years and a month: the longest range rule 12 reads, whatever the weekends. */
const LONG_RANGE_DAYS = 765;
/** Setups read at once (engineering choice, for the data feed's rate limit). */
const AT_ONCE = 4;

/** What the timing rules need of one stock, from closed bars. */
export interface OptionStockRead {
  signals: OptionTimingSignal[];
  mainTrend: "bullish" | "bearish" | null;
  dailyRange: number | null;
}

/** An option already held on a stock, for rule 19. */
export interface HeldForEntry {
  symbol: string;
  underlying: string;
  type: OptionType;
  entryPremium: number;
  /** The option's current bid; NaN when unread, which never buys again. */
  bid: number;
  /** When it was bought (ISO), or null when unknown, which never buys again. */
  boughtAt: string | null;
}

export interface OptionPick {
  setup: OptionSetup;
  type: OptionType;
  /** The timing rules that let it be bought. */
  rules: OptionTimingRule[];
  stockPrice: number;
  choice: OptionChoice;
  /** Rule 19: a further option on a stock already held. */
  again: boolean;
}

export interface OptionEntryDeps {
  stock?: (symbol: string, type: OptionType, now: number) => Promise<OptionStockRead>;
  longRange?: (symbol: string, now: number) => Promise<boolean>;
  prices?: (symbols: string[]) => Promise<Map<string, { price: number }>>;
  chain?: (symbol: string, type: OptionType, price: number, dailyRange: number, now: number) => Promise<OptionQuote[]>;
}

/** The main trend on the months closed before `day`'s month (YYYY-MM-DD). */
export function mainTrendOn(monthly: readonly Bar[], day: string): "bullish" | "bearish" | null {
  return readMonthlyMainTrend(monthly.filter((b) => b.t.slice(0, 7) < day.slice(0, 7)));
}

export async function readOptionStock(symbol: string, type: OptionType, now: number): Promise<OptionStockRead> {
  const { bars, monthly } = await completedDailyBars(symbol, new Date(now));
  const mainTrend = mainTrendOn(monthly, etDateKey(new Date(now)));
  return { signals: readOptionTiming(bars, type, mainTrend), mainTrend, dailyRange: averageDailyRange(bars) };
}

async function readLongRange(symbol: string, now: number): Promise<boolean> {
  const bars = await getMarketDataProvider().fetchBars(symbol, "1Day", new Date(now - LONG_RANGE_DAYS * DAY_MS), null, "us_equity");
  const today = etDateKey(new Date(now));
  const closed = bars.filter((b) => b.t.slice(0, 10) < today);
  return closed.length > 0 && crossedLongRange(closed);
}

/**
 * The listed contracts of rule 2's expiry on the trade's side, with their
 * quotes. A contract without a quote is kept at a zero bid, so the first
 * *listed* expiry is the one read, and `chooseOption` passes it over.
 */
export async function readOptionChain(creds: AlpacaCreds, symbol: string, type: OptionType, price: number, dailyRange: number, now: number): Promise<OptionQuote[]> {
  const today = etDateKey(new Date(now));
  const last = new Date(Date.parse(`${today}T12:00:00Z`) + OPTION_RULES.maxDays * DAY_MS).toISOString().slice(0, 10);
  // The farthest strike the expected move can reach by the last expiry, so nothing it allows is left out.
  const pct = Math.min(0.95, (dailyRange * Math.ceil((OPTION_RULES.maxDays * 5) / 7)) / price);
  const listed = (await listOptionContracts(creds, { underlying: symbol, type, price, pct, expirationBefore: last })).filter((c) => {
    const p = parseOccSymbol(c.symbol);
    return p !== null && p.type === type && p.underlying === symbol;
  });
  const expiration = optionExpiry(listed.map((c) => c.expiration_date), today);
  if (!expiration) return [];
  const first = listed.filter((c) => c.expiration_date === expiration);
  const snaps = await fetchOptionSnapshots({ symbols: first.map((c) => c.symbol) });
  return first.map((c) => {
    const q = snaps[c.symbol.toUpperCase()]?.latestQuote;
    const oi = Number(c.open_interest);
    return { symbol: c.symbol.toUpperCase(), type, expiration, strike: Number(c.strike_price), bid: Number(q?.bp ?? 0), ask: Number(q?.ap ?? 0), openInterest: Number.isFinite(oi) ? oi : 0 };
  });
}

/** Runs `read` over `list`, a few at once, stopping at the deadline. An unread item is null. */
async function inTurn<T, R>(list: readonly T[], deadline: number, read: (x: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = [];
  for (let i = 0; i < list.length; i += AT_ONCE) {
    const part = list.slice(i, i + AT_ONCE);
    out.push(...(Date.now() > deadline ? part.map(() => null) : await Promise.all(part.map(read))));
  }
  return out;
}

interface Candidate {
  setup: OptionSetup;
  type: OptionType;
  price: number;
  priceRank: number;
  read: OptionStockRead;
  again: boolean;
}

/**
 * The best option to buy now, or why there is none. `taken` are setups already
 * bought; a stock already held is bought again only under rule 19.
 */
export async function pickOptionToBuy(
  setups: readonly OptionSetup[],
  q: { creds?: AlpacaCreds | null; budget: number; now: number; deadline: number; taken: ReadonlySet<string>; held: readonly HeldForEntry[] },
  deps: OptionEntryDeps = {},
): Promise<{ pick: OptionPick | null; reasons: string[] }> {
  const reasons: string[] = [];
  const none = (why: string) => ({ pick: null, reasons: [...reasons, why] });
  const buyable = setups.filter((s) => !s.noBuy);
  if (buyable.length === 0) return none("No Execute setup to buy on.");
  if (!(q.budget > 0)) return none("No room in the account for an option.");

  const heldOn = (symbol: string) => q.held.filter((h) => h.underlying === symbol);
  const open = buyable.filter((s) => {
    const held = heldOn(s.symbol);
    if (held.length === 0) {
      if (!q.taken.has(s.id)) return true;
      reasons.push(`${s.symbol}: this setup was already bought once.`);
      return false;
    }
    const type = optionTypeFor(s.side);
    const latest = held.map((h) => h.boughtAt).reduce<string | null>((a, b) => (a === null || b === null ? null : a > b ? a : b), held[0].boughtAt);
    const nextMonth = latest !== null && etDateKey(new Date(q.now)).slice(0, 7) > etDateKey(new Date(latest)).slice(0, 7);
    if (held.every((h) => h.type === type) && nextMonth) return true;
    reasons.push(`${s.symbol}: an option on it is already held.`);
    return false;
  });
  if (open.length === 0) return { pick: null, reasons };

  const prices = await (deps.prices ?? fetchDayRanges)(open.map((s) => s.symbol));
  const readStock = deps.stock ?? readOptionStock;
  const candidates = (
    await inTurn(open, q.deadline, async (s): Promise<Candidate | string> => {
      const type = optionTypeFor(s.side);
      const price = Number(prices.get(s.symbol)?.price ?? NaN);
      if (!(price > 0)) return `${s.symbol}: no price.`;
      if (s.side === "long" ? price <= s.stop : price >= s.stop) return `${s.symbol}: the price is already past the setup's stop.`;
      try {
        const long = price < OPTION_RULES.lowPrice && type === "call" ? await (deps.longRange ?? readLongRange)(s.symbol, q.now) : false;
        const priceRank = optionPriceRank(price, type, long);
        if (priceRank === null) return `${s.symbol}: under $${OPTION_RULES.lowPrice} without a crossed range of ${OPTION_RULES.severalYears} years.`;
        const read = await readStock(s.symbol, type, q.now);
        if (read.signals.length === 0) return `${s.symbol}: no buy signal on the daily chart.`;
        const held = heldOn(s.symbol);
        if (held.length > 0) {
          const crossed = read.signals.some((x) => x.rule === "old_level_crossed" || x.rule === "months_at_level");
          // "If the first option has a profit": every one held must be ahead.
          if (!held.every((h) => buyAgain({ entryPremium: h.entryPremium, bid: h.bid, type, mainTrend: read.mainTrend, oldLevelCrossed: crossed }))) {
            return `${s.symbol}: an option on it is already held, and the conditions to buy again are not met.`;
          }
        }
        return { setup: s, type, price, priceRank, read, again: held.length > 0 };
      } catch (err) {
        return `${s.symbol}: ${err instanceof Error ? err.message : String(err)}`;
      }
    })
  ).flatMap((c, i) => {
    if (c !== null && typeof c !== "string") return [c];
    reasons.push(c ?? `${open[i].symbol}: not read in time.`);
    return [];
  });

  const creds = q.creds === undefined ? envCreds("paper") : q.creds;
  const readChain =
    deps.chain ??
    (async (symbol: string, type: OptionType, price: number, dailyRange: number, now: number) => {
      if (!creds) throw new Error("the option chain needs broker keys, which are not set here.");
      return readOptionChain(creds, symbol, type, price, dailyRange, now);
    });
  const today = etDateKey(new Date(q.now));
  for (const band of [...new Set(candidates.map((c) => c.priceRank))].sort((a, b) => a - b)) {
    const inBand = candidates.filter((c) => c.priceRank === band);
    const picked = (
      await inTurn(inBand, q.deadline, async (c): Promise<(Candidate & { choice: OptionChoice }) | string> => {
        const { setup, type, price, read } = c;
        try {
          if (read.dailyRange == null || !(read.dailyRange > 0)) return `${setup.symbol}: the stock's daily range could not be read.`;
          const chain = await readChain(setup.symbol, type, price, read.dailyRange, q.now);
          const choice = chooseOption(chain, { type, price, target: setup.target, dailyRange: read.dailyRange, budget: q.budget, today });
          if ("reason" in choice) return `${setup.symbol}: ${choice.reason}`;
          if (heldOn(setup.symbol).some((h) => h.symbol === choice.symbol)) return `${setup.symbol}: the contract it would buy is already held.`;
          return { ...c, choice };
        } catch (err) {
          return `${setup.symbol}: ${err instanceof Error ? err.message : String(err)}`;
        }
      })
    ).flatMap((c, i) => {
      if (c !== null && typeof c !== "string") return [c];
      reasons.push(c ?? `${inBand[i].setup.symbol}: chain not read in time.`);
      return [];
    });
    const best = rankOptionCandidates(picked)[0];
    if (best) return { pick: { setup: best.setup, type: best.type, rules: best.read.signals.map((s) => s.rule), stockPrice: best.price, choice: best.choice, again: best.again }, reasons };
  }
  return { pick: null, reasons };
}

/** Plain words for a timing rule, for the owner's own record. */
export const TIMING_WORDS: Record<OptionTimingRule, string> = {
  repeated_level: "a second or third test of a level",
  old_level_crossed: "a close through an old level",
  third_turn: "a third turn at a level",
  months_at_level: "a close out of a range of two months or more",
  pullback_to_level: "a pullback to an old level that held",
  reaction_in_trend: "a reaction in the main trend",
  half_giveback: "a 40 to 50% give-back of the last move",
};
