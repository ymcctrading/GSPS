/**
 * The trendline break setups between runs (lib/setups/trendline/engine.ts has
 * the rules): carrying a stored setup forward over the bars closed since it
 * was last read. Pure; the jobs that fetch and store are in `jobs.ts`.
 *
 * A setup is stored with the last bar applied, so a missed run is recovered by
 * the next one: it reads every bar since, in order, and closes out each
 * session it passes ("Cycles as architecture").
 */

import {
  applyBar, closeSession, dayNumber, rescale, startSession,
  FORCE_SESSIONS, SESSION_SLOTS,
  type DaySeries, type SlotBar, type TrendlineState,
} from "@/lib/setups/trendline/engine";
import { equitySession, etDateKey } from "@/lib/market/session";
import { etInstant, sessionCloseAt } from "@/lib/data/timeliness";
import type { Bar } from "@/lib/types";

export interface LiveSetup {
  state: TrendlineState;
  confirmDate: string;
  /** Open time of the last 5-minute bar applied (ISO). */
  lastBar: string;
  /** The last session closed out, and its close: a later split is scaled out by it. */
  closedThrough: string;
  closedThroughPrice: number;
  /** The last price read: the close of the last bar applied, or of the session closed out. */
  lastPrice: number;
  endedOn: string | null;
}

/** A close that moved more than this between two reads of the same session is a split, not a correction. Engineering choice. */
const SPLIT_TOLERANCE = 0.02;
export const sameScale = (stored: number, now: number) => stored > 0 && Math.abs(now / stored - 1) <= SPLIT_TOLERANCE;

const OPEN_MINUTE = 9 * 60 + 30;
const SLOT_MS = 5 * 60_000;

/**
 * Regular-session 5-minute bars, by New York date. Bars must already be closed
 * ones. The regular session (9:30 to 16:00 in New York) never crosses midnight
 * UTC, so its open and close are worked out once a UTC date, not once a bar.
 */
export function bySession(bars: readonly Bar[]): Map<string, SlotBar[]> {
  const out = new Map<string, SlotBar[]>();
  const hours = new Map<string, { open: number; close: number }>();
  for (const b of bars) {
    const ms = Date.parse(b.t);
    if (!Number.isFinite(ms)) continue;
    const day = new Date(ms).toISOString().slice(0, 10);
    let h = hours.get(day);
    if (!h) {
      const open = etInstant(day, OPEN_MINUTE);
      h = equitySession(open) === "regular" ? { open: open.getTime(), close: sessionCloseAt(day).getTime() } : { open: Infinity, close: -Infinity };
      hours.set(day, h);
    }
    if (ms < h.open || ms >= h.close) continue;
    if (![b.o, b.h, b.l, b.c].every((n) => Number.isFinite(n) && n > 0)) continue;
    const list = out.get(day) ?? [];
    list.push({ t: new Date(ms).toISOString(), slot: Math.floor((ms - h.open) / SLOT_MS), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    out.set(day, list);
  }
  return out;
}

/** Daily bars as a series, keeping the sessions `keep` accepts. */
export function daySeries(bars: readonly Bar[], keep: (date: string) => boolean = () => true): DaySeries {
  const s: DaySeries = { dates: [], o: [], h: [], l: [], c: [], v: [] };
  for (const b of bars) {
    const date = etDateKey(new Date(b.t));
    if (!keep(date) || ![b.o, b.h, b.l, b.c].every((n) => Number.isFinite(n) && n > 0)) continue;
    s.dates.push(date);
    s.o.push(b.o);
    s.h.push(b.h);
    s.l.push(b.l);
    s.c.push(b.c);
    s.v.push(Number.isFinite(b.v) ? b.v : 0);
  }
  return s;
}

/** The day's running volume by slot, a slot with no bar carrying the last one. */
export function runningVolume(bars: readonly SlotBar[]): number[] {
  const out = new Array<number>(SESSION_SLOTS).fill(0);
  let sum = 0;
  let j = 0;
  for (let k = 0; k < SESSION_SLOTS; k++) {
    while (j < bars.length && bars[j].slot <= k) sum += bars[j++].v;
    out[k] = sum;
  }
  return out;
}

/** Row 4a's normal volume: the average running volume by slot over the 20 sessions named. Null unless all 20 were read. */
export function usualVolume(sessions: Map<string, SlotBar[]>, dates: readonly string[]): number[] | null {
  const last = dates.slice(-FORCE_SESSIONS);
  if (last.length < FORCE_SESSIONS || last.some((d) => !sessions.get(d)?.length)) return null;
  const sum = new Array<number>(SESSION_SLOTS).fill(0);
  for (const d of last) runningVolume(sessions.get(d)!).forEach((v, i) => (sum[i] += v));
  return sum.map((v) => v / FORCE_SESSIONS);
}

/**
 * The setup carried over every bar since `lastBar`. `daily` holds completed
 * sessions only; `today` is the session in progress, or null. Stops, with the
 * setup as far as it could be read, when a completed session's 5-minute bars
 * are missing: guessing what happened in it is worse than waiting.
 */
export function advance(setup: LiveSetup, daily: DaySeries, sessions: Map<string, SlotBar[]>, today: string | null): { setup: LiveSetup; held: string | null } {
  let cur = setup;
  if (cur.state.phase === "ended") return { setup: cur, held: null };
  const at = daily.dates.indexOf(cur.closedThrough);
  if (at < 0) return { setup: cur, held: `no daily bar for ${cur.closedThrough}` };
  if (!sameScale(cur.closedThroughPrice, daily.c[at])) {
    const factor = daily.c[at] / cur.closedThroughPrice;
    cur = { ...cur, state: rescale(cur.state, factor), closedThroughPrice: daily.c[at], lastPrice: cur.lastPrice * factor };
  }
  const days = daily.dates.slice(at + 1);
  const lastDone = days[days.length - 1] ?? cur.closedThrough;
  if (today && today > lastDone) days.push(today);

  for (let i = 0; i < days.length; i++) {
    const date = days[i];
    const p = at + 1 + i;
    const completed = p < daily.dates.length;
    const all = sessions.get(date) ?? [];
    if (completed && all.length === 0) return { setup: cur, held: `no 5-minute bars for ${date}` };
    let st = cur.state;
    if (date !== cur.confirmDate) st = startSession(st, dayNumber(date) - dayNumber(daily.dates[p - 1]), daily.c[p - 1]);
    let { lastBar, lastPrice } = cur;
    for (const b of all) {
      if (st.phase === "ended") break;
      if (b.t <= lastBar) continue;
      st = applyBar(st, b, date);
      lastBar = b.t;
      lastPrice = b.c;
    }
    if (completed && st.phase !== "ended") st = closeSession(st, daily, p, daily.dates.slice(0, p + 1).filter((d) => d > cur.confirmDate).length);
    cur = {
      ...cur,
      state: st,
      lastBar,
      ...(completed ? { closedThrough: date, closedThroughPrice: daily.c[p], lastPrice: daily.c[p] } : { lastPrice }),
      endedOn: st.phase === "ended" ? date : null,
    };
    if (st.phase === "ended") break;
  }
  return { setup: cur, held: null };
}

/** The last session a finished setup used up: a new break of the same version may start the session after it. */
export function resumeAfter(s: LiveSetup): string {
  return s.state.entry != null && s.endedOn ? s.endedOn : s.confirmDate;
}
