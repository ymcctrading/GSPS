/**
 * The raised stop's paper record: each auto-trader paper stock buy followed from its own
 * fill three times, with today's stops, with the 1/4 start and with the 1/2
 * start (`lib/trade/profit-lock.ts`). The approved rule table, "How it gets
 * checked"; no other version is followed without the owner's yes. A member's
 * test of their own numbers (`lib/reports/raisedStopTest.ts`) follows its
 * trades with the same function and never enters this record.
 *
 * Research only: `scripts/profit-lock-record.mjs` reads the plans and bars and
 * prints it. Pure, and it writes nothing. The walks are the replay's own
 * (`walkGannExit`, `walkAlertIntradayExit`), so a stop acts from the candle
 * after the price that raised it.
 */

import type { Bar } from "@/lib/types";
import { walkGannExit } from "@/lib/backtest/replay";
import { walkAlertIntradayExit } from "@/lib/backtest/replayIntradayAlerts";
import { DEFAULT_COST_PER_SHARE_USD } from "@/lib/trade/friction";
import { entryCrossedLevel } from "@/lib/trade/gann-exit-live";
import type { StoredProfile } from "@/lib/trade/exit-profile-plan";
import { PROFIT_LOCK_STARTS, type StoredProfitLock } from "@/lib/trade/profit-lock";

export const RECORD_ARMS = ["today", ...PROFIT_LOCK_STARTS] as const;
export type RecordArm = (typeof RECORD_ARMS)[number];

/** One way of following a trade: `null` is today's stops. */
export interface FollowArm {
  key: string;
  lock: { start: number; keep?: number } | null;
}
const RECORD_FOLLOWED: readonly FollowArm[] = RECORD_ARMS.map((a) => ({ key: String(a), lock: a === "today" ? null : { start: a } }));

export interface RecordTrade {
  symbol: string;
  openedAt: string;
  entry: number;
  stop: number;
  lock: StoredProfitLock;
  profile: StoredProfile | null;
  /** The member's Protect profits levels, for a trade with no exit profile. */
  protect: { tp1: number; mtp: number | null } | null;
  fast: boolean;
  intraday: boolean;
}

export interface ArmResult {
  /** Net result a share after costs, as a percent of the fill. */
  netPct: number;
  reason: string;
  closedAt: string;
  /** Still open at the last candle read: marked there, and left out of the counts. */
  open: boolean;
}

/** One trade under each arm. `bars` are regular-session candles, history before the fill included. Null when none follows the fill. */
export function followTrade(trade: RecordTrade, bars: Bar[], daily: Bar[], monthly: Bar[], arms: readonly FollowArm[] = RECORD_FOLLOWED): Record<string, ArmResult> | null {
  const from = bars.findIndex((b) => Date.parse(b.t) >= Date.parse(trade.openedAt));
  if (from < 0) return null;
  const { entry, stop } = trade;
  const maxBarsHeld = bars.length + 1; // never held to a limit: a trade ends on its exit or at the last candle
  const out: Record<string, ArmResult> = {};
  for (const arm of arms) {
    const profitLock = arm.lock ? { ...trade.lock, ...arm.lock } : null;
    const walked = trade.intraday
      ? walkAlertIntradayExit({
          // The walk reads its entry from the fill's candle: that candle opens at the fill.
          bars: bars.map((b, i) => (i === from ? { ...b, o: entry } : b)),
          at: from, long: true, stop, crypto: false, feedDelayMs: 0, maxBarsHeld, profitLock,
          priorDaily: daily.filter((d) => d.t.slice(0, 10) < trade.openedAt.slice(0, 10)),
        })
      : walkGannExit({
          bars, from, maxBarsHeld, long: true, entry, stop, dailyBars: daily, isStock: true, profitLock,
          crossedLevel: entryCrossedLevel("long", entry, trade.openedAt, daily, monthly),
          style: trade.fast ? "fast" : "swing",
          ...(trade.profile ? trade.profile.legs : trade.protect ? { protect: trade.protect } : {}),
        });
    out[arm.key] = {
      netPct: ((walked.exit - entry - DEFAULT_COST_PER_SHARE_USD) / entry) * 100,
      reason: walked.reason,
      closedAt: bars[from + walked.barsHeld - 1].t,
      open: walked.reason === "open_at_end",
    };
  }
  return out;
}

export interface ArmSummary {
  trades: number;
  averageNetPct: number | null;
  closedInProfit: number;
  /** Closed by the raised stop while today's stops ended the same trade in a larger profit. */
  goodTradesClosedEarly: number;
}

/** The report's three figures for each arm (`today` among them), over the trades every arm has closed. */
export function summariseRecord(results: readonly Record<string, ArmResult>[], arms: readonly string[] = RECORD_ARMS.map(String)): Record<string, ArmSummary> {
  const closed = results.filter((r) => arms.every((a) => !r[a].open));
  return Object.fromEntries(
    arms.map((arm) => {
      const of = closed.map((r) => r[arm]);
      return [
        arm,
        {
          trades: of.length,
          averageNetPct: of.length > 0 ? of.reduce((n, r) => n + r.netPct, 0) / of.length : null,
          closedInProfit: of.filter((r) => r.netPct > 0).length,
          goodTradesClosedEarly: closed.filter((r) => {
            const own = r[arm];
            return own.reason === "profit_lock" && r.today.netPct > 0 && r.today.netPct > own.netPct;
          }).length,
        },
      ];
    }),
  );
}
