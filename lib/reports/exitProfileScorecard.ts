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
 * contract rule on paper) is its own line, by premium.
 *
 * Three windows, all New York dates: today, this week (Monday to today; the
 * goal is to be profitable at the week's end) and the last 30 days. Pure; the
 * route (`app/api/automation-report/route.ts`) reads the rows. Losses stay in.
 */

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

export interface StyleLine {
  key: string;
  label: string;
  today: WindowStats;
  week: WindowStats;
  month: WindowStats;
}

/** The owner's win-rate range for the Passive style (2026-12-09: "70%+ ... within my range"). */
export const PASSIVE_WIN_RATE_TARGET = 0.7;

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
export function buildScorecard(args: { day: string; plans: ClosedPlanRow[]; legs: PlanLegRow[]; options: ClosedOptionRow[] }): { styles: StyleLine[]; options: StyleLine | null } {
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

  const optionTrades: Trade[] = [];
  for (const o of args.options) {
    const a = num(o.entry_premium);
    const b = num(o.exit_premium);
    const q = num(o.qty);
    if (a == null || b == null || q == null || !o.closed_at) continue;
    // R for a bought option: the premium paid is the whole risk.
    optionTrades.push({ day: etDay(o.closed_at), pl: (b - a) * q * 100, r: a > 0 ? (b - a) / a : null });
  }
  const opt = windows("options", optionTrades, args.day);
  opt.label = "Options (30-day contracts, by premium)";
  return { styles, options: opt.month.closed > 0 ? opt : null };
}

const money = (n: number) => `${n < 0 ? "-" : n > 0 ? "+" : ""}$${Math.abs(n).toFixed(2)}`;
const pct = (r: number | null) => (r == null ? "n/a" : `${Math.round(r * 100)}%`);
const rTxt = (r: number | null) => (r == null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
const w = (s: WindowStats) => (s.closed === 0 ? "none closed" : `${s.closed} closed, ${s.won} won (${pct(s.winRate)}), mean ${rTxt(s.meanR)}, ${money(s.pl)}`);

/** The scorecard as plain text for the 5 PM report. Pure. */
export function scorecardText(day: string, card: { styles: StyleLine[]; options: StyleLine | null }): string {
  const lines = [`EXIT STYLE SCORECARD, paper, ${day} (New York)`];
  const all = card.options ? [...card.styles, card.options] : card.styles;
  if (all.length === 0) lines.push("No paper plan closed in the last 30 days.");
  for (const s of all) {
    lines.push(`${s.label}`, `  Today: ${w(s.today)}.`, `  This week: ${w(s.week)}${s.week.closed > 0 ? (s.week.pl > 0 ? " (ahead for the week)" : " (behind for the week)") : ""}.`, `  Last 30 days: ${w(s.month)}.`);
  }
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
