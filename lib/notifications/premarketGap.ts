/**
 * GSPS — the premarket gap notice: before the open, each standing equity plan
 * whose entry (or stop) the premarket price has already traded through
 * (owner, 2026-12-07: "compare the latest premarket price with each open
 * plan's entry, and send a push and bell notice when price is through the
 * trigger"; free roadmap item 4).
 *
 * The pre-open line notice (`preOpenLines.ts`) reads the prior close and says
 * which lines it left within reach. It cannot see a gap: a stock that closed
 * $2 under its buy line and trades $1 over it at 8:00 AM was never "within
 * reach" of anything at the close, and the member learned of it only after
 * the open. This notice reads the premarket price itself.
 *
 * What it claims, and only that (Cause and Effect): the premarket price stood
 * through the plan's entry (or its stop) as of a stated time. It never says
 * "buy", "now" or "filled". The plan's entry still waits for its confirmation
 * on closed bars after the open (`lib/trade/place-order.ts`), and a gap is
 * read as the method reads one (ref: SRC-007): an opening gap in new territory can be the
 * culmination of the move, and a filled gap reverses the minor trend only
 * (ref: SRC-007 pp. 319-325, built in `lib/gann/extremeRules.ts`). So the
 * notice tells the member to look before the open, not to chase. A gap
 * through the stop is protective: the plan is broken before it began.
 *
 * Price: the close of the newest premarket bar usable at the run's clock
 * under the feed's contract (`availableBars`, `lib/data/timeliness.ts`), never
 * a trade the delay has not yet released, and never yesterday's after-hours
 * print (bars from 4:00 AM New York time on the run's own day only).
 *
 * Runs inside the existing premarket runs (7:30 AM premarket scan, the 8:06 AM
 * intraday run, the 8:50 AM pre-open lines run; their UTC times shift an hour
 * with daylight time), only from 7:30 to the 9:30 open on a trading day.
 * Deduplicated once a New York day per member, symbol, side and kind, so three
 * runs in a morning send each notice once. Push and the bell only, never email.
 *
 * Mandate: 1. The method as above; the plan's entry and stop are the method's, and
 * the point measure is `pricePoint`. Nothing new is decided. 2. No
 * periodicity claim (the cycle standard, SRC-032, N/A); the window is the premarket session's own,
 * anchored to the clock. 3. Design principles: Cause and Effect (the notice claims the
 * cause it saw, the gap, not its effect), Rhythm (rides the morning's
 * returning runs, no stored counter), Polarity (every rule has its short
 * mirror). Law of Creation: the night's plan ⊗ the morning's premarket price
 * gives a third neither holds alone, a timely "price is already past your
 * trigger"; the plan alone was blind to the gap, the price alone has no
 * trigger to be past.
 */

import { isStudyOnlyShort } from "@/lib/trade/short-study";
import { pricePoint } from "@/lib/gann/pointScale";
import { isTradingDay } from "@/lib/market/calendar";
import { isCryptoSymbol } from "@/lib/market/cryptoSymbol";
import { etInstant } from "@/lib/data/timeliness";
import { etDateKey, etParts } from "@/lib/market/session";
import type { DailyPlanLevels } from "@/lib/scanner/intraday";
import type { FreshnessEvidence } from "@/lib/notifications/freshness";
import type { PushMessage } from "@/lib/notifications/web-push";
import { tickerHref } from "@/lib/routes";
import type { Bar } from "@/lib/types";

/** The notice's window, in New York minutes: from the 7:30 AM premarket run to the 9:30 open. */
export const PREMARKET_GAP_FROM_MINUTE = 7 * 60 + 30;
export const PREMARKET_GAP_TO_MINUTE = 9 * 60 + 30;
/** Premarket opens at 4:00 AM New York time; earlier bars are the prior day's after-hours. */
export const PREMARKET_OPEN_MINUTE = 4 * 60;
/** The bar the premarket price is read from. */
export const PREMARKET_BAR_MINUTES = 5;
/** Gaps named in one push; the bell carries one row a symbol and kind. */
export const PREMARKET_GAP_PUSH_LINES = 6;
/** The bell's and the log's labels. */
export const PREMARKET_GAP_ENTRY_LABEL = "Through the entry before the open";
export const PREMARKET_GAP_STOP_LABEL = "Through the stop before the open";

export type PremarketGapKind = "entry" | "stop";

export interface PremarketGap {
  symbol: string;
  direction: "up" | "down";
  verdict: "Execute" | "Watch";
  kind: PremarketGapKind;
  entry: number;
  stop: number;
  /** The premarket price read: the newest usable premarket bar's close. */
  price: number;
  /** That bar's close time (ISO): the notice's as-of. */
  priceAt: string;
  /** The prior session's close, when read. */
  prevClose: number | null;
  /** Dollars past the level (entry or stop) the price stood. */
  past: number;
  /** The same in the method's points at the level. */
  points: number;
}

/** True from 7:30 AM to the 9:30 open, New York time, on a trading day. */
export function inPremarketGapWindow(now: Date): boolean {
  if (!isTradingDay(now)) return false;
  const m = etParts(now).minutes;
  return m >= PREMARKET_GAP_FROM_MINUTE && m < PREMARKET_GAP_TO_MINUTE;
}

/** 4:00 AM New York time on `now`'s New York day: where today's premarket bars start. */
export function premarketStart(now: Date): Date {
  return etInstant(etDateKey(now), PREMARKET_OPEN_MINUTE);
}

/**
 * The newest premarket bar of `now`'s New York day among `usable` (bars the
 * feed's delay has released, oldest first), or null. A bar from before 4:00
 * AM or from another day is never read, so an after-hours print of the prior
 * session can't pose as this morning's price. Pure.
 */
export function premarketPrice(usable: readonly Bar[], now: Date): { price: number; at: string } | null {
  const day = etDateKey(now);
  for (let i = usable.length - 1; i >= 0; i--) {
    const b = usable[i];
    const open = new Date(b.t);
    if (!Number.isFinite(open.getTime())) continue;
    if (etDateKey(open) !== day) return null;
    const m = etParts(open).minutes;
    if (m < PREMARKET_OPEN_MINUTE) return null;
    if (m >= PREMARKET_GAP_TO_MINUTE) continue;
    if (!(b.c > 0) || !Number.isFinite(b.c)) continue;
    return { price: b.c, at: new Date(open.getTime() + PREMARKET_BAR_MINUTES * 60_000).toISOString() };
  }
  return null;
}

/**
 * The plan's gap, or null. A long's entry is through when the premarket price
 * stands at or above it, its stop when at or below it (the stop is read
 * first: a plan whose stop is through is broken, whatever the entry says).
 * Shorts mirror. Pure.
 */
export function readPremarketGap(
  symbol: string,
  plan: DailyPlanLevels,
  read: { price: number; at: string } | null,
  prevClose: number | null = null,
): PremarketGap | null {
  if (isCryptoSymbol(symbol) || !read) return null;
  // A short plan is for study only (lib/trade/short-study.ts): no premarket gap notice.
  if (isStudyOnlyShort(plan.direction)) return null;
  const { price, at } = read;
  if (!(price > 0) || !Number.isFinite(price)) return null;
  if (!(plan.entry > 0) || !(plan.stop > 0)) return null;
  const up = plan.direction === "up";
  // A plan whose stop sits on the wrong side of its entry is malformed: say nothing.
  if (up ? plan.stop >= plan.entry : plan.stop <= plan.entry) return null;
  // A gap means the prior close was short of the level. A plan the close had
  // already crossed is not news this morning (the session's own notices told it).
  const base = { symbol, direction: plan.direction, verdict: plan.verdict, entry: plan.entry, stop: plan.stop, price, priceAt: at, prevClose };
  const stopThrough = up ? price <= plan.stop : price >= plan.stop;
  if (stopThrough) {
    if (prevClose != null && (up ? prevClose <= plan.stop : prevClose >= plan.stop)) return null;
    const past = Math.abs(plan.stop - price);
    return { ...base, kind: "stop", past, points: past / pricePoint(plan.stop) };
  }
  const entryThrough = up ? price >= plan.entry : price <= plan.entry;
  if (!entryThrough) return null;
  if (prevClose != null && (up ? prevClose >= plan.entry : prevClose <= plan.entry)) return null;
  const past = Math.abs(price - plan.entry);
  return { ...base, kind: "entry", past, points: past / pricePoint(plan.entry) };
}

/**
 * Every plan's gap: stops first (protective), then by points past the level,
 * then Execute before Watch, then by symbol. `skip` holds symbols whose stored
 * plan is resting, expired or retired. Pure.
 */
export function readPremarketGaps(
  plans: ReadonlyMap<string, DailyPlanLevels>,
  prices: ReadonlyMap<string, { price: number; at: string }>,
  prevCloses: ReadonlyMap<string, number> = new Map(),
  skip: ReadonlySet<string> = new Set(),
): PremarketGap[] {
  const out: PremarketGap[] = [];
  for (const [symbol, plan] of plans) {
    if (skip.has(symbol)) continue;
    const gap = readPremarketGap(symbol, plan, prices.get(symbol) ?? null, prevCloses.get(symbol) ?? null);
    if (gap) out.push(gap);
  }
  return out.sort(
    (a, b) =>
      Number(b.kind === "stop") - Number(a.kind === "stop") ||
      b.points - a.points ||
      Number(b.verdict === "Execute") - Number(a.verdict === "Execute") ||
      a.symbol.localeCompare(b.symbol),
  );
}

/**
 * The freshness evidence of one gap: the premarket bar's close is the data
 * time, read when the run ran. Through the entry is an observation (no scan
 * authorised an entry before the open); through the stop is protective.
 */
export function premarketGapEvidence(
  gap: Pick<PremarketGap, "symbol" | "kind" | "priceAt">,
  args: { evaluatedAt: Date; feed: FreshnessEvidence["feed"]; delayMs: number },
): FreshnessEvidence {
  return {
    symbol: gap.symbol,
    purpose: gap.kind === "stop" ? "protective" : "observation",
    feed: args.feed,
    delayMs: args.delayMs,
    dataAsOf: gap.priceAt,
    evaluatedAt: args.evaluatedAt.toISOString(),
    barMinutes: PREMARKET_BAR_MINUTES,
  };
}

function money(value: number): string {
  return value >= 1 ? value.toFixed(2) : value.toPrecision(4);
}

/** "8:05 AM ET" for an instant. */
export function etClockLabel(iso: string): string {
  return `${new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })} ET`;
}

function sideWord(direction: "up" | "down"): string {
  return direction === "up" ? "buy" : "sell";
}

/** The bell's title: one a symbol, side, kind and New York day. */
export function premarketGapTitle(gap: Pick<PremarketGap, "symbol" | "direction" | "kind">): string {
  return `${gap.symbol} ${sideWord(gap.direction)}: ${gap.kind === "stop" ? PREMARKET_GAP_STOP_LABEL : PREMARKET_GAP_ENTRY_LABEL}`;
}

export interface PremarketGapBellRow {
  symbol: string;
  verdict: "Intraday";
  title: string;
  body: string;
}

/** The bell's row for one gap, written as of the premarket bar it read. Pure. */
export function premarketGapBellRow(gap: PremarketGap): PremarketGapBellRow {
  const up = gap.direction === "up";
  const when = etClockLabel(gap.priceAt);
  const prior = gap.prevClose != null ? ` It closed the last session at ${money(gap.prevClose)}.` : "";
  const body =
    gap.kind === "stop"
      ? `As of ${when}, before the open, ${gap.symbol} traded at ${money(gap.price)}, ${up ? "below" : "above"} its ${sideWord(gap.direction)} plan's stop at ${money(gap.stop)}.${prior} ` +
        `The plan is broken before the session began, so its entry at ${money(gap.entry)} no longer stands. Check any order you have resting on it before the open.`
      : `As of ${when}, before the open, ${gap.symbol} traded at ${money(gap.price)}, ${money(gap.past)} ${up ? "above" : "below"} its ${sideWord(gap.direction)} plan's entry at ${money(gap.entry)} (stop ${money(gap.stop)}).${prior} ` +
        `A premarket price is not a fill: the entry still waits for its confirmation on a closed bar after the open, and an opening gap can mark the end of a move rather than the start, so it is not chased. Not a ${sideWord(gap.direction)} yet.`;
  return { symbol: gap.symbol, verdict: "Intraday", title: premarketGapTitle(gap), body };
}

/** One push naming the gaps, stops first. Pure. */
export function premarketGapPushMessage(gaps: PremarketGap[], sessionKey: string): PushMessage {
  const shown = gaps.slice(0, PREMARKET_GAP_PUSH_LINES);
  const more = gaps.length - shown.length;
  const items = shown.map(
    (g) => `${g.symbol} ${money(g.price)}, through the ${sideWord(g.direction)} plan's ${g.kind === "stop" ? `stop ${money(g.stop)}` : `entry ${money(g.entry)}`}`,
  );
  const when = gaps[0] ? etClockLabel(gaps[0].priceAt) : null;
  const anyEntry = gaps.some((g) => g.kind === "entry");
  return {
    title:
      gaps.length === 1
        ? `${gaps[0].symbol}: ${gaps[0].kind === "stop" ? PREMARKET_GAP_STOP_LABEL : PREMARKET_GAP_ENTRY_LABEL}`
        : `${gaps.length} plans gapped through before the open`,
    body:
      `Premarket${when ? `, as of ${when}` : ""}: ${items.join("; ")}${more > 0 ? `; and ${more} more` : ""}. ` +
      (anyEntry ? "Entries still wait for a confirmed bar after the open. Not a buy or sell yet." : "Check any resting order before the open."),
    url: gaps.length === 1 ? tickerHref(gaps[0].symbol) : "/dashboard",
    tag: `premarket-gap-${sessionKey}`,
  };
}

/** The log key a gap's push is deduplicated on: once a New York day, symbol, side and kind. */
export function premarketGapHash(gap: Pick<PremarketGap, "symbol" | "direction" | "kind">, sessionKey: string): string {
  return `${gap.symbol}-premarket_gap_${gap.kind}-${gap.direction === "up" ? "bullish" : "bearish"}-${sessionKey}`;
}
