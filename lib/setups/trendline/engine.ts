/**
 * Trendline break setups: the owner-approved rules (his table of 2026-12-28,
 * rows 1 to 10, kept in project files with the frozen reference code this is a
 * port of), as pure functions over closed bars.
 *
 * A stock in a long decline is only watched. When price breaks up through the
 * falling line drawn over its tops, the break has to be confirmed with force;
 * only then is there a buying point, on the dip back to the line or on a new
 * high, with a stop, a first target and the prices that cancel it.
 *
 * Two versions, by tier (`trendlineBreakVersion`, lib/entitlements/policy.ts):
 * "early" confirms on a closed 5-minute bar during the session, "close" on the
 * completed day.
 *
 * It scores nothing and feeds no score, gate or order. The replay and the live
 * jobs call the same functions; `__tests__/engine.test.ts` holds them to the
 * reference code's own output.
 *
 * Three-question basis: 1. Method: ref: SRC-001 (the break after a prolonged
 * decline, the halfway point, the new-high buy) and SRC-004 (the reaction buy
 * after a crossing); the figures marked "owner-approved" are engineering
 * figures he accepted, not the method's. 2. Cycles: no periodicity claim.
 * 3. Hermetic: Cause and Effect (force before action), Rhythm (the swing
 * back) and Polarity (the old ceiling becomes the floor). Law of Creation: the
 * line break and the force behind it are the pair; measured, it is a mixture
 * (no better than random entries), and nothing here may claim otherwise.
 */

import { pricePoint } from "@/lib/gann/pointScale";

/** Sessions the top is looked for in (row 1). */
export const LOOKBACK = 250;
/** The most calendar days those sessions may span: a longer span is a hole in the data. */
export const LOOKBACK_MAX_DAYS = 400;
/** Row 1, L1, owner-approved: the top is at least this many sessions old. */
export const MIN_TOP_AGE = 20;
/** Row 1, L1, owner-approved: the least fall from the top. */
export const MIN_DECLINE = 0.2;
/** Row 7, owner-approved: sessions a break may wait for its confirmation, and a confirmed setup for its buy. */
export const LIVE_SESSIONS = 10;
/** Rows 4a and 4b, L3, owner-approved: volume or range against its 20-session average. */
export const FORCE = 1.5;
export const FORCE_SESSIONS = 20;
/** Sessions each side of a swing top or bottom (row 2). */
export const SWING_SIDE = 3;
/** A gap in the data longer than this ends a setup (a halt, a reused ticker). */
export const MAX_GAP_DAYS = 10;
/** 5-minute slots in a full session. */
export const SESSION_SLOTS = 78;

export type TrendlineVersion = "early" | "close";

/** Completed sessions, oldest first. */
export interface DaySeries {
  dates: string[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
}

/** One closed 5-minute bar of the regular session. */
export interface SlotBar {
  /** ISO open time. */
  t: string;
  /** 0 for the 9:30 bar. */
  slot: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);

/** Swing tops and bottoms: beyond the `SWING_SIDE` sessions on each side. Known only `SWING_SIDE` sessions later. */
export function swings(s: DaySeries): { top: boolean[]; bottom: boolean[] } {
  const n = s.h.length;
  const top = new Array<boolean>(n).fill(false);
  const bottom = new Array<boolean>(n).fill(false);
  for (let i = SWING_SIDE; i < n - SWING_SIDE; i++) {
    let t = true;
    let b = true;
    for (let j = i - SWING_SIDE; j <= i + SWING_SIDE; j++) {
      if (j === i) continue;
      if (s.h[j] >= s.h[i]) t = false;
      if (s.l[j] <= s.l[i]) b = false;
    }
    top[i] = t;
    bottom[i] = b;
  }
  return { top, bottom };
}

export interface FallingLine {
  /** Index of the top the line starts from. */
  from: number;
  price: number;
  /** Dollars a session; always negative. */
  slope: number;
}

export const lineAt = (line: FallingLine, i: number) => line.price + line.slope * (i - line.from);

/**
 * Rows 1 and 2: the falling line for session `d`, from the sessions before it
 * only. The highest high of the last 250 sessions, at least 20 sessions old
 * with a fall of at least 20% since, through the later swing top that gives
 * the shallowest line. Null when the stock is not in such a decline.
 */
export function fallingLine(s: DaySeries, top: boolean[], d: number, date: string): FallingLine | null {
  if (d < LOOKBACK || dayNumber(date) - dayNumber(s.dates[d - LOOKBACK]) > LOOKBACK_MAX_DAYS) return null;
  let a = d - LOOKBACK;
  for (let i = a; i < d; i++) if (s.h[i] >= s.h[a]) a = i;
  if (d - a < MIN_TOP_AGE) return null;
  let low = s.h[a];
  for (let i = a; i < d; i++) low = Math.min(low, s.l[i]);
  if (low > (1 - MIN_DECLINE) * s.h[a]) return null;
  let slope = -Infinity;
  for (let i = a + 1; i < d - SWING_SIDE; i++) if (top[i]) slope = Math.max(slope, (s.h[i] - s.h[a]) / (i - a));
  if (!(slope < 0) || slope === -Infinity) return null;
  return { from: a, price: s.h[a], slope };
}

/** What one session needs to know before it opens, to be read for a confirmed break. Plain data: it is stored overnight. */
export interface SearchContext {
  /** The line's price this session. */
  line: number;
  /** The line's price on the day of the break, frozen from then on (row 5). */
  lineAtBreak: number;
  /** True when no break has happened yet: this session would be the break day. */
  breakDay: boolean;
  /** The highest price from the break through yesterday; 0 on a break day. */
  highSinceBreak: number;
  avgRange: number;
  avgVolume: number;
  /** Row 4c: the halfway point of the last move down. */
  halfway: number;
  /** The highest price since the decline's low, through yesterday. */
  highSinceLow: number;
  /** Swing tops already complete, for the first target (row 9). */
  tops: number[];
  /** The session before, for matching stored data to fresh bars. */
  priorDate: string;
  priorClose: number;
}

/**
 * Rows 1 to 3 and 4c for session `k`, reading the sessions before it only
 * (`k` may be `s.dates.length`: the session still to come). Walks the breaks
 * from `from` on: a break is a session trading over the line after a close at
 * or under it, and it stays live for ten sessions while each closes over the
 * line. Null when there is no line to watch and no break still live.
 *
 * `from` is the first session a new break may start on: the one after the
 * last setup of the same version ended.
 */
export function searchContext(s: DaySeries, k: number, date: string, from = 0, swing = swings(s)): SearchContext | null {
  const { top } = swing;
  let d = Math.max(from, LOOKBACK);
  while (d <= k) {
    const day = d === k ? date : s.dates[d];
    const line = fallingLine(s, top, d, day);
    if (!line || s.c[d - 1] > lineAt(line, d - 1)) {
      d++;
      continue;
    }
    if (d === k) return contextOf(s, top, line, k, k);
    if (s.h[d] <= lineAt(line, d)) {
      d++;
      continue;
    }
    let i = d;
    while (i < Math.min(d + LIVE_SESSIONS, k) && s.c[i] > lineAt(line, i)) i++;
    if (i === k && k < d + LIVE_SESSIONS) return contextOf(s, top, line, d, k);
    // Ended: on a close at or under the line (that session is spent), or after ten sessions.
    d = i < d + LIVE_SESSIONS ? i + 1 : i;
  }
  return null;
}

function contextOf(s: DaySeries, top: boolean[], line: FallingLine, broke: number, k: number): SearchContext {
  let high = 0;
  for (let i = broke; i < k; i++) high = Math.max(high, s.h[i]);
  let range = 0;
  let volume = 0;
  for (let i = k - FORCE_SESSIONS; i < k; i++) {
    range += s.h[i] - s.l[i];
    volume += s.v[i];
  }
  // Row 4c: the last swing top before the decline's lowest price, and that price.
  let b = line.from;
  for (let i = line.from; i < k; i++) if (s.l[i] < s.l[b]) b = i;
  let t = line.from;
  for (let i = b - 1; i > line.from; i--) {
    if (top[i] && i + SWING_SIDE < k) {
      t = i;
      break;
    }
  }
  let sinceLow = 0;
  for (let i = b + 1; i < k; i++) sinceLow = Math.max(sinceLow, s.h[i]);
  const tops: number[] = [];
  for (let i = Math.max(0, k - LOOKBACK); i < k - SWING_SIDE; i++) if (top[i]) tops.push(s.h[i]);
  return {
    line: lineAt(line, k),
    lineAtBreak: lineAt(line, broke),
    breakDay: broke === k,
    highSinceBreak: high,
    avgRange: range / FORCE_SESSIONS,
    avgVolume: volume / FORCE_SESSIONS,
    halfway: (s.h[t] + s.l[b]) / 2,
    highSinceLow: sinceLow,
    tops,
    priorDate: s.dates[k - 1],
    priorClose: s.c[k - 1],
  };
}

export interface Confirmation {
  /** Index of the confirming bar in the bars passed (0 for the "close" version). */
  bar: number;
  /** The highest price since the break, the confirming bar included (row 6). */
  high: number;
}

/**
 * Row 4a with 4c: the first closed 5-minute bar over the line with force. The
 * bars are the session's own, from its first. `volumeAt` is the 20-session
 * average of the day's volume by each slot; pass null when it has not been
 * read, and "volume" comes back if a bar would need it.
 */
export function confirmEarly(ctx: SearchContext, bars: readonly SlotBar[], volumeAt: readonly number[] | null): Confirmation | "volume" | null {
  let hi = ctx.highSinceBreak;
  let dayHigh = 0;
  let dayLow = Infinity;
  let volume = 0;
  let volumeNeeded = false;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    dayHigh = Math.max(dayHigh, b.h);
    dayLow = Math.min(dayLow, b.l);
    volume += b.v;
    if (!ctx.breakDay || b.h > ctx.line) hi = Math.max(hi, b.h);
    if (!(b.c > ctx.line) || Math.max(ctx.highSinceLow, dayHigh) < ctx.halfway) continue;
    const wide = dayHigh - dayLow >= FORCE * ctx.avgRange;
    const usual = volumeAt?.[b.slot];
    const heavy = usual != null && usual > 0 && volume >= FORCE * usual;
    if (!wide && !volumeAt) volumeNeeded = true;
    // An earlier bar may have confirmed on volume: settle that before a later one is taken.
    if (wide && volumeNeeded) return "volume";
    if (wide || heavy) return { bar: i, high: hi };
  }
  return volumeNeeded ? "volume" : null;
}

/** Row 4b with 4c: the completed day closes over the line, in the upper half of its range, with force. */
export function confirmClose(ctx: SearchContext, day: { h: number; l: number; c: number; v: number }): Confirmation | null {
  if (!(day.c > ctx.line) || day.c < (day.h + day.l) / 2) return null;
  const force = day.h - day.l >= FORCE * ctx.avgRange || (ctx.avgVolume > 0 && day.v >= FORCE * ctx.avgVolume);
  if (!force || Math.max(ctx.highSinceLow, day.h) < ctx.halfway) return null;
  return { bar: 0, high: Math.max(ctx.highSinceBreak, day.h) };
}

/** Row 9: the nearest earlier swing top that pays at least the risk, or null. */
export function firstTarget(entry: number, stop: number, tops: readonly number[]): number | null {
  const need = entry + (entry - stop);
  let best: number | null = null;
  for (const t of tops) if (t >= need && (best == null || t < best)) best = t;
  return best;
}

export type EndReason =
  /** Never bought. */
  | "expired"
  | "target_first"
  | "closed_back"
  | "no_target"
  | "opened_under_stop"
  | "data_gap"
  /** Bought, then sold. */
  | "stop"
  | "raised_stop"
  | "fell_back";

/** A confirmed setup, from its confirmation to its end. Plain data: it is stored between runs. */
export interface TrendlineState {
  phase: "waiting" | "open" | "ended";
  /** The broken line's price on the day of the break. */
  lineAtBreak: number;
  /** Row 5: the pullback buy. */
  dip: number;
  /** Row 6: the new-high buy. */
  newHigh: number;
  /** Row 8. */
  stop: number;
  /** Rows 7 and 8b: a day closing at or under this cancels the setup, or sells it before the first target. */
  cancelClose: number;
  /** Row 9 for the pullback buy, then for the buy that was made; null when no earlier top pays its risk. */
  target: number | null;
  /** Row 9 for the new-high buy; null when no earlier top pays its risk. */
  newHighTarget: number | null;
  tops: number[];
  /** Completed sessions since the confirming one. */
  sessions: number;
  entry: number | null;
  boughtOn: "dip" | "newHigh" | null;
  filledOn: string | null;
  /** The stop in force: the first stop, then raised (row 10). */
  stopNow: number;
  halfSold: boolean;
  /** The first half's sale price. */
  halfPrice: number | null;
  /** The gain has equalled the risk once: from the next bar the stop is at least the entry. */
  protecting: boolean;
  lastBottom: number | null;
  /** Row 8b: sell at the next session's open. */
  sellAtOpen: boolean;
  exit: number | null;
  ended: EndReason | null;
}

/**
 * Rows 5 to 9 at the confirmation. `target` is null when no earlier top pays
 * the pullback buy's risk; then none pays the new high's either, and there is
 * no first target to show a member, so the live jobs don't offer it
 * (`offerable`). The reference code waits all the same, for a gap down that
 * buys lower and makes a target pay.
 */
export function openSetup(ctx: SearchContext, c: Confirmation): TrendlineState {
  const point = pricePoint(ctx.lineAtBreak);
  const stop = ctx.lineAtBreak - 3 * point;
  const dip = ctx.lineAtBreak + point;
  const newHigh = c.high + 0.01;
  const target = firstTarget(dip, stop, ctx.tops);
  return {
    phase: "waiting",
    lineAtBreak: ctx.lineAtBreak,
    dip,
    newHigh,
    stop,
    cancelClose: ctx.lineAtBreak - point,
    target,
    newHighTarget: firstTarget(newHigh, stop, ctx.tops),
    tops: ctx.tops,
    sessions: 0,
    entry: null,
    boughtOn: null,
    filledOn: null,
    stopNow: stop,
    halfSold: false,
    halfPrice: null,
    protecting: false,
    lastBottom: null,
    sellAtOpen: false,
    exit: null,
    ended: null,
  };
}

/** A member is shown an entry, a stop and a first target, or nothing. */
export const offerable = (st: TrendlineState) => st.target != null;

const end = (st: TrendlineState, ended: EndReason, exit: number | null = null): TrendlineState => ({ ...st, phase: "ended", ended, exit });

/** Before a session's first bar: a long hole in the data ends the setup, at the last close when it was bought. */
export function startSession(st: TrendlineState, gapDays: number, priorClose: number): TrendlineState {
  if (st.phase === "ended" || gapDays <= MAX_GAP_DAYS) return st;
  return end(st, "data_gap", st.phase === "open" ? priorClose : null);
}

/**
 * One closed 5-minute bar after the confirming one. Rows 5, 6 and 7 while the
 * buy waits, rows 8, 9 and 10 once it is made. Where one bar touches both
 * buys, the dearer one counts; where it touches the stop and the target, the
 * stop does.
 *
 * `targetTouchCancels`: row 7 cancels when price reaches the first target
 * before the buy. The reference code cancelled only on a bar that opened
 * there; the table's words are followed, and the reference's reading is kept
 * for the test that compares the two.
 */
export function applyBar(st: TrendlineState, bar: Pick<SlotBar, "o" | "h" | "l">, date: string, opts: { targetTouchCancels?: boolean } = {}): TrendlineState {
  if (st.phase === "ended") return st;
  if (st.phase === "waiting") {
    if (bar.o <= st.dip) return buy(st, bar.o, "dip", bar, date);
    if (st.target != null && bar.o >= st.target) return end(st, "target_first");
    if (bar.o >= st.newHigh) return buy(st, bar.o, "newHigh", bar, date);
    if (bar.h >= st.newHigh) return buy(st, st.newHigh, "newHigh", bar, date);
    if (bar.l <= st.dip) return buy(st, st.dip, "dip", bar, date);
    if ((opts.targetTouchCancels ?? true) && st.target != null && bar.h >= st.target) return end(st, "target_first");
    return st;
  }
  if (st.sellAtOpen) return end(st, "fell_back", bar.o);
  const entry = st.entry!;
  const next = { ...st };
  if (next.protecting) next.stopNow = Math.max(next.stopNow, entry);
  const reason: EndReason = next.stopNow > next.stop ? "raised_stop" : "stop";
  if (bar.o <= next.stopNow) return end(next, reason, bar.o);
  if (bar.l <= next.stopNow) return end(next, reason, next.stopNow);
  if (!next.halfSold && next.target != null && bar.h >= next.target) {
    next.halfSold = true;
    next.halfPrice = Math.max(bar.o, next.target);
  }
  if (bar.h >= entry + (entry - next.stop)) next.protecting = true;
  return next;
}

function buy(st: TrendlineState, price: number, on: "dip" | "newHigh", bar: Pick<SlotBar, "l">, date: string): TrendlineState {
  // A gap through the stop is no buy, and neither is a price with no target that pays its risk.
  if (price <= st.stop) return end(st, "opened_under_stop");
  const target = firstTarget(price, st.stop, st.tops);
  if (target == null) return end(st, "no_target");
  const open: TrendlineState = { ...st, phase: "open", entry: price, boughtOn: on, filledOn: date, target, tops: [] };
  return bar.l <= st.stop ? end(open, "stop", st.stop) : open;
}

/**
 * After session `p` has closed: rows 7 and 8b on its close, and row 10's raise
 * under a swing bottom its bars completed. `s` holds the sessions through `p`
 * at least.
 */
export function closeSession(st: TrendlineState, s: DaySeries, p: number, sessionsSinceConfirm: number): TrendlineState {
  if (st.phase === "ended") return st;
  if (st.phase === "waiting") {
    if (s.c[p] <= st.cancelClose) return end(st, "closed_back");
    if (sessionsSinceConfirm >= LIVE_SESSIONS) return end(st, "expired");
    return { ...st, sessions: sessionsSinceConfirm };
  }
  const next = { ...st, sessions: sessionsSinceConfirm };
  if (!next.halfSold && s.c[p] <= next.cancelClose) {
    next.sellAtOpen = true;
    return next;
  }
  if (next.protecting) {
    next.stopNow = Math.max(next.stopNow, next.entry!);
    const k = p - SWING_SIDE;
    if (k >= 0 && s.dates[k] > next.filledOn! && isSwingBottom(s, k) && s.l[k] > (next.lastBottom ?? -1)) {
      next.lastBottom = s.l[k];
      next.stopNow = Math.max(next.stopNow, s.l[k] - pricePoint(s.l[k]));
    }
  }
  return next;
}

function isSwingBottom(s: DaySeries, k: number): boolean {
  if (k < SWING_SIDE || k + SWING_SIDE >= s.l.length) return false;
  for (let j = k - SWING_SIDE; j <= k + SWING_SIDE; j++) if (j !== k && s.l[j] <= s.l[k]) return false;
  return true;
}

/** Every stored price multiplied by `factor`, after a split rescaled the bars. */
export function rescale(st: TrendlineState, factor: number): TrendlineState {
  const x = (n: number) => n * factor;
  const y = (n: number | null) => (n == null ? null : n * factor);
  return {
    ...st,
    lineAtBreak: x(st.lineAtBreak),
    dip: x(st.dip),
    newHigh: x(st.newHigh),
    stop: x(st.stop),
    cancelClose: x(st.cancelClose),
    target: y(st.target),
    newHighTarget: y(st.newHighTarget),
    tops: st.tops.map(x),
    entry: y(st.entry),
    stopNow: x(st.stopNow),
    halfPrice: y(st.halfPrice),
    lastBottom: y(st.lastBottom),
    exit: y(st.exit),
  };
}
