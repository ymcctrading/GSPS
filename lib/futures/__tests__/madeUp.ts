/**
 * Made-up futures markets, built from the same small integer random generator
 * as lib/research/src047p/tests/made_up.py, so both versions of the rules read
 * exactly the same prices without a price file. No market data is read.
 */

import { dayNumber } from "../calendar";
import type { ContractMonth, HourBar } from "../contract";
import { FUTURES_MARKETS } from "../markets";

const SESSIONS = 420;
const HOURS = 5;
const LIFE = 190;
const EVERY = 55;
const START = dayNumber("2010-01-04"); // a Monday

/** mulberry32: 32-bit whole numbers only. */
function dice(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** The i-th weekday from the start. */
export function weekday(i: number): string {
  return new Date((START + 7 * Math.floor(i / 5) + (i % 5)) * 86_400_000).toISOString().slice(0, 10);
}

export function madeUpMarket(symbol: string, seed: number) {
  const j = FUTURES_MARKETS.findIndex((m) => m.symbol === symbol);
  const spec = FUTURES_MARKETS[j];
  const below = dice(seed * 1000 + j);
  const price = (ticks: number) => Number((ticks * spec.tick).toFixed(10));
  const v = 4 + below(12);
  const turn = [30, 14, 7][seed % 3]; // sessions between changes of direction
  const path: number[][] = [];
  let at = 3000 + below(3000);
  let drift = 0;
  for (let i = 0; i < SESSIONS; i++) {
    if (i % turn === 0) drift = below(v + 1) - Math.floor(v / 2);
    const day: number[] = [];
    for (let k = 0; k < HOURS; k++) {
      const step = below(2 * v + 1) + below(2 * v + 1) - 2 * v + drift;
      at += below(40) === 0 ? step * 4 : step;
      day.push(at);
    }
    path.push(day);
  }
  const contracts: ContractMonth[] = [];
  for (let q = 0; q * EVERY < SESSIONS; q++) {
    const a = q * EVERY;
    const off = (below(9) - 4) * v;
    const end = a + LIFE - 1;
    const c: ContractMonth & { hours: (HourBar[] | null)[] } = {
      name: `${symbol}${q}`,
      sessions: [], open: [], high: [], low: [], close: [], volume: [], hours: [],
      lastTrade: weekday(end),
      firstNotice: j % 2 === 1 ? weekday(end - 12) : null,
      tick: q === 2 && j % 5 === 0 ? spec.tick * 2 : undefined,
    };
    let prev = path[a][0] + off;
    for (let i = a; i < Math.min(SESSIONS, a + LIFE); i++) {
      const hours: number[][] = [];
      const allLocked = below(150) === 0;
      const gap = below(30) === 0 ? (below(17) - 8) * v : 0;
      for (let k = 0; k < HOURS; k++) {
        const close = path[i][allLocked ? HOURS - 1 : k] + off;
        const open = prev + below(5) - 2 + (k === 0 ? gap : 0);
        const high = Math.max(open, close) + below(v + 1);
        const low = Math.min(open, close) - below(v + 1);
        const locked = below(60) === 0 || allLocked;
        hours.push(locked ? [close, close, close] : [open, high, low]);
        prev = close;
      }
      const missing = below(100) === 0;
      const dailyOnly = below(80) === 0;
      const lost = below(70);
      const volume = 20 * Math.min(i - a, a + LIFE - 1 - i, 60) + below(200) + 1;
      if (missing && i > a) continue;
      const date = weekday(i);
      c.sessions.push(date);
      c.open.push(price(hours[0][0]));
      c.high.push(price(Math.max(...hours.map((h) => h[1]))));
      c.low.push(price(Math.min(...hours.map((h) => h[2]))));
      c.close.push(price(prev));
      c.volume.push(volume);
      c.hours.push(
        dailyOnly
          ? null
          : hours.flatMap(([open, high, low], k) =>
              k === lost
                ? []
                : [{ hour: dayNumber(date) * 24 + 9 + k, open: price(open), high: price(high), low: price(low) }],
            ),
      );
    }
    contracts.push(c);
  }
  return { spec, contracts };
}

/** Every price of a market added up, to tell a different market from a different rule. */
export function checksum(contracts: ContractMonth[]): number {
  let sum = 0;
  for (const c of contracts) {
    for (const list of [c.open, c.high, c.low, c.close, c.volume]) for (const x of list) sum += x;
    for (const bars of c.hours ?? []) for (const b of bars ?? []) sum += b.hour + b.open + b.high + b.low;
  }
  return sum;
}
