/**
 * The approved currency test's parts: random entries, shuffled days, overnight
 * interest and weekly t-stats (owner approved the plan 2026-12-25). Run by
 * `scripts/forex-test.mjs`. **Private to the owner**, as the prices are.
 *
 * Choices the plan leaves open, fixed before any real price was read:
 * - The full set of trades is every trade the live rules open, the reversals
 *   and re-entries that follow a stop included, as the stock report counts them.
 * - A random entry keeps its trade's pair, side, stop distance and distance to
 *   the crossed level, all as shares of price, and leaves by the same rules
 *   (`walkGannExit`). Its fill is the open of a bar drawn evenly from the run.
 * - Days are shuffled in the same order for every pair, so the dollar still
 *   moves them together. A day keeps its own bars and its gap from the day
 *   before. Days before the run are shuffled among themselves, so both spans
 *   start and end where they really did.
 * - Interest is charged for each night held, weekend nights included.
 */

import type { ForexInputs, ForexSeries } from "@/lib/backtest/forexReplay";
import { type ReplayTrade, walkGannExit } from "@/lib/backtest/replay";
import type { ForexBar, Ohlc } from "@/lib/data/oandaCandles";
import { restsWithoutCrossing } from "@/lib/gann/entryKind";
import { fxDayOpen, fxTradeDate } from "@/lib/market/fxSession";
import { mondayOf } from "@/lib/scan/levelCharts";

const DAY_MS = 24 * 3600 * 1000;
/** Percent a year charged in the hard case. */
export const INTEREST_PCT = 3;
/** Ten currency days of 15-minute bars, the replay's own limit. */
const MAX_BARS_HELD = 960;

/** The same numbers every run, from a name. */
export function seededRandom(name: string): () => number {
  let a = 2166136261;
  for (const ch of name) a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A trade as the report reads it, on the session clock. */
export interface TestTrade {
  pair: string;
  side: "buy" | "sell";
  openedAt: string;
  week: string;
  execute: boolean;
  /** After the quoted spread. */
  r: number;
  /** After interest too. */
  rInterest: number;
}

/** What one R is on a trade, in its own price unit: the plan's risk, which a fill can land away from. */
function riskOf(t: ReplayTrade): number {
  const move = t.exitPrice != null ? Math.abs(t.exitPrice - t.entry) : 0;
  return move > 0 && Math.abs(t.rMultiple) > 1e-6 ? move / Math.abs(t.rMultiple) : Math.abs(t.entry - t.stop);
}

function interestR(entry: number, risk: number, openedAt: string, closedAt: string): number {
  const nights = Math.round((Date.parse(closedAt.slice(0, 10)) - Date.parse(openedAt.slice(0, 10))) / DAY_MS);
  return ((INTEREST_PCT / 100) * (nights / 365) * entry) / risk;
}

export function testTrade(pair: string, t: ReplayTrade): TestTrade {
  return {
    pair,
    side: t.direction === "bullish" ? "buy" : "sell",
    openedAt: t.openedAt,
    week: mondayOf(t.openedAt.slice(0, 10)),
    execute: !t.derived && t.outputState === "Execute",
    r: t.rMultiple,
    rInterest: t.rMultiple - interestR(t.entry, riskOf(t), t.openedAt, t.closedAt ?? t.openedAt),
  };
}

/** One trade entered at `draws` random times instead: the mean R, before and after interest. */
export function randomEntries(inputs: ForexInputs, t: ReplayTrade, draws: number, random: () => number): { r: number; rInterest: number } {
  const long = t.direction === "bullish";
  const dir = long ? 1 : -1;
  const share = (n: number) => n / t.entry;
  const stopAt = share(t.stop);
  const riskShare = share(riskOf(t));
  const crossedAt = t.derived || t.crossedLevel == null || (t.entryKind && restsWithoutCrossing(t.entryKind)) ? null : share(t.crossedLevel);
  const opens = long ? inputs.ask : inputs.bid;
  const closes = long ? inputs.bid : inputs.ask;
  let r = 0;
  let rInterest = 0;
  for (let k = 0; k < draws; k++) {
    const from = Math.floor(random() * (closes.length - 1));
    const entry = opens[from].o;
    const walked = walkGannExit({
      bars: closes,
      from,
      maxBarsHeld: MAX_BARS_HELD,
      long,
      entry,
      stop: entry * stopAt,
      dailyBars: inputs.dailyBars,
      crossedLevel: crossedAt === null ? null : entry * crossedAt,
    });
    const risk = entry * riskShare;
    const one = (dir * (walked.exit - entry)) / risk;
    r += one;
    rInterest += one - interestR(entry, risk, closes[from].t, closes[from + walked.barsHeld - 1].t);
  }
  return { r: r / draws, rInterest: rInterest / draws };
}

const scale = (o: Ohlc, by: number): Ohlc => ({ o: o.o * by, h: o.h * by, l: o.l * by, c: o.c * by });
const scaleBar = (b: ForexBar, by: number, t: string): ForexBar => ({ ...scale(b, by), t, v: b.v, bid: scale(b.bid, by), ask: scale(b.ask, by) });

/** An order of `n` days, shuffled. */
function shuffled(n: number, random: () => number): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/** Blocks of bars laid end to end in a new order, each keeping its gap from the close before it. `place` stamps a bar on its new day. */
function relay(blocks: readonly ForexBar[][], order: readonly number[], place: (bar: ForexBar, from: number, to: number) => string): ForexBar[][] {
  const start = blocks[0][0].o;
  const before = blocks.map((_, i) => (i === 0 ? start : blocks[i - 1][blocks[i - 1].length - 1].c));
  let close = start;
  return order.map((from, to) => {
    const by = close / before[from];
    const out = blocks[from].map((b) => scaleBar(b, by, place(b, from, to)));
    close = out[out.length - 1].c;
    return out;
  });
}

function dayBar(day: string, bars: readonly ForexBar[]): ForexBar {
  const join = (pick: (b: ForexBar) => Ohlc): Ohlc => {
    const s = bars.map(pick);
    return { o: s[0].o, h: Math.max(...s.map((x) => x.h)), l: Math.min(...s.map((x) => x.l)), c: s[s.length - 1].c };
  };
  return { t: `${day}T05:00:00.000Z`, ...join((b) => b), v: bars.reduce((n, b) => n + b.v, 0), bid: join((b) => b.bid), ask: join((b) => b.ask) };
}

/** Trade dates every pair has bars on, so one order fits all. */
export function commonDays(all: readonly ForexSeries[]): string[] {
  const sets = all.map((s) => new Set(s.bars.map((b) => fxTradeDate(new Date(b.t)))));
  return [...sets[0]].filter((d) => sets.every((s) => s.has(d))).sort();
}

/**
 * A pair with its days in another order. `days` is `commonDays` over the pairs,
 * so a day some pair lacks is left out of all of them. The daily bars are built
 * from the moved intraday ones.
 */
export function shuffleDays(series: ForexSeries, days: readonly string[], seed: number): ForexSeries {
  const byDay = new Map<string, ForexBar[]>();
  for (const b of series.bars) {
    const day = fxTradeDate(new Date(b.t));
    const list = byDay.get(day);
    if (list) list.push(b);
    else byDay.set(day, [b]);
  }
  // A bar keeps its distance from its day's open, whatever the clocks were doing.
  const open = days.map((d) => fxDayOpen(d).getTime());
  const order = shuffled(days.length, seededRandom(`days-${seed}`));
  const moved = relay(days.map((d) => byDay.get(d)!), order, (b, from, to) => new Date(Date.parse(b.t) - open[from] + open[to]).toISOString());

  const earlier = series.days.filter((d) => d.t.slice(0, 10) < days[0]);
  const lead = earlier.length ? relay(earlier.map((d) => [d]), shuffled(earlier.length, seededRandom(`lead-${seed}`)), (_, __, to) => earlier[to].t).flat() : [];
  return { bars: moved.flat(), days: [...lead, ...moved.map((bars, i) => dayBar(days[i], bars))] };
}

export interface Clustered {
  n: number;
  weeks: number;
  mean: number;
  se: number;
  t: number;
}

/** A mean and its t-stat, every trade opened in one week counted as one sample. */
export function clustered(rows: readonly { cluster: string; x: number }[]): Clustered {
  const n = rows.length;
  const mean = rows.reduce((s, r) => s + r.x, 0) / n;
  const sums = new Map<string, number>();
  for (const r of rows) sums.set(r.cluster, (sums.get(r.cluster) ?? 0) + r.x - mean);
  const g = sums.size;
  const se = Math.sqrt(([...sums.values()].reduce((s, x) => s + x * x, 0) * g) / (g - 1)) / n;
  return { n, weeks: g, mean, se, t: mean / se };
}

/** The t-stat of the difference between two separate runs. */
export function difference(a: Clustered, b: Clustered): { diff: number; t: number } {
  const diff = a.mean - b.mean;
  return { diff, t: diff / Math.hypot(a.se, b.se) };
}
