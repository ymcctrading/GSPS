/**
 * What became of each logged setup in its own session, by the owner's
 * definition: "coming true, means that entry is filled, and working towards,
 * or has superseded tp1 in the same session." The approved table's rows, one
 * line each: TP1 reached, working towards, closed in net profit by a raised
 * stop, not true, not filled. Stored for the forward test and not read until
 * 100 Execute setups and 12 weeks.
 *
 * The fill is live's: a closed 15-minute bar in the buy zone, then the first
 * price after it (`lib/shadow/evaluate.ts`); a crossing not yet made at the
 * scan first has to be made (`confirmationFromBars`). From the fill the trade
 * is walked on one-minute bars to the close by the replay's own walk, in the
 * owner's default exit style, three times: today's stops, and the raised stop
 * at 1/4 and at 1/2 of the range. The 1/2 start is the main reading.
 */

import type { Bar } from "@/lib/types";
import { walkGannExit } from "@/lib/backtest/replay";
import { delayedFillIndex } from "@/lib/data/timeliness";
import { isStopBreachedByBar } from "@/lib/gann/stopBreach";
import { tradedIntoBuyZone } from "@/lib/gann/entryTrigger";
import { confirmationFromBars } from "@/lib/lifecycle/confirmNow";
import { OWNER_DEFAULT_EXIT_PROFILE } from "@/lib/trade/exit-profile-plan";
import { allTimeHighBefore, getExitProfile, profileWalkLegs } from "@/lib/trade/exit-profiles";
import { profitLockAtr, type StoredProfitLock } from "@/lib/trade/profit-lock";

/** Costs a share, the table's figure. */
export const NINE_COST = 0.04;
const FILL_MINUTES = 15;
const EPS = 1e-9;

export type NineResult = "tp1" | "working_towards" | "raised_stop_profit" | "not_true" | "not_filled";
export type NineStops = "today" | "quarter" | "half";
export interface NineWalk {
  result: Exclude<NineResult, "not_filled">;
  /** Net result a share at the close, or at the exit when it closed first, after costs. */
  net: number;
  /** The same over the plan's risk. */
  r: number;
}

export interface NineFill {
  price: number;
  /** Start of the bar it filled at. */
  at: string;
}

/**
 * The same-session fill, or null. `bars` are the session's regular 15-minute
 * bars from the scan on; `prior` the four days before, read only for a
 * crossing still to be made.
 */
export function nineFill(input: { entry: number; stop: number; tp1: number; indicationShown: boolean; bars: readonly Bar[]; prior: readonly Bar[] }): NineFill | null {
  const { entry, stop, tp1, indicationShown, prior } = input;
  const bars = [...input.bars];
  for (let k = 0; k < bars.length; k++) {
    if (bars[k].c <= stop) return null;
    if (!tradedIntoBuyZone(bars[k], "bullish", entry)) continue;
    if (!indicationShown && !confirmationFromBars([...prior, ...bars.slice(0, k + 1)], "bullish", entry, stop, "crossing").ready) continue;
    const f = delayedFillIndex(bars, k, { assetClass: "us_equity", delayMs: 0, intervalMinutes: FILL_MINUTES });
    // Past the session's last bar it would fill the next day: not this session.
    if (f < 0) return null;
    if (bars.slice(k + 1, f).some((b) => isStopBreachedByBar("bullish", stop, b))) return null;
    const price = bars[f].o;
    // Already at the stop or past the target: the card's trade was never offered.
    return price > stop && price < tp1 ? { price, at: bars[f].t } : null;
  }
  return null;
}

/** One walk from the fill to the close, read by the table's rows. `minutes` starts at the fill. */
function walkOnce(input: { fill: number; entry: number; stop: number; tp1: number; mtp: number | null; minutes: Bar[]; daily: Bar[]; monthly: readonly Bar[]; lock: StoredProfitLock | null }): NineWalk {
  const { fill, stop, tp1, minutes, daily, lock } = input;
  const walked = walkGannExit({
    bars: minutes,
    from: 0,
    maxBarsHeld: minutes.length,
    long: true,
    entry: fill,
    stop,
    dailyBars: daily,
    crossedLevel: null,
    profitLock: lock,
    ...profileWalkLegs(getExitProfile(OWNER_DEFAULT_EXIT_PROFILE), {
      long: true,
      entry: fill,
      stop,
      tp1,
      mtp: input.mtp,
      allTimeHigh: allTimeHighBefore(daily, input.monthly),
    }),
  });
  const open = walked.reason === "held_to_limit" || walked.reason === "open_at_end";
  const last = open ? minutes.length : walked.barsHeld;
  // The bar a stop closed on counts for the stop, whatever else it touched.
  const reached = walked.reason === "master_target" || minutes.slice(0, open ? last : last - 1).some((b) => b.h >= tp1);
  const gross = walked.exit - fill;
  const net = gross - NINE_COST;
  const r = net / (input.entry - stop);
  if (reached) return { result: "tp1", net, r };
  if (!open) return { result: walked.reason !== "initial" && net > EPS ? "raised_stop_profit" : "not_true", net, r };
  const close = minutes[minutes.length - 1].c;
  const low = Math.min(...minutes.map((b) => b.l));
  const high = Math.max(...minutes.map((b) => b.h));
  const towards = close - fill > NINE_COST + EPS && close > (low + high) / 2;
  return { result: towards ? "working_towards" : "not_true", net, r };
}

/** The three readings of one filled setup; null when the average range or the bars can't be read. */
export function nineWalks(input: {
  sessionDay: string;
  fill: NineFill;
  entry: number;
  stop: number;
  tp1: number;
  mtp: number | null;
  /** The session's regular one-minute bars. */
  minutes: readonly Bar[];
  /** Daily bars; any on or after the session are ignored. */
  daily: readonly Bar[];
  /** Monthly bars, for the all-time high; any of the session's month or later are ignored. */
  monthly?: readonly Bar[];
}): Record<NineStops, NineWalk> | null {
  const daily = input.daily.filter((b) => b.t.slice(0, 10) < input.sessionDay);
  const monthly = (input.monthly ?? []).filter((m) => m.t.slice(0, 7) < input.sessionDay.slice(0, 7));
  const minutes = input.minutes.filter((b) => Date.parse(b.t) >= Date.parse(input.fill.at));
  const range = profitLockAtr(daily, input.sessionDay);
  if (range == null || minutes.length === 0) return null;
  const read = (lock: StoredProfitLock | null) =>
    walkOnce({ fill: input.fill.price, entry: input.entry, stop: input.stop, tp1: input.tp1, mtp: input.mtp, minutes, daily, monthly, lock });
  return { today: read(null), quarter: read({ start: 0.25, atr: range }), half: read({ start: 0.5, atr: range }) };
}
