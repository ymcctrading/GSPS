import type { ForexBar } from "@/lib/data/oandaCandles";
import { fxTradeDate, isFxOpen } from "@/lib/market/fxSession";

/** A random number maker that gives the same numbers every run. */
export function seeded(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Invented 15-minute bars while the currency market is open. `spread` is bid to ask. */
export function inventedBars(from: string, to: string, opts: { start?: number; spread?: number; seed?: number; step?: number } = {}): ForexBar[] {
  const { start = 1.1, spread = 0.0002, seed = 1, step = 0.0011 } = opts;
  const random = seeded(seed);
  const at = (n: number) => Math.round(n * 1e5) / 1e5;
  const shift = (b: { o: number; h: number; l: number; c: number }, by: number) => ({ o: b.o + by, h: b.h + by, l: b.l + by, c: b.c + by });
  const out: ForexBar[] = [];
  let c = start;
  for (let ms = Date.parse(from); ms < Date.parse(to); ms += 900_000) {
    if (!isFxOpen(new Date(ms))) continue;
    const o = c;
    c = at(o * (1 + (random() - 0.5) * step));
    const mid = { o, h: at(Math.max(o, c) + random() * 0.0003), l: at(Math.min(o, c) - random() * 0.0003), c };
    out.push({ t: new Date(ms).toISOString(), ...mid, v: 100, bid: shift(mid, -spread / 2), ask: shift(mid, spread / 2) });
  }
  return out;
}

/** Whole daily bars from intraday ones, dated as the feed's client dates them. */
export function daysOf(bars: readonly ForexBar[]): ForexBar[] {
  const join = <T extends { h: number; l: number; c: number }>(a: T, b: T) => ({ ...a, h: Math.max(a.h, b.h), l: Math.min(a.l, b.l), c: b.c });
  const out = new Map<string, ForexBar>();
  for (const b of bars) {
    const day = fxTradeDate(new Date(b.t));
    const d = out.get(day);
    out.set(day, d ? { ...join(d, b), v: d.v + b.v, bid: join(d.bid, b.bid), ask: join(d.ask, b.ask) } : { ...b, t: `${day}T05:00:00.000Z` });
  }
  return [...out.values()];
}
