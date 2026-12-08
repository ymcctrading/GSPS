/**
 * The canonical decision record's fields (docs/CANONICAL_DECISION_RECORD_DESIGN.md,
 * migration 0161): what a stored verdict carries so a trade traces back to the
 * decision it came from, the rules and model that produced it, and the data it
 * was read on. One builder for every path that stores a verdict, the daily
 * lists (`lib/scan/publish.ts#buildScanRows`) and a member's own scan
 * (`app/api/batch-scan/route.ts`), so both write the same shape.
 *
 * Member-readable rows: the fields are neutral (a dated strategy label, a
 * model number, the session, the timeframe, a freshness word and the plan's
 * own counter-scenario, already shown on the card). No score breakdown.
 *
 * Three-question basis: 1. Method: no rule of its own; it records which rules
 * decided (`STORED_STRATEGY_VERSION`). 2. No periodicity claim. 3. Cause and
 * Effect: every effect (a trade) is traced to its cause (the decision record).
 * Law of Creation: decision ⊗ trade, joined by `orders.scan_result_id`, makes
 * a third neither holds alone, the audit line from verdict to fill.
 */

import type { ScanResult } from "@/lib/types";
import { EXECUTION_TIMEFRAME } from "@/lib/timeframe";
import { STORED_STRATEGY_VERSION } from "@/lib/backtest/publicVersion";

/** The record's shape version. Bump when the fields below change meaning. */
export const DECISION_RECORD_SCHEMA_VERSION = 1;

export type DecisionSession = "open" | "closed";
export type DataFreshness = "realtime" | "delayed" | "held";

export interface DecisionRecordFields {
  strategy_version: string;
  model_version: number | null;
  session: DecisionSession | null;
  timeframe: string;
  data_freshness_status: DataFreshness | null;
  pivot_plan: { confirmation: string; invalidation: number | null; firstTarget: number | null } | null;
  record_schema_version: number;
}

/**
 * The fields for one scanned verdict. `modelVersion` is the live
 * score-adjustment model's version the scan ran with
 * (`getActiveWeightSet().version`), null on the uniform default weights.
 * Pure.
 */
export function decisionRecordFields(r: ScanResult, modelVersion: number | null): DecisionRecordFields {
  const lag = r.dataLag;
  const freshness: DataFreshness | null = !lag
    ? null
    : lag.holdsExecute
      ? "held"
      : lag.delayMs > 0
        ? "delayed"
        : "realtime";
  const pivot = r.levels?.pivotPlan;
  return {
    strategy_version: STORED_STRATEGY_VERSION,
    model_version: Number.isInteger(modelVersion) ? modelVersion : null,
    session: lag ? (lag.marketOpen ? "open" : "closed") : null,
    timeframe: EXECUTION_TIMEFRAME,
    data_freshness_status: freshness,
    pivot_plan: pivot
      ? {
          confirmation: pivot.confirmation,
          invalidation: Number.isFinite(pivot.invalidation) ? pivot.invalidation : null,
          firstTarget: Number.isFinite(pivot.firstTarget) ? pivot.firstTarget : null,
        }
      : null,
    record_schema_version: DECISION_RECORD_SCHEMA_VERSION,
  };
}
