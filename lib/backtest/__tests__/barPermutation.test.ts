import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { seededRandom } from "@/lib/backtest/selectionBias";
import { permuteBars, permutationPValue, settingsPlateau } from "@/lib/backtest/barPermutation";

/** Bars from a seeded random walk, optionally with a built-in drift. */
function walk(n: number, seed: number, drift = 0): Bar[] {
  const r = seededRandom(seed);
  const out: Bar[] = [];
  let close = 100;
  for (let i = 0; i < n; i++) {
    const o = close * Math.exp((r() - 0.5) * 0.01);
    const c = o * Math.exp(drift + (r() - 0.5) * 0.02);
    out.push({ t: `2024-01-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00Z`, o, h: Math.max(o, c) * 1.002, l: Math.min(o, c) * 0.998, c, v: 1000 + i });
    close = c;
  }
  return out;
}

const logChange = (b: readonly Bar[]) => Math.log(b[b.length - 1].c / b[0].o);

describe("permuteBars", () => {
  const bars = walk(200, 1);

  it("keeps the start, the length, the timestamps and the volumes", () => {
    const p = permuteBars(bars, seededRandom(7));
    expect(p).toHaveLength(bars.length);
    expect(p[0]).toEqual(bars[0]);
    expect(p.map((b) => b.t)).toEqual(bars.map((b) => b.t));
    expect(p.map((b) => b.v)).toEqual(bars.map((b) => b.v));
  });

  it("keeps the end-to-end log change (gaps and shapes are only reordered)", () => {
    const p = permuteBars(bars, seededRandom(7));
    expect(logChange(p)).toBeCloseTo(logChange(bars), 9);
  });

  it("destroys the order: the path differs, and every bar stays valid", () => {
    const p = permuteBars(bars, seededRandom(7));
    expect(p.map((b) => b.c)).not.toEqual(bars.map((b) => b.c));
    for (const b of p) {
      expect(b.h).toBeGreaterThanOrEqual(Math.max(b.o, b.c) * (1 - 1e-12));
      expect(b.l).toBeLessThanOrEqual(Math.min(b.o, b.c) * (1 + 1e-12));
    }
  });

  it("is deterministic for a seed and different across seeds", () => {
    expect(permuteBars(bars, seededRandom(3))).toEqual(permuteBars(bars, seededRandom(3)));
    expect(permuteBars(bars, seededRandom(3))).not.toEqual(permuteBars(bars, seededRandom(4)));
  });

  it("leaves bars before firstFreeBar untouched (walk-forward form)", () => {
    const p = permuteBars(bars, seededRandom(7), 120);
    expect(p.slice(0, 120)).toEqual(bars.slice(0, 120));
    expect(p.slice(120).map((b) => b.c)).not.toEqual(bars.slice(120).map((b) => b.c));
    expect(logChange(p)).toBeCloseTo(logChange(bars), 9);
  });

  it("rejects a non-finite firstFreeBar", () => {
    expect(() => permuteBars(bars, seededRandom(1), NaN)).toThrow(/firstFreeBar/);
  });

  it("returns a copy when there is nothing to shuffle, and rejects bad prices", () => {
    expect(permuteBars(bars.slice(0, 1), seededRandom(1))).toEqual(bars.slice(0, 1));
    expect(() => permuteBars([{ ...bars[0], o: 0 }, bars[1]], seededRandom(1))).toThrow(/positive/);
    expect(() => permuteBars([{ ...bars[0], c: NaN }, bars[1]], seededRandom(1))).toThrow(/finite/);
  });
});

describe("permutationPValue", () => {
  // A trend follower: long after an up bar. Mean next-bar log return while long.
  const trend: (bars: readonly Bar[]) => number = (bars) => {
    let sum = 0;
    let n = 0;
    for (let i = 1; i < bars.length - 1; i++) {
      if (bars[i].c > bars[i - 1].c) {
        sum += Math.log(bars[i + 1].c / bars[i].c);
        n++;
      }
    }
    return n ? sum / n : NaN;
  };

  it("passes a rule with a real, serially dependent edge (p < 1%)", () => {
    // Momentum built in: each close continues the last move.
    const r = seededRandom(11);
    const bars: Bar[] = [];
    let close = 100;
    let last = 0.002;
    for (let i = 0; i < 400; i++) {
      const o = close;
      last = 0.9 * last + (r() - 0.5) * 0.004;
      const c = o * Math.exp(last + 0.001);
      bars.push({ t: `d${i}`, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 1 });
      close = c;
    }
    const res = permutationPValue(bars, trend, { permutations: 300, seed: 5 });
    expect(res.p).toBeLessThan(0.01);
    expect(res.scores.length).toBe(300);
  });

  it("does not pass a rule on a random walk (p well above 5%)", () => {
    const res = permutationPValue(walk(400, 21), trend, { permutations: 300, seed: 5 });
    expect(res.p).toBeGreaterThan(0.05);
  });

  it("uses the add-one form: p is never 0 and is exact for the bounds", () => {
    const res = permutationPValue(walk(60, 2), () => 1, { permutations: 9 });
    expect(res.atOrAbove).toBe(9); // every permuted score ties the real one
    expect(res.p).toBe(1);
    const real = walk(60, 2);
    // Scores 1 only on the real path (its second close), 0 on every permuted path.
    const best = permutationPValue(real, (b) => (b[1].c === real[1].c ? 1 : 0), { permutations: 9 });
    expect(best.p).toBeCloseTo(0.1, 12); // (1 + 0) / (1 + 9)
  });

  it("is deterministic for a seed", () => {
    const a = permutationPValue(walk(120, 3), trend, { permutations: 50, seed: 9 });
    const b = permutationPValue(walk(120, 3), trend, { permutations: 50, seed: 9 });
    expect(a).toEqual(b);
  });

  it("walk-forward form shuffles only after the first window", () => {
    const seen: number[] = [];
    const bars = walk(100, 4);
    permutationPValue(bars, (b) => {
      seen.push(b[0].c === bars[0].c && b[59].c === bars[59].c ? 1 : 0);
      return 0;
    }, { permutations: 5, firstFreeBar: 60 });
    expect(seen.every((x) => x === 1)).toBe(true);
  });

  it("rejects a bad permutation count and an undefined real score", () => {
    expect(() => permutationPValue(walk(30, 1), () => 0, { permutations: 0 })).toThrow(/whole number/);
    expect(() => permutationPValue(walk(30, 1), () => NaN)).toThrow(/finite/);
  });

  it("ignores permuted paths with no defined score rather than counting them as wins", () => {
    let calls = 0;
    const res = permutationPValue(walk(30, 1), () => (calls++ === 0 ? 1 : NaN), { permutations: 4 });
    expect(res.atOrAbove).toBe(0);
    expect(res.scores).toHaveLength(0);
    expect(res.p).toBeCloseTo(1 / 5, 12);
  });
});

describe("settingsPlateau", () => {
  it("calls a result that holds across neighbours a plateau", () => {
    const r = settingsPlateau(3, [1, 2, 4, 5], (s) => 10 - Math.abs(s - 3));
    expect(r.verdict).toBe("plateau");
    expect(r.holdShare).toBe(1);
  });

  it("calls a one-setting result a spike", () => {
    const r = settingsPlateau(3, [1, 2, 4, 5], (s) => (s === 3 ? 10 : 0.1));
    expect(r.verdict).toBe("spike");
    expect(r.holdShare).toBe(0);
  });

  it("calls a non-positive centre weak and a non-finite score undefined", () => {
    expect(settingsPlateau(3, [2, 4], () => -1).verdict).toBe("weak");
    expect(settingsPlateau(3, [2, 4], (s) => (s === 4 ? NaN : 1)).verdict).toBe("undefined");
    expect(settingsPlateau(3, [], () => 1).verdict).toBe("undefined");
  });

  it("ignores the centre listed among the neighbours", () => {
    const r = settingsPlateau(3, [3, 2, 4], () => 1);
    expect(r.points.map((p) => p.setting)).toEqual([3, 2, 4]);
  });
});
