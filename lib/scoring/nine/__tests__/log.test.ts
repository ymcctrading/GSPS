import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar, ScanResult } from "@/lib/types";
import type { MarketDataProvider } from "@/lib/data/provider";
import { redactScanResult } from "@/lib/scoring/public-summary";
import { buildNineRow, ninePhase, recordNineScan, recordNineSetups } from "@/lib/scoring/nine/record";
import { mayScore, ROWS_PER_PASS, scoreNineRows } from "@/lib/scoring/nine/fill";
import { recordNineResults, scoreIntradayRows, sessionBarsFrom } from "@/lib/scoring/nine/results";

type Row = Record<string, unknown>;

/** The few PostgREST calls the log makes, over rows in memory. */
class Fake {
  rows: Row[] = [];
  fail = false;
  from() {
    const filters: ((r: Row) => boolean)[] = [];
    let act: () => Row[] = () => this.rows.filter((r) => filters.every((f) => f(r)));
    const q = {
      select: () => q,
      order: () => q,
      limit: () => q,
      eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
      is: (k: string, v: unknown) => (filters.push((r) => (r[k] ?? null) === v), q),
      in: (k: string, v: unknown[]) => (filters.push((r) => v.includes(r[k])), q),
      gte: (k: string, v: string) => (filters.push((r) => String(r[k]) >= v), q),
      lte: (k: string, v: string) => (filters.push((r) => String(r[k]) <= v), q),
      update: (values: Row) => {
        act = () => {
          const hit = this.rows.filter((r) => filters.every((f) => f(r)));
          hit.forEach((r) => Object.assign(r, values));
          return hit;
        };
        return q;
      },
      upsert: (rows: Row[], o: { ignoreDuplicates?: boolean }) => {
        act = () =>
          rows.filter((n) => {
            const old = this.rows.find((r) => r.session_date === n.session_date && r.symbol === n.symbol && r.phase === n.phase);
            if (!old) this.rows.push({ ...n });
            else if (!o.ignoreDuplicates) Object.assign(old, n);
            return !old || !o.ignoreDuplicates;
          });
        return q;
      },
      then: (ok: (v: unknown) => unknown) => Promise.resolve(this.fail ? { data: null, error: { message: "down" } } : { data: act().map((r) => ({ ...r })), error: null }).then(ok),
    };
    return q;
  }
}
const client = (f: Fake) => f as unknown as SupabaseClient;

const PRE = "2026-12-29T13:00:00.000Z"; // 8:00 AM New York
const DURING = "2026-12-29T15:00:00.000Z"; // 10:00 AM

function scan(o: Partial<ScanResult> = {}): ScanResult {
  return {
    symbol: "AAA",
    scannedAt: PRE,
    currentPrice: 100.5,
    dayRange: 4,
    direction: "bullish",
    levels: { entry: 100, stopLoss: 97, takeProfit1: 106, masterProfit: 110 },
    decision: { score: 5, outputState: "Watch", breakdown: [] },
    nineSetup: { level: { price: 100, since: "2026-11-02", crossed: true }, indicationShown: true, tp1BeyondRisk: true, holds: [], rejected: false },
    ...o,
  } as unknown as ScanResult;
}

describe("what is logged", () => {
  it("the session and phase follow New York time, summer and winter", () => {
    expect(ninePhase("2026-12-29T14:29:59Z", "AAA")).toEqual({ session: "2026-12-29", phase: "pre_open" });
    expect(ninePhase("2026-12-29T14:30:00Z", "AAA")).toEqual({ session: "2026-12-29", phase: "intraday" });
    expect(ninePhase("2026-07-06T13:30:00Z", "AAA").phase).toBe("intraday");
    // A Saturday sweep is for the next session; New Year's Day has none.
    expect(ninePhase("2027-01-01T05:10:00Z", "AAA")).toEqual({ session: "2027-01-04", phase: "pre_open" });
  });
  it("any score with a buy plan, and nothing else", () => {
    expect(buildNineRow(scan(), "s")).toMatchObject({ session_date: "2026-12-29", phase: "pre_open", reach: "quarter", current_score: 5, withdrawn_at: null });
    expect(buildNineRow(scan({ nineSetup: undefined }), "s")).toBeNull();
    expect(buildNineRow(scan({ nineSetup: { ...scan().nineSetup!, rejected: true } }), "s")).toBeNull();
    expect(buildNineRow(scan({ direction: "bearish" }), "s")).toBeNull();
    expect(buildNineRow(scan({ error: "x" }), "s")).toBeNull();
    expect(buildNineRow(scan({ symbol: "BTC/USD" }), "s")).toBeNull();
  });
  it("never leaves the server", () => {
    const sent = redactScanResult(scan({ gann: { fanLines: [], squareOf9: [], retracementLevels: [], digitalRootConfluences: [], angleSlopes: [], timeCycleDates: [] } as never }));
    expect(JSON.stringify(sent)).not.toContain("nineSetup");
  });
});

describe("recordNineSetups", () => {
  let db: Fake;
  beforeEach(() => void (db = new Fake()));
  it("a re-read before the open replaces the row; one with no buy left withdraws it; a new buy brings it back", async () => {
    await recordNineSetups(client(db), [scan(), scan({ symbol: "BBB" })], "a");
    await recordNineSetups(client(db), [scan({ currentPrice: 102 }), scan({ symbol: "BBB", nineSetup: undefined })], "b");
    expect(db.rows).toHaveLength(2);
    expect(db.rows[0]).toMatchObject({ price_at_scan: 102, source: "b", withdrawn_at: null });
    expect(db.rows[1].withdrawn_at).toBeTruthy();
    await recordNineSetups(client(db), [scan({ symbol: "BBB" })], "c");
    expect(db.rows[1].withdrawn_at).toBeNull();
  });
  it("a stock read twice keeps the read with the plan, and a failed read withdraws nothing", async () => {
    await recordNineSetups(client(db), [scan(), scan({ nineSetup: undefined, direction: "bearish" })], "a");
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].withdrawn_at).toBeNull();
    await recordNineSetups(client(db), [scan({ nineSetup: undefined }), scan({ error: "x" })], "b");
    expect(db.rows[0].withdrawn_at).toBeNull();
  });
  it("a scan that threw doesn't cost the batch its rows", async () => {
    expect((await recordNineSetups(client(db), [{ error: "boom" } as ScanResult, scan()], "a")).recorded).toBe(1);
  });
  it("during the session adds only stocks not on the list, once, and withdraws nothing", async () => {
    await recordNineSetups(client(db), [scan()], "a");
    const later = [scan({ scannedAt: DURING }), scan({ symbol: "NEW", scannedAt: DURING })];
    expect((await recordNineSetups(client(db), later, "b")).recorded).toBe(1);
    expect((await recordNineSetups(client(db), [scan({ symbol: "NEW", scannedAt: DURING, currentPrice: 1 })], "c")).recorded).toBe(0);
    await recordNineSetups(client(db), [scan({ scannedAt: DURING, nineSetup: undefined })], "d");
    expect(db.rows.map((r) => [r.symbol, r.phase, r.price_at_scan, r.withdrawn_at])).toEqual([["AAA", "pre_open", 100.5, null], ["NEW", "intraday", 100.5, null]]);
  });
  it("a database failure never reaches the scan", async () => {
    db.fail = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(recordNineSetups(client(db), [scan()], "a")).resolves.toEqual({ recorded: 0, withdrawn: 0 });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it("the market scan's runs after the close are left out", async () => {
    await recordNineScan(client(db), [scan({ scannedAt: "2026-12-30T00:00:10Z" }), scan({ scannedAt: "2026-12-29T21:00:10Z" })]);
    expect(db.rows).toHaveLength(0);
    await recordNineScan(client(db), [scan()]);
    expect(db.rows).toHaveLength(1);
  });
});

// ---- the session itself

const minute = (hhmm: string, o: number, h: number, l: number, c: number, day = "2026-12-29"): Bar => ({ t: new Date(Date.parse(`${day}T${hhmm}:00Z`)).toISOString(), o, h, l, c, v: 10 });
/** The regular session (14:30 to 21:00 UTC) at `every` minutes, at 103 unless named. */
function session(every: number, named: Record<string, [number, number, number, number]>, day = "2026-12-29"): Bar[] {
  const out: Bar[] = [];
  let last: [number, number, number, number] = [103, 103.2, 102.8, 103];
  for (let m = 14 * 60 + 30; m < 21 * 60; m += every) {
    const k = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    if (named[k]) {
      last = named[k];
      out.push(minute(k, ...last, day));
    } else out.push(minute(k, last[3], last[3], last[3], last[3], day));
  }
  return out;
}
const dailyBars = Array.from({ length: 40 }, (_, i) => {
  const c = 100 + (i % 2);
  return { t: new Date(Date.parse("2026-11-15T05:00:00Z") + i * 86_400_000).toISOString(), o: c, h: c + 2, l: c - 2, c, v: 1000 } as Bar;
});

function feed(over: Partial<Record<string, Bar[]>> = {}) {
  const calls: string[] = [];
  const fetchBarsBatch = vi.fn(async (symbols: string[], tf: string) => {
    calls.push(tf);
    const bars = over[tf] ?? (tf === "15Min" ? session(15, { "15:00": [101, 101, 99.9, 100] }) : tf === "1Min" ? session(1, { "15:15": [100, 100, 100, 100], "16:00": [100, 101, 99.5, 101] }) : dailyBars);
    return new Map(symbols.map((s) => [s, bars]));
  });
  return { calls, provider: { fetchBarsBatch, fetchBars: async () => dailyBars } as unknown as MarketDataProvider };
}
const AFTER = new Date("2026-12-29T23:04:00Z");
const far = () => Date.now() + 60_000;

describe("scoring", () => {
  it("a pre-open row only before the open, an intraday row only after the close", () => {
    const pre = { session_date: "2026-12-29", symbol: "AAA", phase: "pre_open" as const };
    expect(mayScore(pre, new Date("2026-12-29T14:29:00Z"))).toBe(true);
    expect(mayScore(pre, new Date("2026-12-29T14:30:00Z"))).toBe(false);
    expect(mayScore(pre, new Date("2026-12-28T22:00:00Z"))).toBe(true);
    expect(mayScore({ ...pre, phase: "intraday" }, new Date("2026-12-29T20:00:00Z"))).toBe(false);
    expect(mayScore({ ...pre, phase: "intraday" }, AFTER)).toBe(true);
  });
  it("scores a row once, again after a re-read, and never after the open", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-29T13:10:00Z"), toFake: ["Date"] });
    try {
      const db = new Fake();
      const { provider } = feed();
      await recordNineSetups(client(db), [scan()], "a");
      const go = () => scoreNineRows(client(db), "2026-12-29", "pre_open", far(), provider);
      expect(await go()).toEqual({ scored: 1, left: 0, failed: 0 });
      expect(db.rows[0]).toMatchObject({ verdict: expect.any(String), score: expect.any(Number) });
      expect((await go()).scored).toBe(0);
      vi.setSystemTime(new Date("2026-12-29T14:05:00Z"));
      await recordNineSetups(client(db), [scan({ scannedAt: "2026-12-29T14:00:10.000Z" })], "b");
      expect((await go()).scored).toBe(1);
      db.rows[0].scored_at = null;
      vi.setSystemTime(new Date("2026-12-29T14:31:00Z"));
      expect((await go()).scored).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("a pass is capped, and the next takes the rest", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-29T13:10:00Z"), toFake: ["Date"] });
    try {
      const db = new Fake();
      await recordNineSetups(client(db), Array.from({ length: ROWS_PER_PASS + 5 }, (_, i) => scan({ symbol: `S${i}` })), "a");
      const go = () => scoreNineRows(client(db), "2026-12-29", "pre_open", far(), feed().provider);
      expect(await go()).toEqual({ scored: ROWS_PER_PASS, left: 5, failed: 0 });
      expect(await go()).toEqual({ scored: 5, left: 0, failed: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
  it("no bars is a failed read, left for the next pass", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-29T13:10:00Z"), toFake: ["Date"] });
    try {
      const db = new Fake();
      await recordNineSetups(client(db), [scan()], "a");
      expect(await scoreNineRows(client(db), "2026-12-29", "pre_open", far(), feed({ "1Day": [] }).provider)).toEqual({ scored: 0, left: 1, failed: 1 });
      expect(db.rows[0].scored_at).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("results", () => {
  const logged = async (o: Partial<ScanResult> = {}) => {
    const db = new Fake();
    await recordNineSetups(client(db), [scan(o)], "a");
    return db;
  };
  it("fills after the bar that reached the entry and stores the three readings", async () => {
    const db = await logged();
    expect(await recordNineResults(client(db), AFTER, far(), feed().provider)).toEqual({ settled: 1, left: 0 });
    expect(db.rows[0]).toMatchObject({ result: "working_towards", fill_price: 100, filled_at: "2026-12-29T15:15:00.000Z" });
    expect(Object.keys(db.rows[0].outcomes as object)).toEqual(["today", "quarter", "half"]);
    expect((await recordNineResults(client(db), AFTER, far(), feed().provider)).settled).toBe(0);
  });
  it("waits for the session to end", async () => {
    const db = await logged();
    const f = feed();
    expect((await recordNineResults(client(db), new Date("2026-12-29T20:59:00Z"), far(), f.provider)).settled).toBe(0);
    expect(f.calls).toEqual([]);
  });
  it("a price that never came down is not filled, and costs no minute bars", async () => {
    const db = await logged();
    const f = feed({ "15Min": session(15, {}) });
    await recordNineResults(client(db), AFTER, far(), f.provider);
    expect(db.rows[0].result).toBe("not_filled");
    expect(f.calls).toEqual(["15Min"]);
  });
  it("an intraday row fills only after it was scanned", async () => {
    const db = await logged({ scannedAt: "2026-12-29T15:20:00.000Z" });
    await recordNineResults(client(db), AFTER, far(), feed({ "15Min": session(15, { "15:00": [101, 101, 99.9, 100], "15:15": [103, 103, 103, 103] }) }).provider);
    expect(db.rows[0]).toMatchObject({ phase: "intraday", result: "not_filled" });
  });
  it("missing bars are read again for a week, then marked", async () => {
    const db = await logged();
    const f = feed({ "15Min": [] });
    expect(await recordNineResults(client(db), AFTER, far(), f.provider)).toEqual({ settled: 0, left: 1 });
    expect(db.rows[0]).toMatchObject({ checked_at: AFTER.toISOString() });
    expect(db.rows[0].result).toBeUndefined();
    await recordNineResults(client(db), new Date("2027-01-06T23:00:00Z"), far(), f.provider);
    expect(db.rows[0].result).toBe("no_data");
  });
  it("skips a row withdrawn before the open", async () => {
    const db = await logged();
    db.rows[0].withdrawn_at = "x";
    expect(await recordNineResults(client(db), AFTER, far(), feed().provider)).toEqual({ settled: 0, left: 0 });
  });
  it("scores the session's own finds after the close", async () => {
    vi.useFakeTimers({ now: AFTER, toFake: ["Date"] });
    try {
      const db = await logged({ scannedAt: DURING });
      expect(await scoreIntradayRows(client(db), AFTER, far(), feed().provider)).toBe(1);
      expect(await scoreIntradayRows(client(db), AFTER, far(), feed().provider)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("reads the regular session only, to 1:00 PM on an early close", () => {
    const all = [minute("14:15", 1, 1, 1, 1), minute("14:30", 1, 1, 1, 1), minute("20:59", 1, 1, 1, 1), minute("21:00", 1, 1, 1, 1)];
    expect(sessionBarsFrom(all, "2026-12-29", 0)).toHaveLength(2);
    const half = [minute("17:59", 1, 1, 1, 1, "2026-12-24"), minute("18:00", 1, 1, 1, 1, "2026-12-24")];
    expect(sessionBarsFrom(half, "2026-12-24", 0)).toHaveLength(1);
  });
});
