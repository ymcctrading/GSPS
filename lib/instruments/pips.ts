/**
 * A currency pair's prices in pips, the unit the method's rules are read in for
 * currencies (`gannUnitPrice`, `lib/instruments/spec.ts`: an engineering choice).
 *
 * The scan and the replay were written for prices in dollars and cents: a point
 * scaled to the price, levels rounded to a cent, a cent of slack. At 1.08 all of
 * those are wrong; at 10,800 pips they hold, and a cent is a hundredth of a pip.
 * So the bars are turned into pips on the way in and the plan back into prices on
 * the way out, and no rule between is written twice.
 */

import { pipSize } from "@/lib/instruments/spec";
import type { Bar } from "@/lib/types";

const pipsPerUnit = (symbol: string) => Math.round(1 / pipSize(symbol));

/** A price in pips, clear of floating-point dust. */
export function toPips(symbol: string, price: number): number {
  return Math.round(price * pipsPerUnit(symbol) * 1e4) / 1e4;
}

/** Pips back to a price, on the feed's own tick (a tenth of a pip). */
export function fromPips(symbol: string, pips: number): number {
  return Math.round(pips * 10) / (pipsPerUnit(symbol) * 10);
}

/** Bars in pips. Volume and time are left as they are. */
export function barsInPips(symbol: string, bars: readonly Bar[]): Bar[] {
  const p = (n: number) => toPips(symbol, n);
  return bars.map((b) => ({ t: b.t, o: p(b.o), h: p(b.h), l: p(b.l), c: p(b.c), v: b.v }));
}

/** A price as the market writes it: five decimals, three on a yen pair. */
export function formatPairPrice(symbol: string, price: number): string {
  return price.toFixed(Math.round(Math.log10(pipsPerUnit(symbol))) + 1);
}
