import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MarketDataProvider } from "@/lib/data/provider";
import type { Bar } from "@/lib/types";
import type { SetupRow, WatchRow } from "../store";
import { resumeAfter } from "../live";
import { etInstant } from "@/lib/data/timeliness";
import { madeUpBars, runHistory, toDays, type Bars5 } from "./harness";

const db = { rows: [] as SetupRow[], watch: [] as WatchRow[], seq: 0 };
const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
vi.mock("../store", () => ({
  readLiveSetups: async () => copy(db.rows.filter((r) => r.setup.state.phase !== "ended")),
  readResumeAfter: async () => {
    const out = new Map<string, string>();
    for (const r of db.rows) {
      if (r.setup.state.phase !== "ended") continue;
      const k = `${r.symbol}|${r.version}`;
      if (resumeAfter(r.setup) > (out.get(k) ?? "")) out.set(k, resumeAfter(r.setup));
    }
    return out;
  },
  insertSetups: async (_: unknown, rows: SetupRow[]) => {
    for (const r of rows) {
      if (db.rows.some((x) => x.symbol === r.symbol && x.version === r.version && x.setup.confirmDate === r.setup.confirmDate)) continue;
      db.rows.push(copy({ ...r, id: ++db.seq, updatedAt: "" }));
    }
  },
  updateSetups: async (_: unknown, rows: SetupRow[]) => {
    for (const r of rows) db.rows[db.rows.findIndex((x) => x.id === r.id)] = copy(r);
    return rows.length;
  },
  readWatch: async () => copy(db.watch),
  replaceWatch: async (_: unknown, rows: typeof db.watch) => {
    db.watch = copy(rows);
  },
  keepVolumes: async (_: unknown, usual: Map<string, number[]>) => {
    for (const w of db.watch) w.usualVolume = usual.get(w.symbol) ?? w.usualVolume;
  },
}));

import { atConfirmation, runNightlyPass, runSessionPass } from "../jobs";
import { openSetup } from "../engine";

/** Serves the made-up bars as they stood at `clock`: forming bars included, as the real feed does. */
function feed(stocks: Map<string, Bars5>, clock: { now: Date }): MarketDataProvider {
  const daily = new Map([...stocks].map(([s, b]) => [s, toDays(b)]));
  const at = new Map<string, { midnight: number; open: number; close: number }>();
  for (const b of stocks.values()) for (const d of b.days) if (!at.has(d)) at.set(d, { midnight: etInstant(d, 0).getTime(), open: etInstant(d, 570).getTime(), close: etInstant(d, 960).getTime() });
  return {
    name: "alpaca",
    isLive: false,
    fetchBarsBatch: async (symbols: string[], tf: string, start: Date) => {
      const out = new Map<string, Bar[]>();
      for (const s of symbols) {
        const b = stocks.get(s)!;
        const d = daily.get(s)!;
        const list: Bar[] = [];
        b.days.forEach((date, i) => {
          const { midnight, open, close } = at.get(date)!;
          const now = clock.now.getTime();
          if (open > now || close < start.getTime()) return;
          const over = now >= close;
          const until = clock.now.toISOString();
          const seen = over ? b.bars[i] : b.bars[i].filter((x) => x.t <= until);
          if (tf === "1Day") {
            if (midnight < start.getTime() || seen.length === 0) return;
            const t = new Date(midnight).toISOString();
            list.push(
              over
                ? { t, o: d.o[i], h: d.h[i], l: d.l[i], c: d.c[i], v: d.v[i] }
                : { t, o: d.o[i], h: Math.max(...seen.map((x) => x.h)), l: Math.min(...seen.map((x) => x.l)), c: seen[seen.length - 1].c, v: 1 },
            );
          } else list.push(...seen.filter((x) => x.t >= start.toISOString()).map(({ t, o, h, l, c, v }) => ({ t, o, h, l, c, v })));
        });
        out.set(s, list);
      }
      return out;
    },
  } as unknown as MarketDataProvider;
}

beforeEach(() => {
  db.rows = [];
  db.watch = [];
  db.seq = 0;
});

describe("the scheduled passes, run session by session", () => {
  it("find, buy and end the same setups as one run over the whole history", { timeout: 60_000 }, async () => {
    const stocks = new Map([1, 7, 9, 13, 16, 20].map((s) => [`S${s}`, madeUpBars(s, 460)]));
    const clock = { now: new Date() };
    const provider = feed(stocks, clock);
    const days = stocks.get("S1")!.days;
    for (let i = 249; i < days.length - 1; i++) {
      if (i > 249) {
        // A pass now and then through the day; which minutes they fall on must not matter.
        for (const minute of [571, 640 + (i % 7) * 15, 961]) {
          clock.now = etInstant(days[i], minute);
          await runSessionPass(null as never, provider, clock.now);
        }
      }
      // 10:12 PM in New York, and now and then past midnight: the last completed session is the same.
      clock.now = etInstant(days[i], i % 3 ? 1332 : 1452);
      await runNightlyPass(null as never, provider, [...stocks.keys()], clock.now);
    }
    let compared = 0;
    for (const [symbol, bars] of stocks) {
      for (const version of ["early", "close"] as const) {
        const whole = runHistory(bars, version);
        const live = db.rows.filter((r) => r.symbol === symbol && r.version === version).sort((a, b) => (a.setup.confirmDate < b.setup.confirmDate ? -1 : 1));
        for (const t of whole) {
          if (!t.offered) break; // the live jobs don't wait on a setup with no first target, so the two may part here
          const r = live.find((x) => x.setup.confirmDate === days[t.confirm]);
          expect(r, `${symbol} ${version} ${days[t.confirm]}`).toBeDefined();
          expect(r!.setup.lastPrice).toBeGreaterThan(0);
          if (t.state.phase !== "ended") continue; // still running when the history stops
          expect(r!.setup.state).toMatchObject({ entry: t.state.entry, exit: t.state.exit, halfPrice: t.state.halfPrice, filledOn: t.state.filledOn, ended: t.state.ended });
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(10);
  });

  it("cancel at once a setup confirmed with price already at its first target", () => {
    // As on December 30, 2026: a line at $116.67, a close at $164.62 and the nearest paying top at $126.67.
    const st = openSetup({
      line: 113, lineAtBreak: 116.67, breakDay: false, highSinceBreak: 150.64, avgRange: 5, avgVolume: 1, halfway: 110, highSinceLow: 150.64,
      tops: [126.67, 139.92], priorDate: "2026-12-29", priorClose: 149.42,
    }, { bar: 0, high: 167.15 });
    expect(st.target).toBe(126.67);
    expect(atConfirmation(st, 164.62)).toMatchObject({ phase: "ended", ended: "target_first", entry: null });
    expect(atConfirmation(st, 126.67)).toMatchObject({ phase: "ended", ended: "target_first" });
    expect(atConfirmation(st, 126.66)).toBe(st);
    expect(atConfirmation({ ...st, target: null }, 120)).toMatchObject({ ended: "no_target" });
  });

  it("do nothing outside the session", async () => {
    const clock = { now: new Date("2026-03-07T15:00:00Z") };
    expect(await runSessionPass(null as never, feed(new Map(), clock), clock.now)).toMatchObject({ day: null });
  });
});
