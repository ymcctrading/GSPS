/**
 * Bar-permutation test and nearby-settings check (quant validation, slice 2).
 * Measurement only: nothing here changes a verdict, a score, a trade or
 * anything a member reads. Server and script use only; no client imports it.
 *
 * - `permuteBars`: a new price path from the same candles. The first bar's
 *   open stays; each bar's opening gap (open against the prior close) and its
 *   intrabar shape (high, low, close against its own open) are shuffled
 *   separately, so the start, the end-to-end log change and the mix of gaps
 *   and candle shapes are kept, and the order, and so every pattern, is not.
 * - `permutationPValue`: runs a caller's rule on the real bars and on N
 *   permuted paths, and reports the share of permuted paths that did as well.
 *   `firstFreeBar` keeps every bar before it untouched, so only the data after
 *   the first training window is shuffled (the walk-forward form).
 * - `settingsPlateau`: runs the rule at settings around a centre value and
 *   says whether the result holds across them or is a single spike.
 *
 * The rule is a function the caller supplies, and it must be deterministic and
 * use only closed bars, so live scan and replay are not touched here. The
 * score is the caller's (mean R, profit factor, mean per-bar return); a higher
 * score is better. Nothing is optimised in this module. For a rule with fixed
 * figures the p-value answers "could shuffled prices have done this?"; for a
 * rule that was tuned, the caller must re-tune on each permuted path inside
 * `score`, or the p-value is too kind.
 *
 * p-value: (1 + permuted paths at or above the real score) / (1 + N), the
 * add-one form, so p is never 0 and a finite N is not over-claimed
 * (Phipson and Smyth 2010). An engineering choice, labelled.
 *
 * Design basis (AGENTS.md mandate). Method: none, this is measurement of the
 * translation, not a rule; the source's own bar on a rule is to prove it to
 * yourself first (ref: SRC-004). Cycles: the test of a periodicity against
 * chance (ref: SRC-021, SRC-022); the same standard is applied to a rule found
 * or ported by search. Design principle: Cause and Effect, a result is credited
 * only past what shuffled prices would give. Creation question: rule paired
 * with shuffled prices; the p-value exists in neither alone. Plateau: a result
 * that holds at neighbouring settings is Correspondence (one law, nearby
 * scales); a spike one step wide is read as a porting defect or luck first.
 */

import type { Bar } from "@/lib/types";
import { seededRandom } from "@/lib/backtest/selectionBias";

export type Score = (bars: readonly Bar[]) => number;

function assertBars(bars: readonly Bar[]): void {
  for (const b of bars) {
    if (![b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0)) {
      throw new Error("barPermutation: every bar needs finite, positive o, h, l, c");
    }
  }
}

/** Fisher-Yates shuffle of a copy, from a seeded generator. */
function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * One permuted path. Bars before `firstFreeBar` are copied unchanged; from
 * there on, gaps and intrabar shapes are shuffled separately. Timestamps and
 * volumes stay in place (volume is not shuffled, so a rule that reads volume
 * sees the real volume pattern; say so when volume is used).
 */
export function permuteBars(bars: readonly Bar[], rand: () => number, firstFreeBar = 1): Bar[] {
  assertBars(bars);
  if (!Number.isFinite(firstFreeBar)) throw new Error("barPermutation: firstFreeBar must be a finite number");
  const start = Math.max(1, Math.floor(firstFreeBar));
  if (bars.length <= start) return bars.map((b) => ({ ...b }));
  const free = bars.slice(start);
  const gaps = free.map((b, i) => Math.log(b.o / bars[start + i - 1].c));
  const shapes = free.map((b) => ({ h: Math.log(b.h / b.o), l: Math.log(b.l / b.o), c: Math.log(b.c / b.o) }));
  const g = shuffled(gaps, rand);
  const s = shuffled(shapes, rand);
  const out: Bar[] = bars.slice(0, start).map((b) => ({ ...b }));
  let prevClose = bars[start - 1].c;
  for (let i = 0; i < free.length; i++) {
    const o = prevClose * Math.exp(g[i]);
    const c = o * Math.exp(s[i].c);
    out.push({ t: free[i].t, v: free[i].v, o, h: o * Math.exp(s[i].h), l: o * Math.exp(s[i].l), c });
    prevClose = c;
  }
  return out;
}

export interface PermutationResult {
  realScore: number;
  /** Permuted paths whose score was at or above the real one. */
  atOrAbove: number;
  permutations: number;
  /** (1 + atOrAbove) / (1 + permutations). */
  p: number;
  /** Scores of every permuted path, for a histogram. */
  scores: number[];
  firstFreeBar: number;
}

export function permutationPValue(
  bars: readonly Bar[],
  score: Score,
  { permutations = 1000, seed = 20261207, firstFreeBar = 1 }: { permutations?: number; seed?: number; firstFreeBar?: number } = {},
): PermutationResult {
  if (!(Number.isInteger(permutations) && permutations >= 1)) throw new Error("permutationPValue: permutations must be a whole number >= 1");
  const real = score(bars);
  if (!Number.isFinite(real)) throw new Error("permutationPValue: the score of the real bars must be finite");
  const rand = seededRandom(seed);
  const scores: number[] = [];
  let atOrAbove = 0;
  for (let k = 0; k < permutations; k++) {
    const sc = score(permuteBars(bars, rand, firstFreeBar));
    // A permuted path with no defined score (no trades) counts as not beating the real one.
    if (Number.isFinite(sc)) {
      scores.push(sc);
      if (sc >= real) atOrAbove++;
    }
  }
  return { realScore: real, atOrAbove, permutations, p: (1 + atOrAbove) / (1 + permutations), scores, firstFreeBar: Math.max(1, Math.floor(firstFreeBar)) };
}

export type PlateauVerdict = "plateau" | "spike" | "weak" | "undefined";

export interface PlateauResult {
  centre: number;
  centreScore: number;
  points: { setting: number; score: number }[];
  /** Share of neighbours scoring at least `keepShare` of the centre's score. */
  holdShare: number;
  verdict: PlateauVerdict;
}

/**
 * Run `score` at `centre` and at each neighbour. "plateau": the centre is
 * positive and at least `minHoldShare` of the neighbours keep `keepShare` of
 * its score; "spike": the centre is positive but fewer do; "weak": the centre
 * is not positive; "undefined": a score was not finite. Defaults (a half of
 * the centre's score on three quarters of the neighbours) are engineering
 * choices, labelled, to be tightened only by a measured result.
 */
export function settingsPlateau(
  centre: number,
  neighbours: readonly number[],
  score: (setting: number) => number,
  { keepShare = 0.5, minHoldShare = 0.75 }: { keepShare?: number; minHoldShare?: number } = {},
): PlateauResult {
  const settings = [centre, ...neighbours.filter((n) => n !== centre)];
  const points = settings.map((setting) => ({ setting, score: score(setting) }));
  const centreScore = points[0].score;
  const others = points.slice(1);
  if (!Number.isFinite(centreScore) || others.length === 0 || others.some((p) => !Number.isFinite(p.score))) {
    return { centre, centreScore, points, holdShare: NaN, verdict: "undefined" };
  }
  if (!(centreScore > 0)) return { centre, centreScore, points, holdShare: 0, verdict: "weak" };
  const hold = others.filter((p) => p.score >= keepShare * centreScore).length / others.length;
  return { centre, centreScore, points, holdShare: hold, verdict: hold >= minHoldShare ? "plateau" : "spike" };
}
