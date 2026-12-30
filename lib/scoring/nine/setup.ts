/**
 * What the nine-point score's log needs of a scanned plan, and the gates that
 * must pass before its points count (owner, 2026-12-29; `points.ts`). Read in
 * `lib/scanTicker.ts`, kept on the server, never shown and never traded.
 */

import type { Bar, ScanDecision, TradeLevels } from "@/lib/types";
import type { GannEntryTrigger } from "@/lib/gann/entryTrigger";
import { threePoints } from "@/lib/gann/pointScale";
import type { PlanLevel } from "@/lib/scoring/nine/points";

export interface NineSetup {
  level: PlanLevel;
  /** Table gate "A definite indication", as today's rule reads it. */
  indicationShown: boolean;
  /** Table gate "TP1 farther away than the risk". */
  tp1BeyondRisk: boolean;
  /**
   * Keys of today's holds that keep the plan out of Execute, whatever it
   * scores. "readyNow" here is the indication or a target already behind price;
   * the distance to the entry is the score's own gate (`reachOf`).
   */
  holds: string[];
  /** Today's rules call it no setup at all: its stop is broken, it expired, or there is no side to take. */
  rejected: boolean;
}

/**
 * The plan's level and since when it has stood as support. An old top counts
 * from the close 3 points past it that crossed it for good; a level crossed
 * before the chart counts from the chart's start, as the entry reads it
 * (`computeGannPolarityEntry`).
 */
export function planLevelOf(trigger: GannEntryTrigger, sessions: readonly Bar[]): PlanLevel {
  if (trigger.kind === "crossing") {
    return { price: trigger.level, since: trigger.held ? trigger.crossedAt : null, crossed: true };
  }
  if (trigger.pivot.kind === "bottom") return { price: trigger.level, since: trigger.formedAt, crossed: false };
  const points = threePoints(trigger.level);
  const formed = trigger.formedAt.slice(0, 10);
  let since: string | null = null;
  let under = true;
  for (const b of sessions) {
    if (b.t.slice(0, 10) <= formed) continue;
    if (b.c >= trigger.level + points) {
      if (under) since = b.t;
      under = false;
    } else if (b.c <= trigger.level - points) under = true;
  }
  return { price: trigger.level, since: since ?? sessions[0]?.t ?? trigger.formedAt, crossed: true };
}

export function readNineSetup(input: {
  trigger: GannEntryTrigger | null;
  sessions: readonly Bar[];
  levels: Pick<TradeLevels, "entry" | "stopLoss" | "takeProfit1"> | null;
  indicationShown: boolean;
  /** Today's holds run on a setup that scores in full. */
  held: ScanDecision;
}): NineSetup | null {
  const { trigger, levels, held } = input;
  if (!trigger || trigger.direction !== "bullish" || !levels) return null;
  return {
    level: planLevelOf(trigger, input.sessions),
    indicationShown: input.indicationShown,
    tp1BeyondRisk: levels.takeProfit1 - levels.entry > levels.entry - levels.stopLoss,
    holds: held.breakdown.filter((b) => !b.passed && b.key).map((b) => b.key as string),
    rejected: held.outputState === "Reject",
  };
}

/** Table gate "Entry within reach": how far the entry is from the price at the scan, in the 14-session average true range. */
export type Reach = "quarter" | "half" | "beyond";

export function reachOf(price: number | null | undefined, entry: number, range: number | null | undefined): Reach | null {
  if (price == null || range == null || !(price > 0) || !(range > 0) || !Number.isFinite(entry)) return null;
  const share = Math.abs(price - entry) / range;
  if (!Number.isFinite(share)) return null;
  return share <= 0.25 ? "quarter" : share <= 0.5 ? "half" : "beyond";
}

export const NINE_EXECUTE = 7;
export const NINE_WATCH = 4;

export type NineVerdict = "Execute" | "Resting" | "Watch" | "Reject";

/**
 * Execute at 7 with every gate passed, Watch at 4, Reject under it. A setup
 * whose only failed gate is the distance to its entry is kept apart
 * ("Resting"): the table logs those for the interaction reading only, as it
 * does a Watch whose reach is "beyond". The main reading takes the rows within
 * reach.
 */
export function nineVerdict(score: number, gates: { reach: Reach | null; indicationShown: boolean; tp1BeyondRisk: boolean; holds: readonly string[] }): NineVerdict {
  if (score < NINE_WATCH) return "Reject";
  if (score < NINE_EXECUTE || !gates.indicationShown || !gates.tp1BeyondRisk || gates.holds.length > 0) return "Watch";
  if (gates.reach === "beyond") return "Resting";
  return gates.reach === null ? "Watch" : "Execute";
}
