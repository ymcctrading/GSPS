import { describe, expect, it } from "vitest";
import { decisionRecordFields, DECISION_RECORD_SCHEMA_VERSION } from "@/lib/scan/decisionRecord";
import { STORED_STRATEGY_VERSION } from "@/lib/backtest/publicVersion";
import { STRATEGY_VERSION } from "@/lib/backtest/strategyVersion";
import { EXECUTION_TIMEFRAME } from "@/lib/timeframe";
import type { ScanResult } from "@/lib/types";
import type { DecisionLag } from "@/lib/data/latency";

function lag(over: Partial<DecisionLag> = {}): DecisionLag {
  return { delayMs: 900_000, barMs: 900_000, ratio: 1, marketOpen: true, holdsExecute: false, note: "", ...over };
}

function result(over: Partial<ScanResult> = {}): ScanResult {
  return { symbol: "AAPL", levels: null, ...over } as ScanResult;
}

describe("decisionRecordFields", () => {
  it("stores the dated strategy label, never the internal version name", () => {
    const f = decisionRecordFields(result(), null);
    expect(f.strategy_version).toBe(STORED_STRATEGY_VERSION);
    if (STORED_STRATEGY_VERSION !== STRATEGY_VERSION) {
      expect(JSON.stringify(f)).not.toContain(STRATEGY_VERSION);
    }
    expect(f.timeframe).toBe(EXECUTION_TIMEFRAME);
    expect(f.record_schema_version).toBe(DECISION_RECORD_SCHEMA_VERSION);
  });

  it("maps the data lag to session and freshness", () => {
    expect(decisionRecordFields(result({ dataLag: lag({ holdsExecute: true }) }), 3)).toMatchObject({
      session: "open",
      data_freshness_status: "held",
      model_version: 3,
    });
    expect(decisionRecordFields(result({ dataLag: lag({ marketOpen: false }) }), null)).toMatchObject({
      session: "closed",
      data_freshness_status: "delayed",
    });
    expect(decisionRecordFields(result({ dataLag: lag({ delayMs: 0, ratio: 0 }) }), null).data_freshness_status).toBe("realtime");
  });

  it("leaves session and freshness null when the scan carried no lag", () => {
    const f = decisionRecordFields(result(), null);
    expect(f.session).toBeNull();
    expect(f.data_freshness_status).toBeNull();
  });

  it("keeps only an integer model version", () => {
    expect(decisionRecordFields(result(), 2.5).model_version).toBeNull();
    expect(decisionRecordFields(result(), Number.NaN).model_version).toBeNull();
    expect(decisionRecordFields(result(), 7).model_version).toBe(7);
  });

  it("copies the pivot plan's three fields and nulls non-finite levels", () => {
    const r = result({
      levels: {
        pivotPlan: { confirmation: "close below 98", invalidation: Number.NaN, firstTarget: 95, cancelIf: "x" },
      } as unknown as ScanResult["levels"],
    });
    expect(decisionRecordFields(r, null).pivot_plan).toEqual({
      confirmation: "close below 98",
      invalidation: null,
      firstTarget: 95,
    });
    expect(decisionRecordFields(result(), null).pivot_plan).toBeNull();
  });
});
