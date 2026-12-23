/**
 * Shadow-mode signal evaluation: walks a recorded Execute signal forward
 * against the bars that came after it, the way production would have traded
 * it (review finding R-032, 2026-10-21).
 *
 * It used to fill at the plan's entry the moment the signal was recorded and
 * hold a fixed stop and the master target for ten days. Production does
 * neither, so the forward test measured a rule no account trades. Now:
 *
 * - **Entry: the reaction, as production enters** (PLAN.md item 4,
 *   never-failing rule 9), in the session the signal trades
 *   (`shadowTradeSession`): its own when recorded before the close, the next
 *   one when recorded after it, as Gann chose at night and traded the next
 *   day. A closed regular-session execution bar of that session, after the
 *   scan, that trades into the buy zone (`tradedIntoBuyZone`)
 *   makes the entry a market order, filled at the open of the first bar after
 *   that bar could have been read: its close plus the feed's delay
 *   (`delayedFillIndex`, DATA-DELAY-001; the next bar, or two 15-minute bars
 *   after it for a US equity while live data ran 15 minutes late, until
 *   2026-12-23, `liveFeedDelayMsAt`), as placement filled that day. A bar that closes through the stop first calls the plan off
 *   (`retired`), and so does the stop trading before the delayed fill, as the
 *   replay refuses it. A plan that sees
 *   neither by the end of its session never filled (`expired`, Q17: a plan
 *   lasts its session). The same reading the replay's `entryRule: "reaction"`
 *   makes.
 * - **Exit: Gann's, with no fixed target** (`LIVE_EXIT_RULE` "structure", Q14). The
 *   trade is walked by the replay's own `walkGannExit` over the rest of the
 *   session's execution bars and then the completed daily sessions, with the
 *   crossed level read exactly as the live exit manager reads it
 *   (`entryCrossedLevel`). Nothing sells at a target.
 * - **R is measured on the plan's risk** (entry to stop), as the replay
 *   measures it; a fill away from the entry moves the P&L, not the unit.
 *
 * A trade still open after `SHADOW_MAX_HOLD_DAYS` sessions is marked out at the
 * last close (`timeout`), the replay's 10-session limit.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { getMarketDataProvider } from "@/lib/data/provider";
import { getInstrumentReference } from "@/lib/data/instrumentReference";
import { walkGannExit } from "@/lib/backtest/replay";
import { tradedIntoBuyZone } from "@/lib/gann/entryTrigger";
import { completedDailyBars, entryCrossedLevel } from "@/lib/trade/gann-exit-live";
import { etDateKey } from "@/lib/market/session";
import { barCloseAt, delayedFillIndex, liveFeedDelayMsAt, sessionCloseAt } from "@/lib/data/timeliness";
import { isStopBreachedByBar } from "@/lib/gann/stopBreach";
import type { AssetClass } from "@/lib/types";
import { regularSessionBars } from "@/lib/gann/intradayExit";
import { shadowSessionComplete, shadowTradeSession } from "@/lib/shadow/session";
import { GOOD_CALL_MAX_SESSIONS, walkGoodCall, type CallOutcome } from "@/lib/shadow/goodCall";
import { EXIT_PROFILE_IDS, allTimeHighBefore, getExitProfile, profileWalkLegs, type ExitProfileId } from "@/lib/trade/exit-profiles";

/**
 * Sessions a filled shadow trade is held before being marked out at the last
 * close: the replay's limit (`maxBarsHeld`, 10 sessions), so the two measure
 * the same horizon. Engineering-chosen, not spec-derived.
 */
export const SHADOW_MAX_HOLD_DAYS = 10;

/** The execution bars the entry is read on, as production arms its plans. */
const SHADOW_EXECUTION_TIMEFRAME = "15Min" as const;
/** That timeframe's bar length, for the delayed fill. */
const SHADOW_EXECUTION_MINUTES = 15;

/**
 * Pending signals read a pass, least recently checked first, and walked this
 * many at a time. The pass rides the scheduled scan's 60-second budget ahead
 * of its fan-out, so it is bounded, and a trade still held is checked again
 * only after every other pending row has had its turn (`checked_at`), so
 * long-held trades never crowd out newer ones. Engineering choices.
 */
export const SHADOW_EVALUATIONS_PER_PASS = 30;
const SHADOW_EVALUATION_CONCURRENCY = 6;

export interface ShadowOutcome {
  /**
   * `win`/`loss`/`timeout` are filled trades. `expired` never reacted into the
   * zone in its session and `retired` closed through its stop first: neither
   * is a trade, and neither counts in the summary. `pending` is not a result.
   */
  outcome: "win" | "loss" | "timeout" | "expired" | "retired" | "pending";
  rMultiple: number | null;
  /** Sessions held, the fill's session included. */
  barsHeld: number | null;
  /** The fill, also on a `pending` trade that has filled and is still held. */
  fillPrice: number | null;
  /** A `pending` trade that has filled (its price may not be known yet). */
  filled?: boolean;
  /**
   * The card's call (`lib/shadow/goodCall.ts`, owner 2026-11-10): from the
   * fill, TP1 before the stop is `good`, the stop first `bad`; `no_fill` when
   * the plan never filled; `open` while neither is touched. Read on its own
   * horizon (`GOOD_CALL_MAX_SESSIONS`), so it can stay open after Gann's exit
   * has closed the trade. Absent when the row has no TP1 to read.
   */
  call?: CallOutcome | "no_fill" | "unresolved";
}

const PENDING: ShadowOutcome = { outcome: "pending", rMultiple: null, barsHeld: null, fillPrice: null };

export interface ShadowWalkInput {
  direction: "bullish" | "bearish";
  entry: number;
  stopLoss: number;
  /** The signal session's execution bars that opened at or after the scan, oldest first. */
  sessionBars: Bar[];
  /** True once the signal's session has closed, so no more of its bars can come. */
  sessionComplete: boolean;
  /** Completed daily sessions, the history before the signal and the sessions after it. */
  dailyBars: Bar[];
  monthly?: Bar[];
  sharesOutstanding?: number | null;
  maxHoldDays?: number;
  /** The instrument's class, which sets the feed's delay; a US equity when absent. */
  assetClass?: AssetClass;
  /** The delay the fill waits out; what live had when the reaction bar closed, when absent (`liveFeedDelayMsAt`). */
  feedDelayMs?: number;
  /** The card's first target, for its good or bad call; no call is read without it. */
  tp1?: number | null;
  /** The card's master take profit, for an exit profile that sells there. */
  mtp?: number | null;
  /**
   * Walk the trade under an exit profile (`lib/trade/exit-profiles.ts`)
   * instead of the live exit alone: the profile's partial, entry lock and MTP
   * on top of the same structure stop. Shadow only; absent, the live exit.
   */
  exitProfile?: ExitProfileId;
}

/** Pure: production's entry and exit over the bars after one shadow signal. */
export function walkShadowTrade(input: ShadowWalkInput): ShadowOutcome {
  const result = walkShadowEntryAndExit(input);
  return withCall(input, result);
}

/** One exit profile's shadow result: a decided trade's outcome and R. */
export interface ShadowProfileOutcome {
  outcome: "win" | "loss" | "timeout";
  rMultiple: number;
}

/**
 * The same signal walked under each exit profile (shadow mode, owner
 * 2026-12-08), for the forward record of win rate and win/loss ratio per
 * profile. Only decided trades are returned; a profile still open, or a
 * signal that never filled, is left out. Profiles only add exits and tighten
 * the stop, so each is decided no later than the live walk.
 */
export function walkShadowProfiles(input: ShadowWalkInput): Partial<Record<ExitProfileId, ShadowProfileOutcome>> {
  const out: Partial<Record<ExitProfileId, ShadowProfileOutcome>> = {};
  for (const id of EXIT_PROFILE_IDS) {
    const r = walkShadowEntryAndExit({ ...input, exitProfile: id });
    if ((r.outcome === "win" || r.outcome === "loss" || r.outcome === "timeout") && r.rMultiple != null && Number.isFinite(r.rMultiple)) {
      out[id] = { outcome: r.outcome, rMultiple: r.rMultiple };
    }
  }
  return out;
}

/**
 * The card's call over the same fill. A plan that never filled (`expired`,
 * `retired`) is `no_fill`; a fill whose price is not in yet is `open`.
 */
function withCall(input: ShadowWalkInput, result: ShadowOutcome & { fromIndex?: number }): ShadowOutcome {
  const { fromIndex, ...out } = result;
  const tp1 = input.tp1;
  if (tp1 == null || !Number.isFinite(tp1)) return out;
  if (out.outcome === "expired" || out.outcome === "retired") return { ...out, call: "no_fill" };
  if (fromIndex == null || out.fillPrice == null) return out.filled || out.outcome !== "pending" ? { ...out, call: "open" } : out;
  // A fill already at or past TP1, or at or past the stop, never offered the
  // card's trade: counted with the no-fills, as the nightly cards count a
  // buy stop that gaps beyond either level (lib/cards/cardCalls.ts).
  const long = input.direction === "bullish";
  const fill = out.fillPrice;
  if (long ? !(fill < tp1 && fill > input.stopLoss) : !(fill > tp1 && fill < input.stopLoss)) return { ...out, call: "no_fill" };
  const sessionDate = input.sessionBars[0].t.slice(0, 10);
  const allLater = input.dailyBars.filter((d) => d.t.slice(0, 10) > sessionDate);
  // A fill at the next session's open puts the fill session among the later
  // bars: read one more, so every path walks the fill session and the
  // GOOD_CALL_MAX_SESSIONS sessions after it.
  const horizon = GOOD_CALL_MAX_SESSIONS + (fromIndex >= input.sessionBars.length ? 1 : 0);
  const later = allLater.slice(0, horizon);
  const bars = [...input.sessionBars, ...later].slice(fromIndex);
  const call = walkGoodCall({ long: input.direction === "bullish", fill: out.fillPrice, stop: input.stopLoss, tp1, bars });
  // Neither level within the horizon (the fill's session and the
  // GOOD_CALL_MAX_SESSIONS sessions after it, the same reach as the cards'
  // walk): settled as unresolved, counted apart, never re-read.
  return { ...out, call: call === "open" && allLater.length >= horizon ? "unresolved" : call };
}

function walkShadowEntryAndExit(input: ShadowWalkInput): ShadowOutcome & { fromIndex?: number } {
  const { direction, entry, stopLoss, sessionBars, sessionComplete, dailyBars, monthly = [] } = input;
  const maxHoldDays = input.maxHoldDays ?? SHADOW_MAX_HOLD_DAYS;
  const long = direction === "bullish";
  const risk = Math.abs(entry - stopLoss);
  // No risk to measure, or no bar after the scan: nothing can fill.
  if (!(risk > 0) || sessionBars.length === 0) return sessionComplete ? { ...PENDING, outcome: "expired" } : PENDING;

  const sessionDate = sessionBars[0].t.slice(0, 10);
  const later = dailyBars.filter((d) => d.t.slice(0, 10) > sessionDate);
  const bars = [...sessionBars, ...later];

  // The reaction: a closed bar into the zone.
  let signal = -1;
  for (let k = 0; k < sessionBars.length; k++) {
    const closed = sessionBars[k];
    if (long ? closed.c <= stopLoss : closed.c >= stopLoss) return { ...PENDING, outcome: "retired" };
    if (tradedIntoBuyZone(closed, direction, entry)) {
      signal = k;
      break;
    }
  }
  if (signal < 0) return sessionComplete ? { ...PENDING, outcome: "expired" } : PENDING;
  // Filled at the first bar opening once the reaction bar could be read
  // (DATA-DELAY-001), as the replay's `fillAfter` reads it. The order is on
  // from that decision, so a fill not yet among the session's bars is a trade
  // that is on with its price still to come.
  const assetClass = input.assetClass ?? "us_equity";
  const delayMs = input.feedDelayMs ?? liveFeedDelayMsAt(assetClass, barCloseAt(sessionBars[signal].t, SHADOW_EXECUTION_TIMEFRAME, assetClass));
  const f = delayedFillIndex(sessionBars, signal, { assetClass, delayMs, intervalMinutes: SHADOW_EXECUTION_MINUTES });
  const waited = sessionBars.slice(signal + 1, f < 0 ? sessionBars.length : f);
  // The stop traded while the delayed reader waited: refused, as the replay
  // refuses it, never booked at a fill it could not have had.
  if (waited.some((b) => isStopBreachedByBar(direction, stopLoss, b))) return { ...PENDING, outcome: "retired" };
  // A decision past the session's last bar fills at the next session's open,
  // the first daily bar after it (the walk's next bar, as before the delay);
  // with that session not yet in, or a bar of this session still to come, the
  // trade is on and its price is still to come.
  let from = f;
  if (from < 0) {
    if (!sessionComplete || later.length === 0) return { ...PENDING, filled: true };
    from = sessionBars.length;
  }

  const fill = bars[from].o;
  const maxBarsHeld = Math.max(0, sessionBars.length - from) + maxHoldDays;
  const crossedLevel = entryCrossedLevel(long ? "long" : "short", fill, bars[from].t, dailyBars, monthly);
  const walked = walkGannExit({
    bars,
    from,
    maxBarsHeld,
    long,
    entry: fill,
    stop: stopLoss,
    dailyBars,
    crossedLevel,
    sharesOn: () => input.sharesOutstanding ?? null,
    isStock: input.sharesOutstanding != null,
    ...(input.exitProfile
      ? profileWalkLegs(getExitProfile(input.exitProfile), {
          long,
          entry: fill,
          stop: stopLoss,
          tp1: input.tp1 != null && Number.isFinite(input.tp1) ? input.tp1 : Number.NaN,
          mtp: input.mtp != null && Number.isFinite(input.mtp) ? input.mtp : null,
          // The owner's all-time-high rule: the highest high closed before the fill.
          allTimeHigh: allTimeHighBefore(
            dailyBars.filter((d) => d.t.slice(0, 10) < bars[from].t.slice(0, 10)),
            monthly.filter((m) => m.t.slice(0, 7) < bars[from].t.slice(0, 7)),
          ),
        })
      : {}),
  });
  // Ran out of bars before an exit or the limit: still open, and filled.
  if (walked.reason === "open_at_end") return { ...PENDING, fillPrice: fill, filled: true, fromIndex: from };

  const rMultiple = ((long ? 1 : -1) * (walked.exit - fill)) / risk;
  const sessions = new Set(bars.slice(from, from + walked.barsHeld).map((b) => b.t.slice(0, 10))).size;
  return {
    outcome: walked.reason === "held_to_limit" ? "timeout" : rMultiple > 0 ? "win" : "loss",
    rMultiple,
    barsHeld: sessions,
    fillPrice: fill,
    fromIndex: from,
  };
}

export interface PendingShadowRow {
  id: string;
  symbol: string;
  direction: "bullish" | "bearish";
  entry: number;
  stop_loss: number;
  scanned_at: string;
  session_date: string | null;
  fill_price: number | null;
  /** The card's first target; null on rows recorded before it was kept (migration 0147). */
  tp1?: number | string | null;
  /** The card's master take profit, as recorded (`target`). */
  target?: number | string | null;
  /** The card's call so far (migration 0147). */
  call_outcome?: string | null;
  /** The trade's recorded outcome; set on a row re-read only for its call. */
  outcome?: string | null;
}

/**
 * Evaluates the pending shadow signals whose session is over (`session_date`
 * before today; a legacy row with no session once a day old), least recently
 * checked first and at most `SHADOW_EVALUATIONS_PER_PASS` a pass, and writes
 * each outcome back. A trade that has filled and is still held gets its fill
 * written and stays pending. Today's rows are not read here: the scheduled
 * scans all run inside the session, so they wait for the next morning, and
 * the recorder reads one itself when the same plan is found for the next
 * session (lib/shadow/record.ts). Best-effort per symbol: a provider failure
 * for one symbol is logged and skipped rather than aborting the whole pass.
 */
export async function evaluatePendingShadowSignals(
  supabase: SupabaseClient,
  now: Date = new Date(),
): Promise<{ evaluated: number; stillPending: number; failed: number }> {
  const cutoff = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const today = etDateKey(now);
  const { data, error } = await supabase
    .from("shadow_signals")
    .select(SHADOW_ROW_COLUMNS)
    .is("outcome", null)
    .or(`session_date.lt.${today},and(session_date.is.null,scanned_at.lte."${cutoff}")`)
    .order("checked_at", { ascending: true, nullsFirst: true })
    .order("scanned_at", { ascending: true })
    .limit(SHADOW_EVALUATIONS_PER_PASS);

  if (error) {
    console.error(`shadow: pending-signal read failed — ${error.message}`);
    return { evaluated: 0, stillPending: 0, failed: 0 };
  }

  // Calls still open after Gann's exit closed the trade: read again, least
  // recently checked first, in the room the pending rows left.
  let openCalls: PendingShadowRow[] = [];
  const room = SHADOW_EVALUATIONS_PER_PASS - (data ?? []).length;
  if (room > 0) {
    const { data: open, error: openError } = await supabase
      .from("shadow_signals")
      .select(SHADOW_ROW_COLUMNS)
      .not("outcome", "is", null)
      .eq("call_outcome", "open")
      .order("checked_at", { ascending: true, nullsFirst: true })
      .limit(room);
    if (openError) console.error(`shadow: open-call read failed — ${openError.message}`);
    else openCalls = (open ?? []) as PendingShadowRow[];
  }

  const pendingRows = (data ?? []) as PendingShadowRow[];
  const walked = await walkShadowRows(supabase, [...pendingRows, ...openCalls], now);
  // The tally is of the trades read; a decided trade re-read for its call is not counted again.
  const tally = { evaluated: 0, stillPending: 0, failed: 0 };
  for (const row of pendingRows) {
    if (!walked.has(row.id)) continue;
    const result = walked.get(row.id);
    if (result === undefined) continue;
    if (result === null) tally.failed++;
    else if (result.outcome === "pending") tally.stillPending++;
    else tally.evaluated++;
  }
  return tally;
}

/** The columns a pass reads (`PendingShadowRow`). */
export const SHADOW_ROW_COLUMNS = "id, symbol, direction, entry, stop_loss, scanned_at, session_date, fill_price, tp1, target, call_outcome, outcome";

/** Calendar days a missing session is waited on before it is read as never filled. Engineering-chosen. */
export const FEED_GAP_RETRY_DAYS = 7;

/**
 * Whether a finished session with no execution bars may still be filled in by
 * the feed. It may while the session is under `FEED_GAP_RETRY_DAYS` old and
 * either its daily bar shows trading (the intraday bars are late) or the daily
 * chart has not yet reached it. A session the daily chart has passed with no
 * trading in it (a halt, a delisting) cannot, nor can any gap after the wait:
 * those rows are read as they stand, so a dead session always resolves.
 */
export function feedGapMayClose(sessionDate: string, daily: readonly Bar[], now: Date): boolean {
  if (now.getTime() - Date.parse(`${sessionDate}T00:00:00Z`) >= FEED_GAP_RETRY_DAYS * 86_400_000) return false;
  const own = daily.find((b) => etDateKey(new Date(b.t)) === sessionDate);
  if (own) return own.v > 0;
  return !daily.some((b) => etDateKey(new Date(b.t)) > sessionDate);
}

/**
 * Walks each row over its session's bars and writes what it finds: the
 * outcome once the trade is decided, or, while it is still open, the time it
 * was checked and the fill if it has one. Returns each row's result by id,
 * `null` where it could not be read or written. A row whose session has not
 * ended and that has not filled is returned pending without a read.
 */
export async function walkShadowRows(
  supabase: SupabaseClient,
  rows: PendingShadowRow[],
  now: Date,
): Promise<Map<string, ShadowOutcome | null>> {
  const today = etDateKey(now);
  const provider = getMarketDataProvider();
  const results = new Map<string, ShadowOutcome | null>();
  // One daily read a symbol a pass, shared by its rows in the same batch.
  const daily = new Map<string, ReturnType<typeof completedDailyBars>>();
  const dailyOf = (symbol: string) => {
    let read = daily.get(symbol);
    if (!read) {
      read = completedDailyBars(symbol, now);
      daily.set(symbol, read);
    }
    return read;
  };

  async function evaluateOne(row: PendingShadowRow): Promise<ShadowOutcome | null> {
    try {
      const crypto = isCryptoSymbol(row.symbol);
      const scannedAt = new Date(row.scanned_at);
      const sessionDate = row.session_date ?? shadowTradeSession(row.scanned_at, row.symbol);
      const sessionComplete = shadowSessionComplete(sessionDate, row.symbol, now);
      // The session still to come or still trading, and nothing filled yet:
      // nothing to read.
      if (!sessionComplete && row.fill_price == null && sessionDate >= today) return PENDING;
      // Through the end of the session's New York day, whatever the season.
      const sessionEnd = new Date(Date.parse(`${sessionDate}T00:00:00Z`) + 36 * 3600_000);
      const [execution, { bars: daily, monthly }, ref] = await Promise.all([
        provider.fetchBars(
          row.symbol,
          SHADOW_EXECUTION_TIMEFRAME,
          scannedAt,
          sessionEnd,
          crypto ? "crypto" : "us_equity",
        ),
        dailyOf(row.symbol),
        crypto ? Promise.resolve(null) : getInstrumentReference(row.symbol),
      ]);
      // A US equity's limit entry works in the regular session only; a
      // pre-market print is not the reaction.
      const sessionBars = regularSessionBars(
        execution.filter(
          (b) => new Date(b.t).getTime() >= scannedAt.getTime() && etDateKey(new Date(b.t)) === sessionDate,
        ),
        crypto,
      );
      // A finished session the scan came before, with no bar of it in hand,
      // is a gap in the feed, not a plan that never reacted: it is read again
      // on a later pass rather than called expired, while the gap can still
      // close (`feedGapMayClose`).
      if (
        !crypto &&
        sessionComplete &&
        sessionBars.length === 0 &&
        scannedAt.getTime() < sessionCloseAt(sessionDate).getTime() - SHADOW_EXECUTION_MINUTES * 60_000 &&
        feedGapMayClose(sessionDate, daily, now)
      ) {
        throw new Error(`no ${SHADOW_EXECUTION_TIMEFRAME} bars for the ${sessionDate} session`);
      }

      const walkInput: ShadowWalkInput = {
        direction: row.direction,
        entry: Number(row.entry),
        stopLoss: Number(row.stop_loss),
        sessionBars,
        sessionComplete,
        dailyBars: daily,
        monthly,
        sharesOutstanding: ref?.sharesOutstanding ?? null,
        assetClass: crypto ? "crypto" : "us_equity",
        tp1: row.tp1 == null ? null : Number(row.tp1),
        mtp: row.target == null ? null : Number(row.target),
      };
      const result = walkShadowTrade(walkInput);
      const callWrite = result.call ? { call_outcome: result.call } : {};
      // A trade already decided is re-read only for its call: its recorded
      // outcome stands (the daily window the exit reads slides over time, so
      // walking it again weeks later could rewrite a recorded result).
      if (row.outcome != null) {
        const { error: callError } = await supabase
          .from("shadow_signals")
          .update({ checked_at: now.toISOString(), ...callWrite })
          .eq("id", row.id);
        if (callError) {
          console.error(`shadow: call write failed for ${row.symbol} — ${callError.message}`);
          return null;
        }
        return result;
      }
      if (result.outcome === "pending") {
        // Checked now, so the next pass turns to rows not yet read; a fill is
        // kept so the recorder knows the trade is on (lib/shadow/record.ts).
        const { error: checkError } = await supabase
          .from("shadow_signals")
          .update({ checked_at: now.toISOString(), fill_price: result.fillPrice ?? row.fill_price ?? null, ...callWrite })
          .eq("id", row.id);
        if (checkError) console.error(`shadow: check write failed for ${row.symbol} — ${checkError.message}`);
        return result;
      }

      const { error: writeError } = await supabase
        .from("shadow_signals")
        .update({
          outcome: result.outcome,
          r_multiple: result.rMultiple,
          bars_held: result.barsHeld,
          fill_price: result.fillPrice,
          evaluated_at: now.toISOString(),
          checked_at: now.toISOString(),
          ...callWrite,
        })
        .eq("id", row.id);
      if (writeError) {
        console.error(`shadow: outcome write failed for ${row.symbol} — ${writeError.message}`);
        return null;
      }
      // The exit profiles over the same fill (migration 0159), shadow only.
      // A write of its own, so a database without the column yet loses only
      // this record, never the outcome above.
      // Only a filled trade has profile outcomes; an expired or retired plan has none.
      const profiles = result.outcome === "win" || result.outcome === "loss" || result.outcome === "timeout" ? walkShadowProfiles(walkInput) : {};
      if (Object.keys(profiles).length > 0) {
        const { error: profileError } = await supabase
          .from("shadow_signals")
          .update({ profile_outcomes: profiles })
          .eq("id", row.id);
        if (profileError) console.error(`shadow: profile outcomes write failed for ${row.symbol} — ${profileError.message}`);
      }
      return result;
    } catch (err) {
      console.error(`shadow: evaluation failed for ${row.symbol} — ${String(err)}`);
      // Checked, so a row that keeps failing goes to the back of the queue.
      await supabase
        .from("shadow_signals")
        .update({ checked_at: now.toISOString() })
        .eq("id", row.id)
        .then(
          () => undefined,
          () => undefined,
        );
      return null;
    }
  }

  for (let i = 0; i < rows.length; i += SHADOW_EVALUATION_CONCURRENCY) {
    const batch = rows.slice(i, i + SHADOW_EVALUATION_CONCURRENCY);
    const settled = await Promise.all(batch.map(evaluateOne));
    batch.forEach((row, k) => results.set(row.id, settled[k]));
  }
  return results;
}
