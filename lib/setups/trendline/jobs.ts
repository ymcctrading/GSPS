/**
 * The two scheduled passes behind the trendline break setups. Neither is on a
 * member's path, and neither places or suggests an order.
 *
 * - `runSessionPass`: every 5 minutes of the regular session. Looks for the
 *   earlier confirmation on closed 5-minute bars, and carries every live setup
 *   of both versions forward.
 * - `runNightlyPass`: after the close. Finishes the session, looks for the
 *   safer confirmation on the completed day, and works out the watch list for
 *   the next session.
 *
 * Both rebuild what they need from the charts, and a setup keeps the last bar
 * applied, so a missed run is made up by the next one. Only a new confirmation
 * is not: one in a session whose evening pass never ran is left out, since its
 * buy may already have come and gone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { MarketDataProvider } from "@/lib/data/provider";
import type { Bar } from "@/lib/types";
import { barsQueryEnd, closedShortBars, sessionCloseAt } from "@/lib/data/timeliness";
import { equitySession, etDateKey } from "@/lib/market/session";
import {
  closeSession, confirmClose, confirmEarly, dayNumber, offerable, openSetup, searchContext, swings, FORCE_SESSIONS, MAX_GAP_DAYS,
  type DaySeries, type SlotBar, type TrendlineState,
} from "@/lib/setups/trendline/engine";
import { advance, bySession, daySeries, sameScale, usualVolume, type LiveSetup } from "@/lib/setups/trendline/live";
import { insertSetups, readLiveSetups, readResumeAfter, readWatch, keepVolumes, replaceWatch, updateSetups, type SetupRow, type WatchRow } from "@/lib/setups/trendline/store";

const DAY_MS = 86_400_000;
/** Calendar days of daily bars the nightly pass reads: the 250-session lookback and about 100 sessions to walk. */
const HISTORY_DAYS = 520;
const HISTORY_READ_PART = 100;
/** Calendar days of daily bars the session pass reads: 20 sessions and room for holidays. */
const RECENT_DAYS = 40;

type Batch = NonNullable<MarketDataProvider["fetchBarsBatch"]>;

export interface PassResult {
  day: string | null;
  live: number;
  moved: number;
  confirmed: number;
  held: string[];
}

interface Feed {
  daily(symbols: string[], days: number): Promise<Map<string, Bar[]>>;
  short(symbols: string[], from: Date): Promise<Map<string, Map<string, SlotBar[]>>>;
}

/**
 * `afterClose` reads the daily bars from every exchange, as the rules were
 * tested on: over 100 sessions of the scan universe to 2026-12-28, 19% of the
 * safer confirmations those bars give were missing on the one-exchange bars,
 * and 29% of the one-exchange ones were not there on the full bars.
 */
export function feedOf(provider: MarketDataProvider, now: Date, afterClose = false): Feed {
  const batch = provider.fetchBarsBatch!.bind(provider) as Batch;
  const end = () => barsQueryEnd({ assetClass: "us_equity", isLive: provider.isLive, source: provider.name, now: now.getTime() });
  const upper = <T>(m: Map<string, T>) => new Map([...m].map(([s, v]) => [s.toUpperCase(), v]));
  return {
    async daily(symbols, days) {
      if (symbols.length === 0) return new Map();
      const start = new Date(now.getTime() - days * DAY_MS);
      if (afterClose && provider.fetchFullTapeDaily) return upper(await provider.fetchFullTapeDaily(symbols, start, now));
      return upper(await batch(symbols, "1Day", start, end(), "us_equity"));
    },
    async short(symbols, from) {
      if (symbols.length === 0) return new Map();
      const requestedAt = Math.min(Date.now(), now.getTime());
      // Only a bar from the last hour can still be forming.
      const recent = requestedAt - 60 * 60_000;
      const got = await batch(symbols, "5Min", from, end(), "us_equity");
      return new Map(
        [...upper(got)].map(([s, bars]) => {
          const cut = bars.findIndex((b) => Date.parse(b.t) >= recent);
          const settled = cut < 0 ? bars : [...bars.slice(0, cut), ...closedShortBars(bars.slice(cut), "5Min", "us_equity", requestedAt)];
          return [s, bySession(settled)];
        }),
      );
    },
  };
}

const VOLUME_READ_PART = 20;

/** Each stock's normal volume by slot, over the last 20 of the sessions given. A stock short of 20 is left out. */
async function usualVolumes(feed: Feed, need: { symbol: string; dates: string[] }[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  const full = need.filter((n) => n.dates.length >= FORCE_SESSIONS);
  if (full.length === 0) return out;
  const from = full.map((n) => n.dates[n.dates.length - FORCE_SESSIONS]).sort()[0];
  // A part at a time: 20 sessions of 5-minute bars for every stock at once is more than a small server should hold.
  for (let i = 0; i < full.length; i += VOLUME_READ_PART) {
    const part = full.slice(i, i + VOLUME_READ_PART);
    const bars = await feed.short(part.map((n) => n.symbol), new Date(`${from}T00:00:00Z`));
    for (const n of part) {
      const usual = usualVolume(bars.get(n.symbol) ?? new Map(), n.dates);
      if (usual) out.set(n.symbol, usual.map(Math.round));
    }
  }
  return out;
}

/**
 * Stocks whose normal volume the session pass may still read itself, a pass:
 * the ones the evening's read-ahead didn't expect at their line. The rest wait
 * for the next pass, which reads the whole session again, so a confirmation is
 * found late, never lost. Engineering choice, to leave the data plan's requests
 * a minute to the members' own scans.
 */
const VOLUME_READS_A_PASS = 15;
/** And the ones read ahead at night: each costs about one request, of the plan's 200 a minute. */
const VOLUME_READS_A_NIGHT = 60;

/**
 * A new setup as it is recorded. One with no first target can't be shown, and
 * one confirmed with price already at or over its first target is row 7's
 * cancel before it starts (a long run since the break): both are kept, so the
 * break is spent, and ended at once.
 */
export function atConfirmation(st: TrendlineState, price: number): TrendlineState {
  if (!offerable(st)) return { ...st, phase: "ended", ended: "no_target" };
  return price >= st.target! ? { ...st, phase: "ended", ended: "target_first" } : st;
}

/**
 * One pass over session `day`. With `closed` true the session is over and its
 * daily bar final, so each setup is closed out on it too.
 */
async function pass(db: SupabaseClient, feed: Feed, day: string, closed: boolean, now: Date): Promise<PassResult> {
  const [rows, watch] = await Promise.all([readLiveSetups(db), readWatch(db)]);
  const busy = new Set(rows.filter((r) => r.version === "early").map((r) => r.symbol));
  const watched = watch.filter((w) => !busy.has(w.symbol));
  const symbols = [...new Set([...rows.map((r) => r.symbol), ...watched.map((w) => w.symbol)])];
  const result: PassResult = { day, live: rows.length, moved: 0, confirmed: 0, held: [] };
  if (symbols.length === 0) return result;

  const dailyBars = await feed.daily(symbols, RECENT_DAYS);
  const done = (date: string) => (closed ? date <= day : date < day);

  // 1. The setups already confirmed.
  if (rows.length > 0) {
    const from = new Date(Math.min(...rows.map((r) => Date.parse(r.setup.lastBar))));
    const short = await feed.short([...new Set(rows.map((r) => r.symbol))], from);
    const changed: SetupRow[] = [];
    for (const r of rows) {
      const moved = advance(r.setup, daySeries(dailyBars.get(r.symbol) ?? [], done), short.get(r.symbol) ?? new Map(), closed ? null : day);
      if (moved.held) {
        result.held.push(`${r.symbol}: ${moved.held}`);
        // Unreadable for longer than a gap in the data may last: ended, as such a gap ends it.
        if (dayNumber(day) - dayNumber(moved.setup.closedThrough) > MAX_GAP_DAYS) {
          moved.setup = { ...moved.setup, endedOn: day, state: { ...moved.setup.state, phase: "ended", ended: "data_gap", exit: moved.setup.state.entry != null ? moved.setup.closedThroughPrice : null } };
        }
      }
      if (JSON.stringify(moved.setup) !== JSON.stringify(r.setup)) changed.push({ ...r, setup: moved.setup });
    }
    result.moved = await updateSetups(db, changed, now);
  }

  // 2. The earlier confirmation, on the watch list worked out after the last close.
  const over = watched.filter((w) => {
    const bars = dailyBars.get(w.symbol) ?? [];
    const current = bars.find((b) => etDateKey(new Date(b.t)) === day);
    const past = daySeries(bars, (d) => d < day);
    const n = past.dates.length;
    // The list must have been worked out on the session just before, at today's price scale.
    if (!current || n === 0 || past.dates[n - 1] !== w.context.priorDate || !sameScale(w.context.priorClose, past.c[n - 1])) return false;
    return current.h > w.context.line;
  });
  if (over.length > 0) {
    const short = await feed.short(over.map((w) => w.symbol), new Date(`${day}T00:00:00Z`));
    const read = (w: WatchRow) => short.get(w.symbol)?.get(day) ?? [];
    const pastDates = (symbol: string) => daySeries(dailyBars.get(symbol) ?? [], (d) => d < day).dates;
    const need = over.filter((w) => confirmEarly(w.context, read(w), null) === "volume");
    const unread = need.filter((w) => !w.usualVolume).slice(0, VOLUME_READS_A_PASS);
    const late = await usualVolumes(feed, unread.map((w) => ({ symbol: w.symbol, dates: pastDates(w.symbol) })));
    const usual = new Map(need.flatMap((w) => (w.usualVolume ?? late.get(w.symbol) ? [[w.symbol, (w.usualVolume ?? late.get(w.symbol))!] as const] : [])));
    if (late.size > 0) await keepVolumes(db, late);
    const fresh = [];
    for (const w of over) {
      const bars = read(w);
      const needed = need.includes(w);
      if (needed && !usual.has(w.symbol)) {
        // Volume can't be judged: a move wide enough on its own could still confirm, but later than it should.
        result.held.push(`${w.symbol}: no 20-session volume`);
        continue;
      }
      const c = confirmEarly(w.context, bars, usual.get(w.symbol) ?? null);
      if (!c || c === "volume") continue;
      const at = bars[c.bar];
      const st = atConfirmation(openSetup(w.context, c), at.c);
      let setup: LiveSetup = {
        state: st,
        confirmDate: day,
        lastBar: at.t,
        closedThrough: w.context.priorDate,
        closedThroughPrice: w.context.priorClose,
        lastPrice: at.c,
        endedOn: st.phase === "ended" ? day : null,
      };
      setup = advance(setup, daySeries(dailyBars.get(w.symbol) ?? [], done), new Map([[day, bars]]), closed ? null : day).setup;
      fresh.push({ symbol: w.symbol, version: "early" as const, confirmedAt: new Date(Date.parse(at.t) + 5 * 60_000).toISOString(), setup });
    }
    result.confirmed = fresh.length;
    await insertSetups(db, fresh, now);
  }
  return result;
}

/** The pass during the session. Does nothing outside it, but for the first minutes after the close, when the last bar settles. */
export async function runSessionPass(db: SupabaseClient, provider: MarketDataProvider, now: Date): Promise<PassResult> {
  const day = etDateKey(now);
  const session = equitySession(now);
  const justClosed = session === "post" && now.getTime() - sessionCloseAt(day).getTime() < 10 * 60_000;
  if (session !== "regular" && !justClosed) return { day: null, live: 0, moved: 0, confirmed: 0, held: [] };
  return pass(db, feedOf(provider, now), day, false, now);
}

export interface NightlyResult extends PassResult {
  read: number;
  closeConfirmed: number;
  watching: number;
}

/** The pass after the close, over the whole scan universe. */
export async function runNightlyPass(db: SupabaseClient, provider: MarketDataProvider, universe: readonly string[], now: Date): Promise<NightlyResult> {
  const feed = feedOf(provider, now, true);
  const today = etDateKey(now);
  const session = equitySession(now);
  const running = session === "pre" || session === "regular";
  const series = new Map<string, DaySeries>();
  // A part at a time, keeping only the numbers: the whole read at once took
  // about 190 MB, more than the smallest host (512 MB) can spare; this way under 90.
  for (let i = 0; i < universe.length; i += HISTORY_READ_PART) {
    const part = await feed.daily(universe.slice(i, i + HISTORY_READ_PART), HISTORY_DAYS);
    for (const [s, bars] of part) series.set(s, daySeries(bars, (d) => (running ? d < today : d <= today)));
  }
  let basis = "";
  for (const s of series.values()) if ((s.dates[s.dates.length - 1] ?? "") > basis) basis = s.dates[s.dates.length - 1];
  if (!basis) throw new Error("no daily bars were returned");

  // Finish the session first: its last bars, its close, and any earlier confirmation still unread.
  const finished = await pass(db, feed, basis, true, now);

  const live = new Set((await readLiveSetups(db)).map((r) => `${r.symbol}|${r.version}`));
  const resume = await readResumeAfter(db, etDateKey(new Date(now.getTime() - HISTORY_DAYS * DAY_MS)));
  const next = etDateKey(new Date(Date.parse(`${basis}T12:00:00Z`) + DAY_MS));
  const fresh = [];
  const watching: WatchRow[] = [];
  for (const [symbol, s] of series) {
    const n = s.dates.length;
    if (n < 2 || s.dates[n - 1] !== basis) continue;
    const swing = swings(s);
    const from = (version: "early" | "close") => {
      const after = resume.get(`${symbol}|${version}`);
      if (!after) return 0;
      const i = s.dates.findIndex((d) => d > after);
      return i < 0 ? n : i;
    };
    // The safer version: tonight's close against what was known before the session.
    if (!live.has(`${symbol}|close`)) {
      const ctx = searchContext(s, n - 1, basis, from("close"), swing);
      const c = ctx && confirmClose(ctx, { h: s.h[n - 1], l: s.l[n - 1], c: s.c[n - 1], v: s.v[n - 1] });
      if (ctx && c) {
        const st = closeSession(atConfirmation(openSetup(ctx, c), s.c[n - 1]), s, n - 1, 0);
        const closeAt = sessionCloseAt(basis).toISOString();
        fresh.push({
          symbol,
          version: "close" as const,
          confirmedAt: closeAt,
          setup: { state: st, confirmDate: basis, lastBar: closeAt, closedThrough: basis, closedThroughPrice: s.c[n - 1], lastPrice: s.c[n - 1], endedOn: st.phase === "ended" ? basis : null },
        });
      }
    }
    // The earlier version: what the next session has to do.
    if (!live.has(`${symbol}|early`)) {
      const ctx = searchContext(s, n, next, from("early"), swing);
      if (ctx) watching.push({ symbol, context: ctx, usualVolume: null });
    }
  }
  await insertSetups(db, fresh, now);
  // Read ahead tonight for the stocks nearest their line, so the session pass
  // has less to read at the open.
  const away = (w: WatchRow) => (w.context.breakDay ? (w.context.line - w.context.priorClose) / w.context.avgRange : 0);
  const near = watching.filter((w) => away(w) <= 1).sort((a, b) => away(a) - away(b) || (a.symbol < b.symbol ? -1 : 1)).slice(0, VOLUME_READS_A_NIGHT);
  const usual = await usualVolumes(feed, near.map((w) => ({ symbol: w.symbol, dates: series.get(w.symbol)!.dates })));
  for (const w of near) w.usualVolume = usual.get(w.symbol) ?? null;
  await replaceWatch(db, watching, basis);
  return { ...finished, read: series.size, closeConfirmed: fresh.length, watching: watching.length };
}
