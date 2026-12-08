/**
 * Intraday surge and fade detector (owner, 2026-12-07: "gsps identified whale
 * activity (or a ground swell of buying interest/pressure/volume), and/or
 * spike in volatility ... take profit once volume begins to dissipate").
 *
 * Pure: reads closed 1-minute bars only (the caller passes only bars usable
 * at its clock, `lib/data/timeliness.ts`), so there is no look-ahead and the
 * live loop and a replay read the same function.
 *
 * Three readings, each against the stock's own recent baseline so the thin
 * free feed's low absolute volume does not matter:
 * - volume: the last `recent` bars' average volume over the earlier baseline's;
 * - pressure: the share of the recent volume traded on bars that closed in the
 *   trade's direction, with the net move over those bars;
 * - volatility: the recent average true range over the baseline's.
 * A surge needs all three together (Creation: price move paired with volume
 * pressure, a join neither gives alone); a fade is the volume reading falling
 * back after a surge.
 *
 * The thresholds are engineering choices, labelled (not from a source) and set
 * to be tuned on the paper session: `SURGE`.
 */

import type { Bar } from "@/lib/types";

export const SURGE = {
  /** Bars in the recent window. */
  recent: 5,
  /** Bars in the baseline before it. */
  baseline: 30,
  /** Recent volume at least this many times the baseline's. */
  minVolumeRatio: 2,
  /** Share of recent volume on bars closing with the trade. */
  minPressure: 0.65,
  /** Net move over the recent window, as a fraction of price, in the trade's direction. */
  minMove: 0.0008,
  /** Recent true range at least this many times the baseline's. */
  minRangeRatio: 1.4,
  /** After a surge, volume back under this multiple of the baseline is a fade. */
  fadeVolumeRatio: 1.2,
  /** ...and under this share of the surge's own peak ratio. */
  fadeOfPeak: 0.5,
} as const;

export type Direction = "long" | "short";

export interface SurgeReading {
  volumeRatio: number;
  pressure: number;
  move: number;
  rangeRatio: number;
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

function trueRange(b: Bar, prevClose: number): number {
  return Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose));
}

/** The three readings at the last bar, or null when there are too few bars or the data is unusable. */
export function readSurge(bars: readonly Bar[], direction: Direction, win = SURGE): SurgeReading | null {
  const need = win.recent + win.baseline + 1;
  if (bars.length < need) return null;
  const b = bars.slice(-need);
  const base = b.slice(1, 1 + win.baseline);
  const rec = b.slice(-win.recent);
  const sign = direction === "long" ? 1 : -1;

  const baseVol = avg(base.map((x) => x.v));
  const recVol = avg(rec.map((x) => x.v));
  if (!(baseVol > 0) || !Number.isFinite(recVol)) return null;

  const tr = (bar: Bar, i: number, all: Bar[]) => trueRange(bar, i === 0 ? bar.c : all[i - 1].c);
  const baseRange = avg(base.map((x, i) => tr(x, i, base)));
  const recAll = b.slice(-win.recent - 1);
  const recRange = avg(rec.map((x, i) => trueRange(x, recAll[i].c)));
  if (!(baseRange > 0) || !Number.isFinite(recRange)) return null;

  const totalRecVol = rec.reduce((s, x) => s + x.v, 0);
  const withVol = rec.filter((x) => (x.c - x.o) * sign > 0).reduce((s, x) => s + x.v, 0);
  const pressure = totalRecVol > 0 ? withVol / totalRecVol : 0;

  const start = recAll[0].c;
  if (!(start > 0)) return null;
  const move = ((rec[rec.length - 1].c - start) / start) * sign;

  return { volumeRatio: recVol / baseVol, pressure, move, rangeRatio: recRange / baseRange };
}

/** True when volume, pressure, move and range all clear their marks together. */
export function isSurge(r: SurgeReading | null, win = SURGE): boolean {
  return (
    r != null &&
    r.volumeRatio >= win.minVolumeRatio &&
    r.pressure >= win.minPressure &&
    r.move >= win.minMove &&
    r.rangeRatio >= win.minRangeRatio
  );
}

/**
 * Volume has dissipated: after a surge whose peak volume ratio was
 * `peakRatio`, the current ratio is back near the baseline or half the peak.
 */
export function isFade(current: SurgeReading | null, peakRatio: number, win = SURGE): boolean {
  if (current == null || !Number.isFinite(peakRatio)) return false;
  return current.volumeRatio < win.fadeVolumeRatio || current.volumeRatio < peakRatio * win.fadeOfPeak;
}
