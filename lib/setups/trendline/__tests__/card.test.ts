import { describe, expect, it } from "vitest";
import { trendlineBreakView } from "../card";
import { applyBar, openSetup, type SearchContext, type TrendlineState } from "../engine";
import { getEntitlementPolicy } from "@/lib/entitlements/policy";
import type { LiveSetup } from "../live";
import { getTrendlineBreaks } from "../read";
import type { SupabaseClient } from "@supabase/supabase-js";

const ctx: SearchContext = {
  line: 99, lineAtBreak: 100, breakDay: false, highSinceBreak: 104, avgRange: 2, avgVolume: 1, halfway: 98, highSinceLow: 104,
  tops: [118, 130], priorDate: "2026-03-02", priorClose: 101,
};
const waiting = openSetup(ctx, { bar: 0, high: 104 });
const view = (state: TrendlineState, setup: Partial<LiveSetup> = {}, now = "2026-03-03T15:40:00Z") =>
  trendlineBreakView({
    id: 1, symbol: "ABC", version: "early", confirmedAt: "2026-03-03T15:35:00Z",
    setup: { state, confirmDate: "2026-03-03", lastBar: "2026-03-03T15:30:00Z", closedThrough: "2026-03-02", closedThroughPrice: 101, lastPrice: 103, endedOn: null, ...setup },
  }, new Date(now));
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
  it("shows the stop in force after the buy", () => {
    expect(view({ ...open, protecting: true, stopNow: 105 }).model.levels.stop).toBe(105);
  });
  // Only the evening pass has run: everything stands as of the close on Friday, March 6.
  const evening = { closedThrough: "2026-03-06", lastBar: "2026-03-06T20:55:00Z" };
  const MONDAY_11AM = "2026-03-09T15:00:00Z"; // the first session on daylight time
  it("says how far its prices go, and what to check once the market has traded since", () => {
    const night = view(waiting, evening, "2026-03-08T02:45:00Z");
    expect(night).toMatchObject({ checked: "Checked through the close on Mar 6", behind: null });
    const midSession = view(waiting, evening, MONDAY_11AM);
    expect(midSession.checked).toBe("Checked through the close on Mar 6");
    expect(midSession.behind).toContain("check whether price has already reached a buy price, the first target or the stop");
    expect(view(open, evening, MONDAY_11AM).behind).toContain("the stop or the first target");
    expect(view(waiting).checked).toBe("Checked through Mar 3, 10:35 AM ET");
    expect(view(waiting).behind).toBeNull();
  });
  it("names the open to sell at, and says when it has passed", () => {
    const st = { ...open, sellAtOpen: true };
    const before = view(st, evening, "2026-03-09T13:29:00Z");
    expect(before).toMatchObject({ statusLabel: "Sell at the open on Mar 9", notes: [] });
    expect(before.model.synopsis).toContain("Sell at the open on Mar 9.");
    const after = view(st, evening, MONDAY_11AM);
    expect(after.statusLabel).toBe("Sale was due at the open on Mar 9");
    expect(after.model.synopsis).toContain("which has passed");
  });
  it("doesn't call it a dip when price is already under the buy price", () => {
    const v = view(waiting, { ...evening, lastPrice: waiting.dip - 0.2 }, "2026-03-08T02:45:00Z");
    expect(v.entryText).toMatch(/^\$\d+\.\d\d or lower$/);
    expect(v.model.synopsis).toMatch(/Buy at the open on Mar 9, at \$\d+\.\d\d or lower, or on a new high at \$104\.01/);
    expect(textOf(v)).not.toMatch(/on a dip|A dip/);
  });
  it("offers the next open on either side of the buy price when the new high is under it, as the rules buy it", () => {
    // The line at $100, a close at $100.40 after a high of $100.60.
    const st = openSetup({ ...ctx, line: 100, highSinceBreak: 0, breakDay: true }, { bar: 0, high: 100.6 });
    expect(st.newHigh).toBeLessThan(st.dip);
    const v = view(st, { ...evening, lastPrice: 100.4 }, "2026-03-08T02:45:00Z");
    expect(v.entryText).toBe("at the open on Mar 9");
    expect(v.model.levels.entry).toBeNull();
    expect(v.notes[0].items[0]).toMatch(/Buy at the open on Mar 9, at \$101\.\d\d or lower\./);
    expect(v.notes[0].items[1]).toMatch(/If it opens above \$101\.\d\d, buy there: it counts as the new high/);
    // And the rules do buy both.
    expect(applyBar(st, { o: 103, h: 103.2, l: 102.8 }, "2026-03-09")).toMatchObject({ phase: "open", boughtOn: "newHigh", entry: 103, target: 118 });
    expect(applyBar(st, { o: 100.5, h: 100.7, l: 100.3 }, "2026-03-09")).toMatchObject({ phase: "open", boughtOn: "dip", entry: 100.5 });
    // No buy at the first target, or where no earlier high pays, as the card says.
    expect(applyBar(st, { o: 118, h: 119, l: 117 }, "2026-03-09")).toMatchObject({ phase: "ended", entry: null });
    expect(v.notes[1].items).toEqual(expect.arrayContaining(["Price reaching $118.00 before the buy.", "A price so high that no earlier high pays for the risk."]));
    // In the session the next price is the one to buy at.
    expect(view(st, { lastPrice: 100.4 }).entryText).toBe("at the next price");
  });
  it("claims nothing about results and names no source", () => {
    const states: TrendlineState[] = [
      waiting, { ...waiting, newHighTarget: null }, open, { ...open, halfSold: true, protecting: true }, { ...open, sellAtOpen: true },
      ...(["expired", "target_first", "closed_back", "no_target", "opened_under_stop", "data_gap", "stop", "raised_stop", "fell_back"] as const).map((ended) => ({ ...open, phase: "ended" as const, ended })),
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
      closed_through: "2026-03-03", closed_through_price: 101, last_price: 103, ended_on: null, state: waiting, updated_at: "2026-03-03T23:00:00Z",
    });
    const q: Record<string, unknown> = { then: (ok: (v: unknown) => void) => ok({ data: Array.from({ length: 8 }, (_, i) => row(i + 1)), error: null }) };
    for (const m of ["select", "eq", "or", "order", "limit"]) q[m] = (...a: unknown[]) => (asked.push([m, ...a]), q);
    const got = await getTrendlineBreaks({ from: () => q } as unknown as SupabaseClient, getEntitlementPolicy("PRACTICE"));
    expect(asked).toContainEqual(["eq", "version", "close"]);
    expect([got.waiting.length, got.moreWaiting]).toEqual([6, 2]);
  });
});
