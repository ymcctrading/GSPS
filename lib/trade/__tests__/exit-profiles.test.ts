import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { walkGannExit } from "@/lib/backtest/replay";
import { replay } from "@/lib/backtest/replay";
import { getEntitlementPolicy, exitProfileFor } from "@/lib/entitlements/policy";
import { TIER_ORDER } from "@/lib/tiers";
import {
  EXIT_PROFILES,
  allTimeHighBefore,
  EXIT_PROFILE_IDS,
  EXIT_PROFILES_LIVE,
  exitProfileForDial,
  DIAL_LABEL,
  firstPartialConfirmed,
  isExitProfileId,
  profileWalkLegs,
  resolveProfileLevel,
  trailedStop,
} from "@/lib/trade/exit-profiles";
import { threePoints } from "@/lib/gann/pointScale";

const bar = (t: string, o: number, h: number, l: number, c: number, v = 1000): Bar => ({ t, o, h, l, c, v });

describe("exit profiles", () => {
  it("are on for the owner's live account (it copies the simulator's plans)", () => {
    expect(EXIT_PROFILES_LIVE).toBe(true);
  });

  it("the automation dial picks the exit: Passive is cautious, the middle is the Goldilocks Zone", () => {
    expect(exitProfileForDial("PASSIVE")).toBe("cautious");
    expect(exitProfileForDial("MODERATE")).toBe("goldilocks");
    expect(exitProfileForDial("AGGRESSIVE")).toBe("aggressive");
    expect(exitProfileForDial(null)).toBeNull();
    expect(exitProfileForDial("other")).toBeNull();
    expect(EXIT_PROFILES.goldilocks.label).toBe("Goldilocks Zone");
    expect(DIAL_LABEL.MODERATE).toBe("Goldilocks Zone");
  });

  it("partials never sell more than the position", () => {
    for (const id of EXIT_PROFILE_IDS) {
      const total = EXIT_PROFILES[id].partials.reduce((a, p) => a + p.fraction, 0);
      expect(total).toBeLessThanOrEqual(1 + 1e-9);
      for (const p of EXIT_PROFILES[id].partials) expect(p.fraction).toBeGreaterThan(0);
    }
  });

  it("member-facing copy names no source or method", () => {
    const text = EXIT_PROFILE_IDS.map((id) => `${EXIT_PROFILES[id].label} ${EXIT_PROFILES[id].summary}`).join(" ");
    expect(text).not.toMatch(/gann|jensen|dewey|astro/i);
  });

  it("recognises its ids only", () => {
    expect(isExitProfileId("goldilocks")).toBe(true);
    expect(isExitProfileId("structure")).toBe(false);
    expect(isExitProfileId(null)).toBe(false);
  });
});

describe("resolveProfileLevel", () => {
  const ctx = { long: true, entry: 100, stop: 96, tp1: 106, mtp: 115 };
  it("prices plan levels and risk multiples, long and short", () => {
    expect(resolveProfileLevel({ kind: "plan_tp1" }, ctx)).toBe(106);
    expect(resolveProfileLevel({ kind: "plan_mtp" }, ctx)).toBe(115);
    expect(resolveProfileLevel({ kind: "risk_multiple", r: 1.5 }, ctx)).toBe(106);
    expect(resolveProfileLevel({ kind: "risk_multiple", r: 1 }, { long: false, entry: 100, stop: 104, tp1: 94, mtp: null })).toBe(96);
  });
  it("answers null for a missing, non-finite or wrong-side level", () => {
    expect(resolveProfileLevel({ kind: "plan_mtp" }, { ...ctx, mtp: null })).toBeNull();
    expect(resolveProfileLevel({ kind: "plan_tp1" }, { ...ctx, tp1: Number.NaN })).toBeNull();
    expect(resolveProfileLevel({ kind: "plan_tp1" }, { ...ctx, tp1: 99 })).toBeNull();
    expect(resolveProfileLevel({ kind: "risk_multiple", r: 1 }, { ...ctx, stop: 100 })).toBeNull();
  });
});

describe("profileWalkLegs", () => {
  const ctx = { long: true, entry: 100, stop: 96, tp1: 106, mtp: 115 };
  it("cautious (the night's A-ref exactly): half halfway to TP1, the rest at TP1, entry locked at the nearer of 3 points and that first sale", () => {
    // 3 points at $100 is about $4.98, so the first sale at 103 is the nearer lock.
    expect(profileWalkLegs(EXIT_PROFILES.cautious, ctx)).toEqual({
      scaleOuts: [{ price: 103, fraction: 0.5, skipWhenConfirmed: false }],
      protect: { tp1: 103, mtp: 106 },
    });
    // A wide TP1: 3 points ahead locks first.
    expect(profileWalkLegs(EXIT_PROFILES.cautious, { ...ctx, tp1: 120 }).protect).toEqual({ tp1: 100 + threePoints(100), mtp: 120 });
    expect(profileWalkLegs(EXIT_PROFILES.cautious, { ...ctx, tp2: 110 }).scaleOuts).toHaveLength(1);
  });
  it("stepped: half at TP1 with the skip rule, the rest at the MTP while TP2 is not its own level", () => {
    expect(profileWalkLegs(EXIT_PROFILES.stepped, ctx)).toEqual({
      scaleOuts: [{ price: 106, fraction: 0.5, skipWhenConfirmed: true }],
      protect: { tp1: 106, mtp: 115 },
    });
    // The plan's TP2 equal to the MTP (as today) is no step of its own.
    expect(profileWalkLegs(EXIT_PROFILES.stepped, { ...ctx, tp2: 115 }).scaleOuts).toHaveLength(1);
  });
  it("stepped: a quarter more at TP2 when it is its own level", () => {
    expect(profileWalkLegs(EXIT_PROFILES.stepped, { ...ctx, tp2: 110 }).scaleOuts).toEqual([
      { price: 106, fraction: 0.5, skipWhenConfirmed: true },
      { price: 110, fraction: 0.25, skipWhenConfirmed: false },
    ]);
  });
  it("goldilocks: entry locked at 1R, half at 1.5R, the rest on the weekly trail", () => {
    expect(profileWalkLegs(EXIT_PROFILES.goldilocks, ctx)).toEqual({
      scaleOuts: [{ price: 106, fraction: 0.5, skipWhenConfirmed: false }],
      protect: { tp1: 104, mtp: null },
      trail: { offset: threePoints(100), sessions: 5 },
    });
  });
  it("aggressive: nothing sold, entry locked after 3 points, then the weekly trail", () => {
    expect(profileWalkLegs(EXIT_PROFILES.aggressive, ctx)).toEqual({
      protect: { tp1: 100 + threePoints(100), mtp: null },
      trail: { offset: threePoints(100), sessions: 5 },
    });
  });
  it("cautious does not need the MTP: it closes at TP1", () => {
    expect(profileWalkLegs(EXIT_PROFILES.cautious, { ...ctx, mtp: null }).protect).toEqual({ tp1: 103, mtp: 106 });
  });
  it("cautious with no usable TP1 locks after 3 points and sells nothing", () => {
    expect(profileWalkLegs(EXIT_PROFILES.cautious, { ...ctx, tp1: Number.NaN })).toEqual({ protect: { tp1: 100 + threePoints(100), mtp: null } });
  });
});

describe("firstPartialConfirmed", () => {
  const quiet = Array.from({ length: 30 }, (_, i) => bar(`2026-01-${String(i + 1).padStart(2, "0")}`, 100, 101, 99, 100, 1000));
  it("is false on ordinary volume", () => {
    expect(firstPartialConfirmed(quiet)).toBe(false);
  });
  it("is true when the last completed session's volume and range expand", () => {
    const loud = [...quiet.slice(0, 29), bar("2026-01-30", 100, 106, 99, 105, 2000)];
    expect(firstPartialConfirmed(loud)).toBe(true);
  });
  it("is false on high volume without wider ranges, and on too little history", () => {
    const volOnly = [...quiet.slice(0, 29), bar("2026-01-30", 100, 101, 99, 100, 5000)];
    expect(firstPartialConfirmed(volOnly)).toBe(false);
    expect(firstPartialConfirmed(quiet.slice(0, 10))).toBe(false);
  });
});

describe("walkGannExit with profile legs", () => {
  // Entry 100, stop 96. TP1 106 is reached on the 2nd bar, then price falls back through the entry.
  const bars = [
    bar("2026-10-19T14:30:00Z", 100, 101, 99.5, 100.5),
    bar("2026-10-19T14:45:00Z", 101, 107, 100.5, 106),
    bar("2026-10-19T15:00:00Z", 106, 106, 98, 98.5),
  ];
  it("cautious banks half halfway and the rest at TP1", () => {
    const legs = profileWalkLegs(EXIT_PROFILES.cautious, { long: true, entry: 100, stop: 96, tp1: 106, mtp: 115 });
    const walked = walkGannExit({ bars, from: 0, maxBarsHeld: 10, long: true, entry: 100, stop: 96, dailyBars: [], crossedLevel: null, ...legs });
    expect(walked.reason).toBe("master_target");
    // half at 103 (+3) and half at 106 (+6): +4.5 a unit.
    expect(walked.exit).toBeCloseTo(104.5, 9);
  });
  it("stepped banks half at TP1 and leaves the rest at the locked entry", () => {
    const legs = profileWalkLegs(EXIT_PROFILES.stepped, { long: true, entry: 100, stop: 96, tp1: 106, mtp: 115 });
    const walked = walkGannExit({ bars, from: 0, maxBarsHeld: 10, long: true, entry: 100, stop: 96, dailyBars: [], crossedLevel: null, ...legs });
    expect(walked.reason).toBe("break_even");
    // half at 106 (+6) and half at 100 (0): +3 a unit.
    expect(walked.exit).toBeCloseTo(103, 9);
  });
  it("skips the partial when the completed sessions confirm, and stops the whole position at TP1", () => {
    const daily = [
      ...Array.from({ length: 29 }, (_, i) => bar(`2026-09-${String(i + 1).padStart(2, "0")}T04:00:00Z`, 100, 101, 99, 100, 1000)),
      bar("2026-10-16T04:00:00Z", 100, 106, 99, 105, 2000),
    ];
    const legs = profileWalkLegs(EXIT_PROFILES.stepped, { long: true, entry: 100, stop: 96, tp1: 106, mtp: 115 });
    const walked = walkGannExit({ bars, from: 0, maxBarsHeld: 10, long: true, entry: 100, stop: 96, dailyBars: daily, crossedLevel: null, ...legs });
    expect(walked.exit).toBeCloseTo(106, 9);
  });
});

describe("walkGannExit steps", () => {
  it("reduces at TP1 and TP2 in one candle's reach, then closes the rest at the MTP", () => {
    const bars = [
      bar("2026-10-19T14:30:00Z", 100, 101, 99.5, 100.5),
      bar("2026-10-19T14:45:00Z", 101, 111, 100.5, 110),
      bar("2026-10-19T15:00:00Z", 110, 116, 109, 115),
    ];
    const legs = profileWalkLegs(EXIT_PROFILES.stepped, { long: true, entry: 100, stop: 96, tp1: 106, tp2: 110, mtp: 115 });
    const walked = walkGannExit({ bars, from: 0, maxBarsHeld: 10, long: true, entry: 100, stop: 96, dailyBars: [], crossedLevel: null, ...legs });
    expect(walked.reason).toBe("master_target");
    // 0.5 x 6 + 0.25 x 10 + 0.25 x 15 = 9.25 a unit.
    expect(walked.exit).toBeCloseTo(109.25, 9);
  });
});

describe("replay exitProfile option", () => {
  const bars = Array.from({ length: 60 }, (_, i) => bar(`2026-01-${String((i % 28) + 1).padStart(2, "0")}T15:00:00Z`, 100, 101, 99, 100));
  it("refuses to combine with Protect profits, or to run under another exit rule", () => {
    expect(() => replay("TEST", bars, { targetR: 2, dailyBars: [], exitProfile: "cautious", protectProfits: true })).toThrow(/pick one/);
    expect(() => replay("TEST", bars, { targetR: 2, dailyBars: [], exitProfile: "cautious", exitRule: "bracket" })).toThrow(/structure/);
  });
});

describe("tier mapping (owner, 2026-12-08)", () => {
  it("starts Novice and Pro on cautious, Expert and Wall Street on aggressive, and lets every tier pick Balanced", () => {
    expect(getEntitlementPolicy("PRACTICE").exitProfiles.default).toBe("cautious");
    expect(getEntitlementPolicy("STANDARD").exitProfiles.default).toBe("cautious");
    expect(getEntitlementPolicy("INVESTOR_MODE").exitProfiles.default).toBe("aggressive");
    expect(getEntitlementPolicy("SYSTEM_MASTERY").exitProfiles.default).toBe("aggressive");
    for (const t of TIER_ORDER) {
      const { default: d, allowed } = getEntitlementPolicy(t).exitProfiles;
      expect(allowed).toContain("goldilocks");
      expect(allowed).toContain("stepped");
      expect(allowed).toContain(d);
    }
  });
  it("honours an allowed pick and falls back otherwise", () => {
    expect(exitProfileFor("PRACTICE", "goldilocks")).toBe("goldilocks");
    expect(exitProfileFor("PRACTICE", "aggressive")).toBe("cautious");
    expect(exitProfileFor("SYSTEM_MASTERY", null)).toBe("aggressive");
    expect(exitProfileFor("STANDARD", "nonsense")).toBe("cautious");
  });
});

describe("all-time highs (owner, 2026-12-08): the live exit decides", () => {
  const ctx = { long: true, entry: 100, stop: 96, tp1: 106, mtp: 115 };
  it("gives a long filled at or above the prior high no profile at all", () => {
    expect(profileWalkLegs(EXIT_PROFILES.cautious, { ...ctx, allTimeHigh: 99 })).toEqual({});
    expect(profileWalkLegs(EXIT_PROFILES.goldilocks, { ...ctx, allTimeHigh: 100 })).toEqual({});
  });
  it("drops only the levels above the prior high", () => {
    expect(profileWalkLegs(EXIT_PROFILES.cautious, { ...ctx, allTimeHigh: 105 })).toEqual({
      scaleOuts: [{ price: 103, fraction: 0.5, skipWhenConfirmed: false }],
      protect: { tp1: 103, mtp: null },
    });
    expect(profileWalkLegs(EXIT_PROFILES.goldilocks, { ...ctx, allTimeHigh: 105 })).toEqual({
      protect: { tp1: 104, mtp: null },
      trail: { offset: threePoints(100), sessions: 5 },
    });
  });
  it("leaves shorts and an unknown high unchanged", () => {
    const short = { long: false, entry: 100, stop: 104, tp1: 94, mtp: 85, allTimeHigh: 90 };
    expect(profileWalkLegs(EXIT_PROFILES.cautious, short).scaleOuts?.[0].price).toBe(97);
    expect(profileWalkLegs(EXIT_PROFILES.cautious, short).protect).toEqual({ tp1: 97, mtp: 94 });
    expect(profileWalkLegs(EXIT_PROFILES.cautious, { ...ctx, allTimeHigh: null }).protect).toEqual({ tp1: 103, mtp: 106 });
  });
  it("reads the highest finite high across the series it is given", () => {
    expect(allTimeHighBefore([{ h: 5 }, { h: Number.NaN }], [{ h: 9 }], null)).toBe(9);
    expect(allTimeHighBefore([], undefined)).toBeNull();
  });
  it("is on for every profile, and member copy promises no fixed target", () => {
    for (const id of EXIT_PROFILE_IDS) {
      expect(EXIT_PROFILES[id].deferAtAllTimeHigh).toBe(true);
      expect(EXIT_PROFILES[id].summary).not.toMatch(/target|take profit/i);
    }
  });
});

describe("the weekly trail (Balanced and aggressive)", () => {
  const daily = (d: string, h: number, l: number) => bar(`${d}T05:00:00Z`, (h + l) / 2, h, l, (h + l) / 2);
  it("is not armed until the stop is at or past the entry, and only tightens", () => {
    const week = [daily("2026-10-12", 110, 105), daily("2026-10-13", 112, 107), daily("2026-10-14", 113, 108)];
    const trail = { offset: 2, sessions: 5 };
    expect(trailedStop(true, 100, 96, week, trail)).toBeNull();
    expect(trailedStop(true, 100, 100, week, trail)).toBe(103);
    expect(trailedStop(true, 100, 104, week, trail)).toBeNull();
    expect(trailedStop(true, 100, 100, week.slice(-1), trail)).toBe(106);
    expect(trailedStop(false, 100, 100, [daily("2026-10-12", 95, 90)], trail)).toBe(97);
    expect(trailedStop(true, 100, 100, [], trail)).toBeNull();
    expect(trailedStop(true, Number.NaN, 100, week, trail)).toBeNull();
  });
  it("in the walker: locks after 3 points, then trails under the completed sessions and exits on the trail", () => {
    const off = threePoints(100);
    const days = ["2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23"];
    // Daily execution bars: up 6 on day 1 (lock), up again, then a fall.
    const exec = [
      bar(`${days[0]}T05:00:00Z`, 100, 106, 99.5, 105.5),
      bar(`${days[1]}T05:00:00Z`, 105.5, 112, 105, 111.5),
      bar(`${days[2]}T05:00:00Z`, 111.5, 118, 111, 117.5),
      bar(`${days[3]}T05:00:00Z`, 117.5, 118, 100, 101),
    ];
    const legs = profileWalkLegs(EXIT_PROFILES.aggressive, { long: true, entry: 100, stop: 96, tp1: 106, mtp: null });
    const walked = walkGannExit({ bars: exec, from: 0, maxBarsHeld: 10, long: true, entry: 100, stop: 96, dailyBars: exec, crossedLevel: null, ...legs });
    // Locked at 100 after day 1; at day 3's open the trail reads days 1-2: min low 99.5 - off < 100, so it stays at the entry;
    // at day 4's open it reads days 1-3: still 99.5 - off. The fall on day 4 stops at the entry.
    expect(walked.reason).toBe("break_even");
    expect(walked.exit).toBeCloseTo(100, 9);
    // With higher lows the trail lifts the stop above the entry.
    const exec2 = [
      bar(`${days[0]}T05:00:00Z`, 100, 106, 99.5, 105.5),
      bar(`${days[1]}T05:00:00Z`, 106, 112, 106 + off, 111.5),
      bar(`${days[2]}T05:00:00Z`, 111.5, 118, 111, 117.5),
      bar(`${days[3]}T05:00:00Z`, 117.5, 118, 100, 101),
    ];
    const w2 = walkGannExit({ bars: exec2, from: 0, maxBarsHeld: 10, long: true, entry: 100, stop: 96, dailyBars: exec2, crossedLevel: null, ...legs, trail: { offset: off, sessions: 1 } });
    expect(w2.reason).toBe("prior_week");
    // At day 4's open the last completed session is day 3: low 111 - off.
    expect(w2.exit).toBeCloseTo(Math.min(117.5, 111 - off), 9);
  });
});
