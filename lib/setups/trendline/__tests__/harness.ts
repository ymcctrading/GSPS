/**
 * Runs the trendline engine over a whole 5-minute history the way the frozen
 * reference code does, one position a stock, so the two can be compared.
 * Test support only.
 */
import {
  applyBar, closeSession, confirmClose, confirmEarly, dayNumber, offerable, openSetup, searchContext, startSession, swings,
  FORCE_SESSIONS, LOOKBACK, SESSION_SLOTS,
  type DaySeries, type SlotBar, type TrendlineState, type TrendlineVersion,
} from "../engine";
import { runningVolume } from "../live";
import { etInstant } from "@/lib/data/timeliness";
import { isEarlyClose, isMarketHoliday } from "@/lib/market/calendar";

export interface Bars5 { days: string[]; bars: SlotBar[][] }

export interface HarnessTrade {
  confirm: number;
  /** Bar number across the whole history; -1 when nothing was bought. */
  fillBar: number;
  entry: number;
  exitBar: number;
  net: number;
  state: TrendlineState;
  /** False when no earlier top paid the pullback buy's risk, so a member was never shown it. */
  offered: boolean;
}

const COST = 0.001;

export function toDays(b: Bars5): DaySeries {
  const s: DaySeries = { dates: b.days, o: [], h: [], l: [], c: [], v: [] };
  for (const d of b.bars) {
    s.o.push(d[0].o);
    s.h.push(Math.max(...d.map((x) => x.h)));
    s.l.push(Math.min(...d.map((x) => x.l)));
    s.c.push(d[d.length - 1].c);
    s.v.push(d.reduce((a, x) => a + x.v, 0));
  }
  return s;
}

export function netOf(st: TrendlineState, lastPrice: number): number {
  const e = st.entry!;
  const rest = st.exit ?? lastPrice;
  return (st.halfSold ? 0.5 * (st.halfPrice! / e - 1) + 0.5 * (rest / e - 1) : rest / e - 1) - 2 * COST;
}

export function runHistory(b: Bars5, version: TrendlineVersion, opts: { targetTouchCancels?: boolean } = {}): HarnessTrade[] {
  const s = toDays(b);
  const n = s.c.length;
  const sw = swings(s);
  const cum = b.bars.map(runningVolume);
  const start: number[] = [0];
  for (const d of b.bars) start.push(start[start.length - 1] + d.length);
  const out: HarnessTrade[] = [];
  let from = LOOKBACK;
  for (let k = LOOKBACK; k < n - 1; k++) {
    if (k < from) continue;
    const ctx = searchContext(s, k, s.dates[k], from, sw);
    if (!ctx || s.h[k] <= ctx.line) continue;
    const at = Array.from({ length: SESSION_SLOTS }, (_, x) => {
      let z = 0;
      for (let j = k - FORCE_SESSIONS; j < k; j++) z += cum[j][x];
      return z / FORCE_SESSIONS;
    });
    const c = version === "early" ? confirmEarly(ctx, b.bars[k], at) : confirmClose(ctx, { h: s.h[k], l: s.l[k], c: s.c[k], v: s.v[k] });
    if (!c || c === "volume") continue;
    let st = openSetup(ctx, c);
    const offered = offerable(st);
    from = k + 1;
    let fillBar = -1;
    let exitBar = -1;
    let lastBar = -1;
    for (let d = k; d < n && st.phase !== "ended"; d++) {
      if (d > k) st = startSession(st, dayNumber(s.dates[d]) - dayNumber(s.dates[d - 1]), s.c[d - 1]);
      if (st.phase === "ended") { exitBar = start[d] - 1; break; }
      const first: number = d === k ? (version === "early" ? c.bar + 1 : b.bars[k].length) : 0;
      for (let i: number = first; i < b.bars[d].length; i++) {
        const was: string = st.phase;
        st = applyBar(st, b.bars[d][i], s.dates[d], opts);
        lastBar = start[d] + i;
        if (was === "waiting" && st.entry != null) fillBar = lastBar;
        if (st.phase === "ended") { exitBar = lastBar; break; }
      }
      if (st.phase !== "ended") st = closeSession(st, s, d, d - k);
    }
    const bought = st.entry != null;
    if (bought && exitBar < 0) exitBar = lastBar;
    out.push({ confirm: k, fillBar, entry: st.entry ?? 0, exitBar, net: bought ? netOf(st, s.c[n - 1]) : 0, state: st, offered });
    if (bought) {
      let d = 0;
      while (start[d + 1] <= exitBar) d++;
      from = Math.max(d + 1, k + 1);
    }
  }
  return out;
}

/** A made-up price path of 5-minute bars, the same on every run (no market data). */
export function madeUpBars(seed: number, sessions: number): Bars5 {
  let x = seed >>> 0;
  const rnd = () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
  const days: string[] = [];
  const bars: SlotBar[][] = [];
  let p = 40 + 200 * rnd();
  let drift = 0;
  const day = new Date("2024-01-01T00:00:00Z");
  while (days.length < sessions) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    const date = day.toISOString().slice(0, 10);
    if (isMarketHoliday(date) || isEarlyClose(date)) continue;
    if (days.length % 40 === 0) drift = (rnd() - 0.62) * 0.0004;
    const busy = rnd() < 0.15 ? 2.5 : 1;
    p *= 1 + (rnd() - 0.5) * 0.02;
    const one: SlotBar[] = [];
    for (let slot = 0; slot < SESSION_SLOTS; slot++) {
      if (rnd() < 0.01 && slot > 0) continue; // a slot with no trade
      const o = p;
      const c = Math.max(1, o * (1 + drift + (rnd() - 0.5) * 0.006 * busy));
      const r = (v: number) => Math.round(v * 100) / 100;
      const min = 570 + slot * 5;
      one.push({
        t: etInstant(date, min).toISOString(),
        slot, o: r(o), h: r(Math.max(o, c) * (1 + rnd() * 0.0015)), l: r(Math.min(o, c) * (1 - rnd() * 0.0015)), c: r(c),
        v: Math.round((500 + 1000 * rnd()) * busy),
      });
      p = c;
    }
    days.push(date);
    bars.push(one);
  }
  return { days, bars };
}
