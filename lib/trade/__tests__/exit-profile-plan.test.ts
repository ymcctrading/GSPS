import { describe, expect, it } from "vitest";
import {
  buildStoredProfile,
  planProfileSteps,
  profileColumnsFor,
  profileIdFor,
  readStoredProfile,
  stepTotals,
  withSteps,
} from "@/lib/trade/exit-profile-plan";

const long = { long: true, entry: 100, stop: 96, tp1: 106, mtp: 114 };

describe("buildStoredProfile", () => {
  it("cautious: half halfway to TP1, the rest at TP1, the entry locked at that first sale", () => {
    const p = buildStoredProfile("cautious", long)!;
    expect(p.legs.scaleOuts).toEqual([{ price: 103, fraction: 0.5, skipWhenConfirmed: false }]);
    expect(p.legs.protect).toEqual({ tp1: 103, mtp: 106 });
    expect(p.steps).toEqual([]);
  });
  it("aggressive sells nothing: only the 3-point lock and the weekly trail", () => {
    const p = buildStoredProfile("aggressive", long)!;
    expect(p.legs.scaleOuts).toBeUndefined();
    expect(p.legs.protect?.mtp).toBeNull();
    expect(p.legs.trail?.sessions).toBe(5);
    expect(readStoredProfile(JSON.parse(JSON.stringify(p)))).toEqual(p);
    expect(readStoredProfile({ id: "aggressive", legs: { trail: { offset: -1, sessions: 5 } } })).toBeNull();
  });
  it("a long at an all-time high gets no legs", () => {
    expect(buildStoredProfile("cautious", { ...long, allTimeHigh: 100 })).toBeNull();
  });
  it("round-trips through the stored column", () => {
    const p = buildStoredProfile("goldilocks", long)!;
    expect(readStoredProfile(JSON.parse(JSON.stringify(p)))).toEqual(p);
    expect(readStoredProfile(null)).toBeNull();
    expect(readStoredProfile({ id: "nope", legs: {} })).toBeNull();
  });
});

describe("planProfileSteps", () => {
  const confirmedNo = async () => false;
  const base = (over: Partial<Parameters<typeof planProfileSteps>[0]> = {}) => ({
    profile: buildStoredProfile("stepped", long)!,
    side: "long" as const,
    best: 105,
    origQty: 10,
    runnerQty: 10,
    confirmed: confirmedNo,
    ...over,
  });

  it("sells nothing before the first zone is reached", async () => {
    expect(await planProfileSteps(base())).toEqual([]);
  });
  it("reduces half at TP1 once the best price has touched it", async () => {
    expect(await planProfileSteps(base({ best: 106 }))).toEqual([{ kind: "reduce", i: 0, qty: 5, price: 106 }]);
  });
  it("does not sell a step twice", async () => {
    const profile = withSteps(buildStoredProfile("stepped", long)!, [{ kind: "reduce", i: 0, qty: 5, price: 106 }], "t");
    expect(await planProfileSteps(base({ profile, best: 110, runnerQty: 5 }))).toEqual([]);
  });
  it("cautious (no skip rule) reduces halfway to TP1 even when volume and volatility confirm", async () => {
    const profile = buildStoredProfile("cautious", long)!;
    expect(await planProfileSteps(base({ profile, best: 102.9 }))).toEqual([]);
    expect(await planProfileSteps(base({ profile, best: 104, confirmed: async () => true }))).toEqual([{ kind: "reduce", i: 0, qty: 5, price: 103 }]);
  });
  it("stepped skips the first step when volume and volatility confirm, and says so once", async () => {
    const stepped = buildStoredProfile("stepped", long)!;
    const acts = await planProfileSteps(base({ profile: stepped, best: 107, confirmed: async () => true }));
    expect(acts).toEqual([{ kind: "skip", i: 0, price: 106 }]);
    const profile = withSteps(stepped, acts, "t");
    expect(await planProfileSteps(base({ profile, best: 108, confirmed: async () => true }))).toEqual([]);
  });
  it("never sells the last share", async () => {
    expect(await planProfileSteps(base({ best: 106, origQty: 1, runnerQty: 1 }))).toEqual([{ kind: "too_small", i: 0, price: 106 }]);
    const a = await planProfileSteps(base({ best: 106, origQty: 2, runnerQty: 2 }));
    expect(a).toEqual([{ kind: "reduce", i: 0, qty: 1, price: 106 }]);
  });
  it("a short reduces when the best price falls to the level", async () => {
    const p = buildStoredProfile("stepped", { long: false, entry: 100, stop: 104, tp1: 94, mtp: 86 })!;
    expect(await planProfileSteps(base({ profile: p, side: "short", best: 95 }))).toEqual([]);
    expect(await planProfileSteps(base({ profile: p, side: "short", best: 94 }))).toEqual([{ kind: "reduce", i: 0, qty: 5, price: 94 }]);
  });
  it("balanced reduces half at 1.5 risks", async () => {
    const p = buildStoredProfile("goldilocks", long)!;
    expect(await planProfileSteps(base({ profile: p, best: 105.9 }))).toEqual([]);
    expect(await planProfileSteps(base({ profile: p, best: 106 }))).toEqual([{ kind: "reduce", i: 0, qty: 5, price: 106 }]);
  });
  it("two priced steps: both can fill in one pass, the second taking its own share", async () => {
    const p = buildStoredProfile("stepped", { ...long, tp2: 110 })!;
    const a = await planProfileSteps(base({ profile: p, best: 111, confirmed: async () => false }));
    expect(a).toEqual([
      { kind: "reduce", i: 0, qty: 5, price: 106 },
      { kind: "reduce", i: 1, qty: 3, price: 110 }, // a quarter of 10, rounded
    ]);
  });
  it("a skipped first step hands its share to the next", async () => {
    const p = buildStoredProfile("stepped", { ...long, tp2: 110 })!;
    const a = await planProfileSteps(base({ profile: p, best: 111, confirmed: async () => true }));
    expect(a).toEqual([
      { kind: "skip", i: 0, price: 106 },
      { kind: "reduce", i: 1, qty: 8, price: 110 }, // 0.5 + 0.25 of 10, capped to leave one share
    ]);
  });
});

describe("stepTotals and withSteps", () => {
  it("counts only shares actually sold", () => {
    const p = withSteps(buildStoredProfile("stepped", long)!, [{ kind: "reduce", i: 0, qty: 5, price: 106 }, { kind: "skip", i: 1, price: 110 }], "t");
    expect(stepTotals(p)).toEqual({ qty: 5, notional: 530 });
    expect(stepTotals(null)).toEqual({ qty: 0, notional: 0 });
  });
});

describe("profileColumnsFor", () => {
  const sb = {} as never;
  const input = { symbol: "AAPL", side: "long" as const, entry: 100, stop: 96, tp1: 106, mtp: 114, now: new Date("2026-12-08T15:00:00Z") };
  it("puts the tier's profile on the plan", async () => {
    const out = await profileColumnsFor(sb, "u", input, { tier: async () => "STANDARD", bars: async () => ({ bars: [{ h: 130 }], monthly: [] }) });
    expect(out.exit_profile?.id).toBe("cautious");
  });
  it("an Expert's default profile (aggressive) carries the 3-point lock and the weekly trail", async () => {
    const out = await profileColumnsFor(sb, "u", input, { tier: async () => "INVESTOR_MODE", bars: async () => ({ bars: [{ h: 130 }], monthly: [] }) });
    expect(out.exit_profile?.id).toBe("aggressive");
    expect(out.exit_profile?.legs.trail?.sessions).toBe(5);
  });
  it("a long filled at its prior all-time high defers to the structure exit", async () => {
    const out = await profileColumnsFor(sb, "u", input, { tier: async () => "STANDARD", bars: async () => ({ bars: [{ h: 100 }], monthly: [] }) });
    expect(out).toEqual({});
  });
  it("the month in progress is not part of the prior high", async () => {
    const out = await profileColumnsFor(sb, "u", input, {
      tier: async () => "STANDARD",
      bars: async () => ({ bars: [{ h: 120 }], monthly: [{ h: 130, t: "2026-12-01T05:00:00Z" }] }),
    });
    expect(out.exit_profile?.id).toBe("cautious");
  });
  it("takes the member's own pick when the tier allows it, else the tier default", async () => {
    const bars = async () => ({ bars: [{ h: 130 }], monthly: [] });
    const no = async () => false;
    // An Expert (aggressive by default) who picked Passive gets the cautious exit.
    expect((await profileColumnsFor(sb, "u", input, { tier: async () => "INVESTOR_MODE", bars, pick: async () => "cautious", owner: no })).exit_profile?.id).toBe("cautious");
    expect((await profileColumnsFor(sb, "u", input, { tier: async () => "INVESTOR_MODE", bars, pick: async () => "goldilocks", owner: no })).exit_profile?.id).toBe("goldilocks");
    // A Novice may not pick aggressive: the tier default (cautious) stands.
    expect((await profileColumnsFor(sb, "u", input, { tier: async () => "STANDARD", bars, pick: async () => "aggressive", owner: no })).exit_profile?.id).toBe("cautious");
    // An unreadable pick falls back to the tier default.
    expect((await profileColumnsFor(sb, "u", input, { tier: async () => "INVESTOR_MODE", bars, pick: async () => { throw new Error("x"); }, owner: no })).exit_profile?.id).toBe("aggressive");
  });

  it("the owner's accounts start on cautious, and his own pick still decides; no pick leaves members on their tier default", () => {
    expect(profileIdFor("INVESTOR_MODE", null, true)).toBe("cautious");
    expect(profileIdFor("INVESTOR_MODE", null, false)).toBe("aggressive");
    expect(profileIdFor("INVESTOR_MODE", "aggressive", true)).toBe("aggressive");
    expect(profileIdFor("INVESTOR_MODE", "goldilocks", true)).toBe("goldilocks");
    expect(profileIdFor("INVESTOR_MODE", "nonsense", false)).toBe("aggressive");
  });

  it("adds the raised stop's start to a stock buy, with or without a profile", async () => {
    const lock = async () => ({ start: 0.5, atr: 4 });
    const tier = async () => "INVESTOR_MODE" as const;
    expect((await profileColumnsFor(sb, "u", input, { tier, lock, bars: async () => ({ bars: [{ h: 130 }], monthly: [] }) })).profit_lock).toEqual({ start: 0.5, atr: 4 });
    expect(await profileColumnsFor(sb, "u", input, { tier, lock, bars: async () => ({ bars: [{ h: 100 }], monthly: [] }) })).toEqual({ profit_lock: { start: 0.5, atr: 4 } });
  });

  it("never throws: an unreadable tier leaves the plan on the structure exit", async () => {
    const out = await profileColumnsFor(sb, "u", input, { tier: async () => { throw new Error("db down"); } });
    expect(out).toEqual({});
  });
});
