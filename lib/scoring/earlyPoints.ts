/**
 * The early-entry reading of three of the nine points (replay and paper
 * study only; owner, 2026-12-08: "devise a new points system that curtails
 * the lateness, but maintains the accuracy").
 *
 * The six-year replay (832 large caps) showed three points scoring a setup
 * after much of the move was gone: trend on every timeframe (+0.22 of the
 * move, same score from the other points), price levels (+0.13) and the angle
 * check inside geometric angles (+0.31). Each is replaced by the method's own
 * buying point that comes earlier in the same move (ref: SRC-007,
 * "Rules to Determine Buying Levels", pp. 39-40):
 *
 *   trendAllTimeframes  the weekly trend with the trade while the daily swing
 *                       is still in its reaction: buying point 3, "safest, on a
 *                       secondary reaction", instead of every timeframe already
 *                       up
 *   priceLevels         the trade leans on an old bottom (an old top for a
 *                       short) tested three or more times: buying points 1 and
 *                       8, "at old bottoms or old tops" and "at double and
 *                       triple bottoms"
 *   geometricAngles     price on one of the angles from the major pivots,
 *                       rather than the angle already sloping with the trade
 *
 * The other six points are unchanged, so the score stays out of nine with
 * Execute at 7 and Watch at 4, and every hold applies as before. Chosen on
 * 2020-10-30 to 2023-12-31 and checked on 2024-2026 (two candidate sets
 * tried; /mnt/project-files/six-year-replay/early-score/). Not live: only the
 * replay's `scoreRule: "early"` reads it.
 *
 * Creation: lateness ⊗ accuracy. The early points pair the method's
 * qualification (the same nine questions) with its own earlier buying point,
 * so the score asks the same thing at the start of the move.
 */

import type { CriterionKey } from "@/lib/scoring/weights";

export type EarlyPointOverrides = Partial<Record<CriterionKey, boolean>>;

export interface EarlyPointReadings {
  /** The weekly trend runs with the trade (`contextFactors.withWeeklyTrend`). */
  withWeeklyTrend?: boolean;
  /**
   * The short-term swing chart already trends with the trade (the
   * `swingChartTrend` check). `computeScore` fills it from its own reading.
   */
  swingChartTrend?: boolean;
  /** The level the trade leans on has been tested three or more times (`leanedOnLevelTestedThreePlus`). */
  leanedOnLevelTestedThreePlus?: boolean;
  /** Price is on an angle from a major pivot (`onPatternAngle`). */
  onPatternAngle?: boolean;
}

/** The three early points from their readings. A missing reading fails its point. */
export function earlyPointOverrides(r: EarlyPointReadings): EarlyPointOverrides {
  return {
    trendAllTimeframes: r.withWeeklyTrend === true && r.swingChartTrend !== true,
    priceLevels: r.leanedOnLevelTestedThreePlus === true,
    geometricAngles: r.onPatternAngle === true,
  };
}

/**
 * Two more points read at the buying point (replay study only, 2026-12-10,
 * `ReplayOptions.scoreRule` "level"): the time and the volume of the swing
 * against the trade (`lib/gann/counterSwing.ts`), instead of the time square
 * and the climax or base of a move already made.
 *
 *   timeFactors         the reaction (the rally, for a sale) has run 2-3 weeks
 *                       and held 2-3 days (ref: SRC-004 Rules 3 and 4, pp. 46-47)
 *   volumeAccumulation  volume dried up on that swing (ref: SRC-004 Ch. VI
 *                       pp. 39-40, Rule 7 p. 48)
 */
export interface LevelPointReadings {
  reactionTimed?: boolean;
  reactionVolumeDrying?: boolean;
}

export function levelPointOverrides(r: LevelPointReadings): EarlyPointOverrides {
  return {
    timeFactors: r.reactionTimed === true,
    volumeAccumulation: r.reactionVolumeDrying === true,
  };
}

export const LEVEL_POINT_NOTE = "Read on the swing against the trade (replay study).";

export const EARLY_POINT_NOTE = "Read at its early buying point (replay study).";
