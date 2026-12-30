/**
 * Gann's trading unit and the winning run it reads.
 *
 * Until 2026-10-21 this module also held a "bounded dynamic-risk policy"
 * (`resolveRiskBand`, `computePermittedRisk`, `quantityFromPermittedRisk`,
 * `plannedRiskDollars`): risk bands of 1 to 1.75% of equity scaled by setup,
 * execution, market and correlation multipliers. Nothing called it after
 * Gann's capital rules took over sizing and refusal (Q4, Q6, Q12,
 * `lib/risk/gannCapital.ts`), and its bands have no Gann source, so it was
 * removed (review finding R-004; AGENTS.md "Gann answers the question"),
 * with its `policy_values` keys and band constants (2026-10-22).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { readPaperStartingCash } from "@/lib/portfolio/startingCash";

/**
 * Gann's trading unit (A-RISK-04, M-K3; owner, 2026-10-16, Q7). The capital a
 * per-trade risk percent is applied to:
 * - it stays at the starting capital until profits equal it, then doubles,
 *   and doubles again each time the capital doubles (ref: SRC-001: when your
 *   profits equal your original capital, you may double your unit);
 * - it is never raised on the gains of a long run of wins (rule 24: "never
 *   increase your trading after a long run of success"), so during such a run
 *   the step is read from the equity the run began with;
 * - it is never more than the equity that is left, so a loss shrinks it.
 *
 * Engineering choices, labelled: "a long run" is `GANN_LONG_RUN_WINS`
 * consecutive closed wins, the same three the series-of-losses rule counts
 * (`lib/risk/lossSeries.ts`); the unit steps by whole doublings.
 *
 * Three-question basis:
 * 1. Gann: as cited (A-RISK-04, Tier A; M-K3, rule 24).
 * 2. Cycles: no periodicity claim; Dewey does not apply.
 * 3. Hermetic: Cause and Effect (size is earned by profit already banked, not
 *    by a streak) and Polarity (losses shrink the unit at once, gains raise it
 *    only once doubled).
 */
export const GANN_LONG_RUN_WINS = 3;

export interface GannRiskCapitalInput {
  equity: number;
  startingCapital: number;
  /** Closed trades won in a row, most recent first. */
  consecutiveWins: number;
  /** Realised profit of that run of wins, in dollars. */
  streakProfitUsd: number;
}

export interface GannRiskCapital {
  capital: number;
  /** The unit is above the starting capital. */
  doubled: boolean;
  /** A long run of wins held the unit where the run began. */
  frozen: boolean;
}

export function gannRiskCapital(input: GannRiskCapitalInput): GannRiskCapital {
  const { equity, startingCapital, consecutiveWins, streakProfitUsd } = input;
  const longRun = consecutiveWins >= GANN_LONG_RUN_WINS;
  // With no starting capital on record (a live account), only rule 24 can be
  // read: during a long run the unit is the equity the run began with.
  if (!(startingCapital > 0)) {
    const held = longRun && streakProfitUsd > 0;
    return { capital: Math.max(0, held ? equity - streakProfitUsd : equity), doubled: false, frozen: held };
  }
  const unitFor = (e: number) => startingCapital * 2 ** Math.max(0, Math.floor(Math.log2(Math.max(e, startingCapital) / startingCapital) + 1e-12));
  const unit = longRun ? Math.min(unitFor(equity), unitFor(equity - Math.max(streakProfitUsd, 0))) : unitFor(equity);
  return {
    capital: Math.max(0, Math.min(equity, unit)),
    doubled: unit > startingCapital,
    frozen: longRun && unit < unitFor(equity),
  };
}

/**
 * The run of closed wins ending at the latest close, and its realised profit,
 * from `trade_logs` (paper and live closes, journal entries left out, as
 * `lossSeries.ts` reads them).
 * Null when it can't be read; callers then take no step-up.
 * `paperStartingCapital` is what the paper account began with, carried here so
 * every paper trading unit reads the account's own figure; live callers ignore
 * it.
 */
export async function readWinningRun(
  supabase: SupabaseClient,
  userId: string,
): Promise<{ consecutiveWins: number; streakProfitUsd: number; paperStartingCapital: number } | null> {
  let data: unknown[] | null;
  try {
    const res = await supabase
      .from("trade_logs")
      .select("outcome, profit_loss_dollars, exit_timestamp")
      .eq("user_id", userId)
      // Trades GSPS placed, paper or live, as the loss series reads them (R-002).
      .in("mode", ["paper", "live"])
      .in("outcome", ["profit", "loss"])
      .not("exit_timestamp", "is", null)
      .order("exit_timestamp", { ascending: false })
      .limit(50);
    if (res.error) return null;
    data = res.data;
  } catch {
    return null;
  }
  let consecutiveWins = 0;
  let streakProfitUsd = 0;
  for (const row of (data ?? []) as { outcome: string; profit_loss_dollars: number | null }[]) {
    if (row.outcome !== "profit") break;
    consecutiveWins++;
    streakProfitUsd += Number(row.profit_loss_dollars ?? 0);
  }
  return { consecutiveWins, streakProfitUsd, paperStartingCapital: await readPaperStartingCash(supabase, userId) };
}
