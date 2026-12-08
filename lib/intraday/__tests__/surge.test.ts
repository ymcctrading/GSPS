import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { isFade, isSurge, readSurge } from "../surge";

const bar = (i: number, o: number, c: number, v: number, spread = 0.05): Bar => ({
  t: new Date(Date.UTC(2026, 11, 8, 15, i)).toISOString(),
  o,
  c,
  h: Math.max(o, c) + spread,
  l: Math.min(o, c) - spread,
  v,
});

/** 30 quiet bars, then `recent` bars built by `make`. */
function series(make: (i: number, prev: number) => Bar, recent = 5): Bar[] {
  const out: Bar[] = [];
  let p = 500;
  for (let i = 0; i < 31; i++) {
    const c = p + (i % 2 === 0 ? 0.02 : -0.02);
    out.push(bar(i, p, c, 1000));
    p = c;
  }
  for (let i = 0; i < recent; i++) {
    const b = make(31 + i, p);
    out.push(b);
    p = b.c;
  }
  return out;
}

describe("surge", () => {
  it("fires on rising volume, buying pressure and wider ranges together", () => {
    const bars = series((i, p) => bar(i, p, p + 0.2, 3500, 0.15));
    const r = readSurge(bars, "long");
    expect(r).not.toBeNull();
    expect(isSurge(r)).toBe(true);
    expect(r!.volumeRatio).toBeGreaterThan(2);
    expect(r!.pressure).toBeGreaterThan(0.9);
  });

  it("does not fire on volume alone with no move", () => {
    const bars = series((i, p) => bar(i, p, p + (i % 2 ? 0.01 : -0.01), 4000, 0.05));
    expect(isSurge(readSurge(bars, "long"))).toBe(false);
  });

  it("does not fire on a move without volume", () => {
    const bars = series((i, p) => bar(i, p, p + 0.2, 1000, 0.15));
    expect(isSurge(readSurge(bars, "long"))).toBe(false);
  });

  it("reads a falling surge for a put and not for a call", () => {
    const bars = series((i, p) => bar(i, p, p - 0.2, 3500, 0.15));
    expect(isSurge(readSurge(bars, "short"))).toBe(true);
    expect(isSurge(readSurge(bars, "long"))).toBe(false);
  });

  it("returns null with too few bars or a zero baseline", () => {
    expect(readSurge(series((i, p) => bar(i, p, p, 1), 0).slice(0, 20), "long")).toBeNull();
    const flat = series((i, p) => bar(i, p, p, 1)).map((b) => ({ ...b, v: 0 }));
    expect(readSurge(flat, "long")).toBeNull();
  });

  it("calls a fade once volume falls back toward the baseline", () => {
    const surge = series((i, p) => bar(i, p, p + 0.2, 3500, 0.15));
    const peak = readSurge(surge, "long")!.volumeRatio;
    const faded = [...surge, ...[0, 1, 2, 3, 4].map((k) => bar(40 + k, 501, 501.01, 1000))];
    expect(isFade(readSurge(faded, "long"), peak)).toBe(true);
    expect(isFade(readSurge(surge, "long"), peak)).toBe(false);
  });
});
