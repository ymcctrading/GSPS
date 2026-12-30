import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";
import { TIER_PAPER_FIGURES } from "@/lib/demo/tierFigures";
import { excursions, exitReasonOf, finishTierRun, readTierRules, rulesHashOf, sampleAt, spyContext, startTierRun } from "@/lib/demo/tierRecords";
import { paperTradingUnit } from "@/lib/trade/resting-entry-guard";

const bar = (t: string, h: number, l: number, c = (h + l) / 2): Bar => ({ t, o: c, h, l, c, v: 1 });

describe("the tier figures", () => {
  it("are the same in the migration as in the code", () => {
    const sql = readFileSync("supabase/migrations/0174_tier_paper_stage1.sql", "utf8").replace(/::numeric/g, "");
    for (const [tier, f] of Object.entries(TIER_PAPER_FIGURES)) {
      const row = sql.match(new RegExp(`\\('${tier}',\\s*([^)]*)\\)`))![1].split(",").map((v) => v.trim());
      expect(row).toEqual([
        String(f.startingCash),
        String(f.floor),
        "dollars" in f.risk ? String(f.risk.dollars) : "null",
        "pct" in f.risk ? String(f.risk.pct) : "null",
      ]);
    }
  });
});

describe("an account's own starting capital", () => {
  const run = { consecutiveWins: 0, streakProfitUsd: 0 };
  it("sets the trading unit, which doubles only when the account has", () => {
    expect(paperTradingUnit(4_900, { ...run, paperStartingCapital: 2_500 })).toBe(2_500);
    expect(paperTradingUnit(5_000, { ...run, paperStartingCapital: 2_500 })).toBe(5_000);
    expect(paperTradingUnit(2_000, { ...run, paperStartingCapital: 2_500 })).toBe(2_000);
    expect(paperTradingUnit(150_000, run)).toBe(100_000);
  });
});

describe("the rules hash", () => {
  it("ignores key order and moves with any rule", () => {
    expect(rulesHashOf({ a: 1, b: { c: 2, d: 3 } })).toBe(rulesHashOf({ b: { d: 3, c: 2 }, a: 1 }));
    expect(rulesHashOf({ a: 1, b: { c: 2, d: 3 } })).not.toBe(rulesHashOf({ a: 1, b: { c: 2, d: 4 } }));
  });
  it("gives a trade the sample in force when it was made", () => {
    const samples = [
      { rules_hash: "a", started_at: "2026-12-28T12:00:00Z" },
      { rules_hash: "b", started_at: "2026-12-29T12:00:00Z" },
      { rules_hash: "a", started_at: "2026-12-30T12:00:00Z" },
    ];
    expect(sampleAt(samples, "2026-12-28T11:00:00Z")).toBeNull();
    expect(sampleAt(samples, "2026-12-29T12:00:00Z")?.rules_hash).toBe("b");
    expect(sampleAt(samples, "2026-12-31T00:00:00Z")?.rules_hash).toBe("a");
  });
});

describe("the rules an account is recorded under", () => {
  const db = (prefs: unknown) =>
    ({
      from: (table: string) => {
        const q = { select: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: table === "settings" ? { prefs } : null, error: null }) };
        return q;
      },
    }) as unknown as SupabaseClient;
  it("carry each tier's raised stop and the account's own exit switch", async () => {
    const novice = await readTierRules(db(null), "u", "PRACTICE");
    const wallStreet = await readTierRules(db(null), "u", "SYSTEM_MASTERY");
    expect(novice.raisedStop).toEqual({ start: 0.25, keep: 0.5, minAboveFill: 0.04, atrSessions: 14 });
    expect(wallStreet.raisedStop).toMatchObject({ start: 0.5 });
    expect(rulesHashOf({ ...novice, raisedStop: wallStreet.raisedStop })).not.toBe(rulesHashOf(novice));
    expect(novice.protectProfits).toBe(false);
  });
});

describe("excursions", () => {
  const base = { entry: 100, exit: 98, enteredAt: Date.parse("2026-12-28T15:00:30Z"), exitedAt: Date.parse("2026-12-28T15:03:30Z"), barMs: 60_000 };
  const bars = [
    bar("2026-12-28T15:00:00Z", 150, 50), // holds prices from before the entry
    bar("2026-12-28T15:01:00Z", 103, 99),
    bar("2026-12-28T15:02:00Z", 101, 97.5),
    bar("2026-12-28T15:03:00Z", 160, 40), // holds prices from after the exit
  ];
  it("reads only bars wholly inside the trade", () => {
    expect(excursions({ ...base, long: true, bars })).toEqual({ favorable: 3, adverse: 2.5 });
    expect(excursions({ ...base, long: false, bars })).toEqual({ favorable: 2.5, adverse: 3 });
  });
  it("counts the exit itself when no bar fits", () => {
    expect(excursions({ ...base, long: true, bars: [] })).toEqual({ favorable: 0, adverse: 2 });
  });
});

describe("the exit reason", () => {
  it("tells the first stop from a moved one", () => {
    expect(exitReasonOf("stop_loss", { stop: 97, appliedStop: 97 })).toBe("initial_stop");
    expect(exitReasonOf("stop_loss", { stop: 97, appliedStop: null })).toBe("initial_stop");
    expect(exitReasonOf("stop_loss", { stop: 97, appliedStop: 100 })).toBe("moved_stop");
    expect(exitReasonOf("master_target", { stop: 97, appliedStop: 100 })).toBe("master_target");
  });
});

describe("market context", () => {
  const days = Array.from({ length: 22 }, (_, i) => new Date(Date.UTC(2026, 10, 25 + i, 5)).toISOString());
  it("never reads the day of the fill", () => {
    const flat = days.map((t) => bar(t, 100, 100, 100));
    flat[21] = bar(days[21], 999, 999, 999);
    const read = spyContext(flat, new Date(Date.UTC(2026, 11, 16, 15)));
    expect(read).toEqual({ spyClose: 100, spyChange20Pct: 0, spyTrend: "up", spyVolatility20Pct: 0 });
  });
  it("gives no trend on a short history", () => {
    expect(spyContext([bar(days[0], 1, 1, 1)], new Date()).spyTrend).toBeNull();
  });
});

describe("run records", () => {
  function db(fail = false) {
    const writes: { table: string; kind: string; row: Record<string, unknown> }[] = [];
    const client = {
      from(table: string) {
        const q: Record<string, unknown> = {};
        let kind = "select";
        for (const m of ["select", "eq", "order", "limit"]) q[m] = () => q;
        for (const m of ["insert", "update"]) q[m] = (row: Record<string, unknown>) => ((kind = m), writes.push({ table, kind: m, row }), q);
        const result = () => ({ data: kind === "insert" && table === "tier_paper_runs" ? { id: 7 } : null, error: fail ? { message: "down" } : null });
        q.maybeSingle = () => Promise.resolve(result());
        q.then = (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok);
        return q;
      },
    } as unknown as SupabaseClient;
    return { client, writes };
  }
  it("opens before trading, under a sample, and closes once with the result", async () => {
    const { client, writes } = db();
    const run = await startTierRun(client, { tier: "PRACTICE", userId: "u", engine: "guided", now: new Date("2026-12-29T02:00:00Z") });
    await finishTierRun(client, run, { outcome: "no_trade", result: { skipped: [] } });
    expect(writes.map((w) => `${w.kind} ${w.table}`)).toEqual(["insert tier_paper_samples", "insert tier_paper_runs", "update tier_paper_runs"]);
    expect(writes[1].row).toMatchObject({ session_date: "2026-12-28", rules_hash: writes[0].row.rules_hash });
    expect(writes[2].row).toMatchObject({ outcome: "no_trade", result: { skipped: [] } });
  });
  it("never throws into the run it records", async () => {
    const { client } = db(true);
    const run = await startTierRun(client, { tier: "PRACTICE", userId: "u", engine: "guided" });
    expect(run.id).toBeNull();
    await expect(finishTierRun(client, run, { outcome: "error" })).resolves.toBeUndefined();
  });
});
