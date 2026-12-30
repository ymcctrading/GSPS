/**
 * The trader's own switches for three of Gann's rules (project owner,
 * 2026-09-28). Stored under `settings.prefs.gannRules`, beside the other
 * per-feature preferences, so no migration is needed.
 *
 * - `roundNumberNotices`: show the "approaching a round number" notice on the
 *   setup card, chart and order ticket (`lib/gann/evenFigures.ts`). Default on.
 * - `restReminder`: Gann's rule to close out every trade twice a year and rest
 *   (ref: SRC-002, Book I). A reminder only; nothing is ever
 *   closed for the trader. Default on.
 * - `autoOrderRoundNumbers`: whether the autonomous portfolio manager may
 *   place an entry just short of a round number when the plan's own breakout
 *   level isn't that number. Default off, following Gann: buy and sell just
 *   before the figures, not into them.
 *
 * - `awayFrom`: the date the trader will be away from the market. Gann goes
 *   flat before travelling (ref: SRC-006, W022 p.113, Tier A:
 *   Robert covers his wheat and corn and goes flat before he travels;
 *   A-EXIT-05). In the days before it, a reminder to close out every trade.
 *   A reminder only; nothing is closed for the trader. Unset by default.
 *   Inside the window a new entry carries the reminder back with the order
 *   (`lib/trade/away-notice.ts`) and the portfolio manager opens nothing new.
 *   The replay models no trader absence, so the rule does not apply there.
 *   `AWAY_NOTICE_DAYS` is an engineering choice: Gann names no lead time.
 *
 * - `protectProfits`: the member's "Protect profits" switch (project owner,
 *   2026-11-11): the whole position sells at the MTP, and once TP1 is reached
 *   the stop never sits below the entry. It acts on live and paper exits
 *   (`lib/trade/protocol-exit.ts`, header "Protect profits") and the replay
 *   measures it. Default off: Gann fixes no profit objective (*Truth of the
 *   Stock Tape*), so his runner stays the default and this is an opt-in.
 *
 * The rest windows are an engineering choice, labelled as such: Gann gives
 * "twice a year" without dates, so the reminder uses the two half-year turns
 * of his seasonal calendar (the June and December solstice dates, June 21 and
 * December 21, from which his seasonal counts run) and stays up for
 * `REST_WINDOW_DAYS` unless dismissed.
 *
 * Three-question basis:
 * 1. Gann: as cited, Tier A (the rest rule; the even figures in evenFigures.ts).
 * 2. Cycles: the rest is a fixed half-yearly period, a scheduling choice, not a
 *    claim that markets turn then; Dewey's checklist does not apply.
 * 3. Hermetic: Rhythm. Activity and rest alternate: the trader's own cycle has
 *    an out-breath as well as an in-breath, and the reminder returns every
 *    half year rather than firing once. Mentalism fits the rest too: Gann's
 *    reason is the trader's judgment, which tires with constant exposure.
 */

import { etDateKey } from "@/lib/market/session";
import { readRaisedStopHistory, type RaisedStopChange } from "@/lib/trade/raised-stop-setting";
import { FAST_RETIRED_AT, parseTradeStyle, type DailyTradeStyle as TradeStyle } from "@/lib/trade/tradeStyle";

export interface GannRulePrefs {
  roundNumberNotices: boolean;
  restReminder: boolean;
  autoOrderRoundNumbers: boolean;
  /** The rest period (e.g. "2026-12") the trader dismissed, so it doesn't reappear. */
  restDismissedFor: string | null;
  /** YYYY-MM-DD the trader will be away from the market (A-EXIT-05), or null. */
  awayFrom: string | null;
  /**
   * The trade style the trader asks for (2026-10-21): Gann's swing method or
   * his fast-market method (`lib/trade/tradeStyle.ts`). Default swing.
   */
  tradeStyle: TradeStyle;
  /**
   * When each style was chosen, oldest first, written by the server only
   * (`/api/settings/trade-rules`). A trade is managed in the style that stood
   * when it was filled (`styleAt`): Gann chooses the method for the market at
   * entry ("in fast markets", W006 Rule 2), so switching later never
   * re-manages a trade already open.
   */
  tradeStyleHistory: TradeStyleChange[];
  /** Sell the whole position at the MTP, and lock the entry once TP1 is reached. Default off. */
  protectProfits: boolean;
  /**
   * When `protectProfits` was last turned on (ISO), written by the server only
   * (`/api/settings/trade-rules`). The exit managers read prices from the later
   * of a trade's fill and this time, so a touch before the switch never acts.
   * Null while off.
   */
  protectProfitsSince: string | null;
  /** The member's own raised stop: each change, oldest first (`lib/trade/raised-stop-setting.ts`). Empty: never switched on. */
  raisedStopHistory: RaisedStopChange[];
}

export interface TradeStyleChange {
  style: TradeStyle;
  /** ISO time the style was chosen. */
  since: string;
}

/** The most style changes kept; older ones predate any trade still open. */
export const TRADE_STYLE_HISTORY_MAX = 20;

/**
 * The style that stood at `at` (ISO): the latest change on or before it.
 * Swing before any recorded change, including a Fast chosen before the
 * history was kept, so no open trade's stop jumps on the first read. Swing for
 * any fill at or after Fast was retired (`FAST_RETIRED_AT`).
 */
export function styleAt(history: readonly TradeStyleChange[], at: string): TradeStyle {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return "swing";
  if (t >= Date.parse(FAST_RETIRED_AT)) return "swing";
  let style: TradeStyle = "swing";
  for (const c of history) if (Date.parse(c.since) <= t) style = c.style;
  return style;
}

/**
 * When the Protect profits switch counts from after a change: kept while it
 * stays on, `now` when it is turned on, null when turned off. A setting saved
 * as on before this field existed counts from `now`, so nothing acts on a
 * price from before the save.
 */
export function protectProfitsSinceAfter(current: GannRulePrefs, nextOn: boolean, now: Date): string | null {
  if (!nextOn) return null;
  return current.protectProfits && current.protectProfitsSince ? current.protectProfitsSince : now.toISOString();
}

/** The history with a change appended when the style differs from the current one. */
export function withStyleChange(prefs: GannRulePrefs, style: TradeStyle, now: Date): TradeStyleChange[] {
  const recorded = prefs.tradeStyleHistory.at(-1)?.style ?? "swing";
  if (style === recorded) return prefs.tradeStyleHistory;
  return [...prefs.tradeStyleHistory, { style, since: now.toISOString() }].slice(-TRADE_STYLE_HISTORY_MAX);
}

export const DEFAULT_GANN_RULE_PREFS: GannRulePrefs = {
  roundNumberNotices: true,
  restReminder: true,
  autoOrderRoundNumbers: false,
  restDismissedFor: null,
  awayFrom: null,
  tradeStyle: "swing",
  tradeStyleHistory: [],
  protectProfits: false,
  protectProfitsSince: null,
  raisedStopHistory: [],
};

/** Days before an absence the close-out reminder opens (engineering choice). */
export const AWAY_NOTICE_DAYS = 3;

export const REST_WINDOW_DAYS = 10;
/** Month-day the two rest windows open (ET). */
export const REST_WINDOW_STARTS = ["06-21", "12-21"] as const;

export function resolveGannRulePrefs(prefs: unknown): GannRulePrefs {
  const raw = (prefs && typeof prefs === "object" ? (prefs as Record<string, unknown>).gannRules : null) as
    | Record<string, unknown>
    | null
    | undefined;
  if (!raw || typeof raw !== "object") return { ...DEFAULT_GANN_RULE_PREFS };
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    roundNumberNotices: bool(raw.roundNumberNotices, DEFAULT_GANN_RULE_PREFS.roundNumberNotices),
    restReminder: bool(raw.restReminder, DEFAULT_GANN_RULE_PREFS.restReminder),
    autoOrderRoundNumbers: bool(raw.autoOrderRoundNumbers, DEFAULT_GANN_RULE_PREFS.autoOrderRoundNumbers),
    restDismissedFor: typeof raw.restDismissedFor === "string" ? raw.restDismissedFor : null,
    awayFrom: typeof raw.awayFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.awayFrom) ? raw.awayFrom : null,
    tradeStyle: parseTradeStyle(raw.tradeStyle),
    tradeStyleHistory: Array.isArray(raw.tradeStyleHistory)
      ? (raw.tradeStyleHistory as unknown[])
          .filter((c): c is { style: unknown; since: string } => !!c && typeof c === "object" && typeof (c as { since?: unknown }).since === "string" && Number.isFinite(Date.parse((c as { since: string }).since)))
          .map((c) => ({ style: parseTradeStyle(c.style), since: c.since }))
          .slice(-TRADE_STYLE_HISTORY_MAX)
      : [],
    protectProfits: bool(raw.protectProfits, DEFAULT_GANN_RULE_PREFS.protectProfits),
    protectProfitsSince:
      typeof raw.protectProfitsSince === "string" && Number.isFinite(Date.parse(raw.protectProfitsSince)) ? raw.protectProfitsSince : null,
    raisedStopHistory: readRaisedStopHistory(raw.raisedStopHistory),
  };
}

export interface RestWindow {
  /** Identifies the period, e.g. "2026-06" or "2026-12". */
  period: string;
  opens: string;
  closes: string;
}

/** The rest window today falls in, if any. */
export function currentRestWindow(now: Date = new Date()): RestWindow | null {
  const today = etDateKey(now);
  const year = Number(today.slice(0, 4));
  for (const y of [year - 1, year]) {
    for (const md of REST_WINDOW_STARTS) {
      const opens = `${y}-${md}`;
      const close = new Date(`${opens}T12:00:00Z`);
      close.setUTCDate(close.getUTCDate() + REST_WINDOW_DAYS - 1);
      const closes = close.toISOString().slice(0, 10);
      if (today >= opens && today <= closes) return { period: `${y}-${md.slice(0, 2)}`, opens, closes };
    }
  }
  return null;
}

export function restReminderDue(prefs: GannRulePrefs, now: Date = new Date()): RestWindow | null {
  if (!prefs.restReminder) return null;
  const w = currentRestWindow(now);
  if (!w || prefs.restDismissedFor === w.period) return null;
  return w;
}

export const REST_REMINDER_COPY =
  "Twice a year, close out every trade and rest for a while before starting again. Constant exposure wears down judgment, and a clear head sees the next move better. Nothing is closed for you unless you choose to.";

/** The close-out reminder before an absence, from `AWAY_NOTICE_DAYS` before it through its first day (ET). */
export function awayReminderDue(prefs: GannRulePrefs, now: Date = new Date()): { awayFrom: string } | null {
  if (!prefs.awayFrom) return null;
  const today = etDateKey(now);
  const opens = new Date(`${prefs.awayFrom}T12:00:00Z`);
  opens.setUTCDate(opens.getUTCDate() - AWAY_NOTICE_DAYS);
  return today >= opens.toISOString().slice(0, 10) && today <= prefs.awayFrom ? { awayFrom: prefs.awayFrom } : null;
}

export const AWAY_REMINDER_COPY =
  "You'll be away from the market soon. Close out your trades before you go, so nothing can move against you while you can't watch it. Nothing is closed for you unless you choose to.";
