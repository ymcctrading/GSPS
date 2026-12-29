import { describe, expect, it } from "vitest";
import { trendlineBreakView } from "../card";
import { openSetup, type SearchContext, type TrendlineState } from "../engine";
import { getEntitlementPolicy } from "@/lib/entitlements/policy";
import { getTrendlineBreaks } from "../read";
import type { SupabaseClient } from "@supabase/supabase-js";

const ctx: SearchContext = {
  line: 99, lineAtBreak: 100, breakDay: false, highSinceBreak: 104, avgRange: 2, avgVolume: 1, halfway: 98, highSinceLow: 104,
  tops: [118, 130], priorDate: "2026-03-02", priorClose: 101,
};
const waiting = openSetup(ctx, { bar: 0, high: 104 });
const view = (state: TrendlineState) =>
  trendlineBreakView({
    id: 1, symbol: "ABC", version: "early", confirmedAt: "2026-03-03T15:35:00Z",
    setup: { state, confirmDate: "2026-03-03", lastBar: "2026-03-03T15:30:00Z", closedThrough: "2026-03-02", closedThroughPrice: 101, endedOn: null },
  });
const open: TrendlineState = { ...waiting, phase: "open", entry: 101, boughtOn: "dip", filledOn: "2026-03-03", tops: [] };
const textOf = (v: ReturnType<typeof view>) => [v.statusLabel, v.confirmed, v.model.synopsis, ...v.notes.flatMap((n) => [n.title, ...n.items])].join(" ");

describe("the card", () => {
  it("gives a waiting setup its entry, stop, first target and what cancels it", () => {
    const v = view(waiting);
    expect(v.model.levels).toEqual({ entry: waiting.dip, stop: waiting.stop, tp1: 118, mtp: null });
    expect(v.confirmed).toBe("Confirmed Mar 3, 10:35 AM ET");
    expect(v.notes.map((n) => n.title)).toEqual(["Two ways in, take only the first", "What cancels it", "After you buy"]);
    expect(textOf(v)).toContain("No buy within 10 more sessions.");
  });
  it("shows the stop in force after the buy, and the sale at the next open", () => {
    expect(view({ ...open, protecting: true, stopNow: 105 }).model.levels.stop).toBe(105);
    expect(view({ ...open, sellAtOpen: true })).toMatchObject({ statusLabel: "Sell at the next open", notes: [] });
  });
  it("claims nothing about results and names no source", () => {
    const states: TrendlineState[] = [
      waiting, { ...waiting, newHighTarget: null }, open, { ...open, halfSold: true, protecting: true }, { ...open, sellAtOpen: true },
      ...(["expired", "target_first", "closed_back", "no_target", "data_gap", "stop", "raised_stop", "fell_back"] as const).map((ended) => ({ ...open, phase: "ended" as const, ended })),
    ];
    for (const s of states) expect(textOf(view(s))).not.toMatch(/\bwin(s|ning)?\b|profit|%|gann|guarantee|undefined|null|NaN/i);
  });
});

describe("which version a member sees", () => {
  it("is decided by tier: the earlier for Expert and Wall Street, the safer for Novice and Pro", async () => {
    expect((["PRACTICE", "STANDARD", "INVESTOR_MODE", "SYSTEM_MASTERY"] as const).map((t) => getEntitlementPolicy(t).trendlineBreakVersion)).toEqual(["close", "close", "early", "early"]);
    const asked: unknown[][] = [];
    const row = (id: number) => ({
      id, symbol: `A${id}`, version: "close", confirm_date: "2026-03-03", confirmed_at: "2026-03-03T21:00:00Z", last_bar: "2026-03-03T21:00:00Z",
      closed_through: "2026-03-03", closed_through_price: 101, ended_on: null, state: waiting, updated_at: "2026-03-03T23:00:00Z",
    });
    const q: Record<string, unknown> = { then: (ok: (v: unknown) => void) => ok({ data: Array.from({ length: 8 }, (_, i) => row(i + 1)), error: null }) };
    for (const m of ["select", "eq", "or", "order", "limit"]) q[m] = (...a: unknown[]) => (asked.push([m, ...a]), q);
    const got = await getTrendlineBreaks({ from: () => q } as unknown as SupabaseClient, getEntitlementPolicy("PRACTICE"));
    expect(asked).toContainEqual(["eq", "version", "close"]);
    expect([got.waiting.length, got.moreWaiting]).toEqual([6, 2]);
  });
});
