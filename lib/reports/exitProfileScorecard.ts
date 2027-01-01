/**
 * GSPS — the daily exit-style scorecard for the paper accounts (owner,
 * 2026-12-09: "passive had a 70%+ win rate, which was within my range, so
 * apply that strategy, while (practice) paper trading in the account(s).
 * Measure your results daily, and send a write up, so we can discuss").
 *
 * Each closed paper plan is one trade, whatever number of partial exits it
 * took: its result is the sum of its trade-log rows, and it counts as a win
 * when that sum is above zero. Plans are grouped by the exit style saved on
 * the plan (`protocol_exits.exit_profile.id`, migration 0160); a plan with
 * none ran on the structure exit alone. R is the plan's result over its
 * starting risk (|entry - stop| x shares). The options lane (the 30-day
 * contract rule on paper) is its own line, by premium, then one line for each
 * timing rule it was bought on (approved option rule table, 2026-12-30,
 * "Reports by timing rule"), for the simulated book and for the broker's paper
 * copy. A trade bought on two rules counts on both lines, so the rule lines
 * never add up to the total. Owner's report only: no member reads a rule.
 *
 * Three windows, all New York dates: today, this week (Monday to today; the
 * goal is to be profitable at the week's end) and the last 30 days. Pure; the
 * route (`app/api/automation-report/route.ts`) reads the rows. Losses stay in.
 */

import { TIMING_WORDS } from "@/lib/options/optionEntry";
import type { OptionTimingRule } from "@/lib/options/optionTiming";

export interface ClosedPlanRow {
  id: string;
  exit_profile: { id?: string | null } | null;
  entry_price: number | string | null;
  stop_loss: number | string | null;
  qty: number | string | null;
  closed_at: string | null;
}

export interface PlanLegRow {
  exit_plan_id: string | null;
  profit_loss_dollars: number | string | null;
}

export interface ClosedOptionRow {
  /** The timing rules it was bought on, comma separated (migration 0185); null before then. */
  timing_rule?: string | null;
  entry_premium: number | string | null;
  exit_premium: number | string | null;
  qty: number | string | null;
  closed_at: string | null;
}

export interface WindowStats {
  closed: number;
  won: number;
  winRate: number | null;
  meanR: number | null;
  pl: number;
}

/** One book's option trades: all of them, and by the timing rule they were bought on. */
export interface OptionLines {
  total: StyleLine;
  byTimingRule: StyleLine[];
}

export interface Scorecard {
  styles: StyleLine[];
  options: OptionLines | null;
  planOptions: OptionLines | null;
  /** Contracts the broker copy sold in the 30 days with no fill price on record: left out of the lines. */
  planUnfilled?: number;
}

export interface StyleLine {
  key: string;
  label: string;
  today: WindowStats;
  week: WindowStats;
  month: WindowStats;
}

/** A buy or a sale of the option plan, from `paper_mirror_events`. */
export interface PlanOptionEvent {
  symbol: string;
  action: string;
  fill_price: number | string | null;
  filled_qty: number | string | null;
  filled_at: string | null;
  created_at: string;
  timing_rule: string | null;
  /** The broker's order status when it was written. */
  status: string;
}

/** A sale order that ended without selling. */
const NOT_SOLD = ["canceled", "expired", "rejected", "error"];

/**
 * The broker paper plan's closed contracts: each buy with the sales that
 * follow it, as one trade however many sales it took, its exit the average
 * price sold at. A sale with no buy on record has no result to report.
 * `unfilledAt` is when each contract was sold with no fill price recorded, so
 * the report says what it leaves out. Pure.
 */
export function closedPlanOptions(events: readonly PlanOptionEvent[]): { closed: ClosedOptionRow[]; unfilledAt: string[] } {
  interface Held { buy: PlanOptionEvent; left: number; sold: number; proceeds: number; at: string; unfilled: string | null }
  const open = new Map<string, Held>();
  const closed: ClosedOptionRow[] = [];
  const unfilledAt: string[] = [];
  const finish = (h: Held) => {
    if (h.sold > 0) closed.push({ entry_premium: h.buy.fill_price, exit_premium: h.proceeds / h.sold, qty: h.sold, closed_at: h.at, timing_rule: h.buy.timing_rule });
    if (h.left > 0 && h.unfilled) unfilledAt.push(h.unfilled);
    open.delete(h.buy.symbol);
  };
  for (const e of [...events].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    const price = num(e.fill_price);
    const qty = num(e.filled_qty);
    const filled = price != null && qty != null && qty > 0;
    const held = open.get(e.symbol);
    if (e.action === "plan_open" && filled) {
      if (held) finish(held);
      open.set(e.symbol, { buy: e, left: qty, sold: 0, proceeds: 0, at: e.created_at, unfilled: null });
    } else if (e.action === "plan_close" && held) {
      if (!filled) {
        if (!NOT_SOLD.includes(e.status)) held.unfilled = e.created_at;
        continue;
      }
      held.left -= qty;
      held.sold += qty;
      held.proceeds += price * qty;
      held.at = e.filled_at ?? e.created_at;
      if (held.left <= 0) finish(held);
    }
  }
  // What was sold of a contract still partly held is a result already.
  [...open.values()].forEach(finish);
  return { closed, unfilledAt };
}

/** The owner's win-rate range for the Passive style (2026-12-09: "70%+ ... within my range"). */
export const PASSIVE_WIN_RATE_TARGET = 0.7;

/** Bought before the timing rule was recorded. */
const NO_RULE = "none";

const STYLE_LABEL: Record<string, string> = {
  cautious: "Passive",
  goldilocks: "Goldilocks Zone",
  aggressive: "Aggressive",
  stepped: "Stepped",
  structure: "Structure exit (no style saved)",
};
const STYLE_ORDER = ["cautious", "goldilocks", "aggressive", "stepped", "structure"];

const num = (v: number | string | null | undefined): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The New York date of an instant. */
export function etDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

/** Monday of the New York week holding `day` ("YYYY-MM-DD"). */
export function weekStart(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

/** `day` minus `n` calendar days. */
function minusDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

interface Trade {
  day: string;
  pl: number;
  r: number | null;
}

function stats(trades: Trade[]): WindowStats {
  const won = trades.filter((t) => t.pl > 0).length;
  const rs = trades.map((t) => t.r).filter((r): r is number => r != null);
  return {
    closed: trades.length,
    won,
    winRate: trades.length > 0 ? won / trades.length : null,
    meanR: rs.length > 0 ? rs.reduce((a, b) => a + b, 0) / rs.length : null,
    pl: trades.reduce((s, t) => s + t.pl, 0),
  };
}

function windows(key: string, trades: Trade[], day: string): StyleLine {
  const monday = weekStart(day);
  const from30 = minusDays(day, 29);
  const upTo = trades.filter((t) => t.day <= day);
  return {
    key,
    label: STYLE_LABEL[key] ?? key,
    today: stats(upTo.filter((t) => t.day === day)),
    week: stats(upTo.filter((t) => t.day >= monday)),
    month: stats(upTo.filter((t) => t.day >= from30)),
  };
}

/**
 * One line per exit style that closed a plan in the 30 days to `day`, in a
 * fixed order (Passive first), then the options lane when it closed any.
 * A plan with no trade-log rows has no measured result and is left out. Pure.
 */
export function buildScorecard(args: { day: string; plans: ClosedPlanRow[]; legs: PlanLegRow[]; options: ClosedOptionRow[]; planOptions?: ClosedOptionRow[]; planUnfilledAt?: string[] }): Scorecard {
  const plByPlan = new Map<string, number>();
  for (const l of args.legs) {
    const pl = num(l.profit_loss_dollars);
    if (!l.exit_plan_id || pl == null) continue;
    plByPlan.set(l.exit_plan_id, (plByPlan.get(l.exit_plan_id) ?? 0) + pl);
  }
  const byStyle = new Map<string, Trade[]>();
  for (const p of args.plans) {
    const pl = plByPlan.get(p.id);
    if (pl == null || !p.closed_at) continue;
    const entry = num(p.entry_price);
    const stop = num(p.stop_loss);
    const qty = num(p.qty);
    const risk = entry != null && stop != null && qty != null ? Math.abs(entry - stop) * qty : 0;
    const key = p.exit_profile?.id && STYLE_LABEL[p.exit_profile.id] ? p.exit_profile.id : "structure";
    byStyle.set(key, [...(byStyle.get(key) ?? []), { day: etDay(p.closed_at), pl, r: risk > 0 ? pl / risk : null }]);
  }
  const styles = STYLE_ORDER.filter((k) => byStyle.has(k))
    .map((k) => windows(k, byStyle.get(k)!, args.day))
    .filter((s) => s.month.closed > 0);

  return { styles, options: optionLines(args.options, args.day, "Options (30-day contracts, by premium)"), planOptions: optionLines(args.planOptions ?? [], args.day, "Options, the broker's paper copy (by premium)"), planUnfilled: (args.planUnfilledAt ?? []).map(etDay).filter((d) => d <= args.day && d >= minusDays(args.day, 29)).length };
}

/** All the option trades of one book, then one line per timing rule. Null when none closed in 30 days. */
function optionLines(rows: readonly ClosedOptionRow[], day: string, label: string): OptionLines | null {
  const all: Trade[] = [];
  const byRule = new Map<string, Trade[]>();
  for (const o of rows) {
    const a = num(o.entry_premium);
    const b = num(o.exit_premium);
    const q = num(o.qty);
    if (a == null || b == null || q == null || !o.closed_at) continue;
    // R for a bought option: the premium paid is the whole risk.
    const trade = { day: etDay(o.closed_at), pl: (b - a) * q * 100, r: a > 0 ? (b - a) / a : null };
    all.push(trade);
    const rules = [...new Set((o.timing_rule ?? "").split(",").map((x) => x.trim()).filter(Boolean))];
    for (const r of rules.length > 0 ? rules : [NO_RULE]) byRule.set(r, [...(byRule.get(r) ?? []), trade]);
  }
  const total = { ...windows("options", all, day), label };
  if (total.month.closed === 0) return null;
  const order = [...Object.keys(TIMING_WORDS), NO_RULE];
  const byTimingRule = [...byRule]
    .sort(([a], [b]) => (order.indexOf(a) + 1 || order.length + 1) - (order.indexOf(b) + 1 || order.length + 1))
    .map(([key, trades]) => ({ ...windows(key, trades, day), label: key === NO_RULE ? "no timing rule recorded" : (TIMING_WORDS[key as OptionTimingRule] ?? key) }))
    .filter((l) => l.month.closed > 0);
  return { total, byTimingRule };
}

const money = (n: number) => `${n < 0 ? "-" : n > 0 ? "+" : ""}$${Math.abs(n).toFixed(2)}`;
const pct = (r: number | null) => (r == null ? "n/a" : `${Math.round(r * 100)}%`);
const rTxt = (r: number | null) => (r == null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
const w = (s: WindowStats) => (s.closed === 0 ? "none closed" : `${s.closed} closed, ${s.won} won (${pct(s.winRate)}), mean ${rTxt(s.meanR)}, ${money(s.pl)}`);

/** The scorecard as plain text for the 5 PM report. Pure. */
export function scorecardText(day: string, card: Scorecard): string {
  const lines = [`EXIT STYLE SCORECARD, paper, ${day} (New York)`];
  const books = [card.options, card.planOptions].filter((b) => b != null);
  if (card.styles.length + books.length === 0) lines.push("No paper plan closed in the last 30 days.");
  const threeWindows = (s: StyleLine) =>
    lines.push(`${s.label}`, `  Today: ${w(s.today)}.`, `  This week: ${w(s.week)}${s.week.closed > 0 ? (s.week.pl > 0 ? " (ahead for the week)" : " (behind for the week)") : ""}.`, `  Last 30 days: ${w(s.month)}.`);
  card.styles.forEach(threeWindows);
  for (const b of books) {
    threeWindows(b.total);
    lines.push("  By timing rule, last 30 days (a trade bought on two counts on both):", ...b.byTimingRule.map((l) => `    ${l.label}: ${w(l.month)}.`));
  }
  if (card.planUnfilled) lines.push(`The broker's paper copy: ${card.planUnfilled} sold in the last 30 days with no fill price recorded, not counted above.`);
  const passive = card.styles.find((s) => s.key === "cautious");
  if (passive) {
    const rate = passive.month.winRate;
    lines.push(
      rate == null
        ? "Passive against the 70% target: nothing closed yet."
        : `Passive against the 70% target: ${pct(rate)} over ${passive.month.closed} closed in 30 days, ${rate >= PASSIVE_WIN_RATE_TARGET ? "at or above" : "below"} the target.`,
    );
  } else {
    lines.push("Passive against the 70% target: no Passive plan has closed yet.");
  }
  lines.push("Each plan counts once, with all its partial exits added together. A few days is not a record; read the 30-day line.");
  return lines.join("\n");
}
