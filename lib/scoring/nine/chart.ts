/**
 * The bar readings the nine-point score is built from: the 3-Day Chart, the
 * one-bar trend line, and weeks and months rolled up from completed sessions.
 * Definitions are the approved rule table's (owner, 2026-12-29) and the frozen
 * draft it carries over (`lib/scoring/nine/points.ts`).
 *
 * The 3-Day Chart here is the table's own, not `lib/gann/swingChart.ts`: a turn
 * needs three days in a row that each make a higher high AND a higher low (the
 * mirror down), where the platform's chart asks for the high or the low alone.
 */

import type { Bar } from "@/lib/types";
import { weeksFromDaily, mondayOf } from "@/lib/scan/levelCharts";

export interface ThreeDayPivot {
  index: number;
  price: number;
  kind: "top" | "bottom";
}

export interface ThreeDayChart {
  /** Up once a high crosses the last 3-day top, down once a low breaks the last 3-day bottom; null before either. */
  trend: "up" | "down" | null;
  /** Completed 3-day tops and bottoms, oldest first. */
  pivots: ThreeDayPivot[];
}

const RUN = 3;

export function threeDayChart(bars: readonly Bar[]): ThreeDayChart {
  const pivots: ThreeDayPivot[] = [];
  let trend: ThreeDayChart["trend"] = null;
  let line: "up" | "down" | null = null;
  let ext = 0;
  let ups = 0;
  let downs = 0;
  let top: number | null = null;
  let bottom: number | null = null;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    // The trend first, against tops and bottoms completed before this bar. A
    // bar that does both says nothing on its own.
    const crossed = top !== null && b.h > top;
    const broke = bottom !== null && b.l < bottom;
    if (crossed !== broke) trend = crossed ? "up" : "down";

    ups = b.h > p.h && b.l > p.l ? ups + 1 : 0;
    downs = b.h < p.h && b.l < p.l ? downs + 1 : 0;
    if (line === "up" && b.h > bars[ext].h) ext = i;
    if (line === "down" && b.l < bars[ext].l) ext = i;
    if (line !== "up" && ups >= RUN) {
      if (line === "down") {
        bottom = bars[ext].l;
        pivots.push({ index: ext, price: bottom, kind: "bottom" });
      }
      line = "up";
      ext = i;
    } else if (line !== "down" && downs >= RUN) {
      if (line === "up") {
        top = bars[ext].h;
        pivots.push({ index: ext, price: top, kind: "top" });
      }
      line = "down";
      ext = i;
    }
  }
  return { trend, pivots };
}

/** The last turn: up on a higher high and a higher low than the bar before, down on a lower high and a lower low. */
export function lastOneBarTurn(bars: readonly Bar[]): "up" | "down" | null {
  for (let i = bars.length - 1; i > 0; i--) {
    const b = bars[i];
    const p = bars[i - 1];
    if (b.h > p.h && b.l > p.l) return "up";
    if (b.h < p.h && b.l < p.l) return "down";
  }
  return null;
}

/** Weeks completed before `sessionDay` (YYYY-MM-DD), from the sessions before it. */
export function completedWeeks(sessions: readonly Bar[], sessionDay: string): Bar[] {
  const thisWeek = mondayOf(sessionDay);
  return weeksFromDaily(sessions.filter((b) => mondayOf(b.t.slice(0, 10)) < thisWeek));
}

export interface MonthBar {
  /** YYYY-MM */
  month: string;
  h: number;
  l: number;
  c: number;
  o: number;
  t: string;
  v: number;
}

/** Calendar months rolled up from sessions, the last one possibly in progress. */
export function monthsOf(sessions: readonly Bar[]): MonthBar[] {
  const out: MonthBar[] = [];
  for (const b of sessions) {
    const month = b.t.slice(0, 7);
    const m = out[out.length - 1];
    if (m && m.month === month) {
      m.h = Math.max(m.h, b.h);
      m.l = Math.min(m.l, b.l);
      m.c = b.c;
      m.v += b.v;
    } else {
      out.push({ month, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    }
  }
  return out;
}
