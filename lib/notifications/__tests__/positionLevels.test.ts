import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { threePoints } from "@/lib/gann/pointScale";
import { checkNotificationFreshness } from "@/lib/notifications/freshness";
import {
  positionLevelBellRow,
  positionLevelEvidence,
  positionLevelHash,
  positionLevelPushMessage,
  readPositionLevels,
  type OpenTrade,
} from "@/lib/notifications/positionLevels";

const push = vi.hoisted(() => ({ on: false, sent: 0 }));
vi.mock("@/lib/notifications/web-push", () => ({
  vapidConfig: () => (push.on ? {} : null),
  sendPushToProfile: async () => ((push.sent += 1), { success: true }),
}));

import { runPositionLevelCheck, toOpenTrade } from "@/lib/notifications/positionLevelsRun";
import type { MarketDataProvider } from "@/lib/data/provider";
import { pinRegularSession } from "@/lib/__tests__/helpers/regular-session";

// The paper book keeps live's hours: pin the clock in the regular session.
pinRegularSession();

const at = "2026-12-08T15:00:00.000Z";
const long: OpenTrade = { id: "t1", userId: "u1", symbol: "AAA", side: "long", entry: 100, stop: 95, stopMoved: false, tp1: 110, tp2: 120, mtp: 130 };
const short: OpenTrade = { ...long, id: "t2", side: "short", entry: 100, stop: 105, tp1: 90, tp2: 80, mtp: 70 };

describe("readPositionLevels", () => {
  it("says nothing in the middle of the trade", () => {
    expect(readPositionLevels(long, { price: 102, at })).toEqual([]);
  });

  it("tells a long nearing its stop within the 3-point allowance, and reaching it", () => {
    const near = readPositionLevels(long, { price: 95 + threePoints(95) * 0.9, at });
    expect(near.map((n) => `${n.level}:${n.state}`)).toEqual(["stop:near"]);
    expect(readPositionLevels(long, { price: 95 + threePoints(95) * 1.1, at })).toEqual([]);
    expect(readPositionLevels(long, { price: 94, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["stop:reached"]);
  });

  it("tells a long nearing TP1, and on a run through TP1 and TP2 tells TP2 reached and the MTP near only when within reach", () => {
    expect(readPositionLevels(long, { price: 110 - threePoints(110) * 0.5, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["tp1:near"]);
    expect(readPositionLevels(long, { price: 121, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["tp2:reached"]);
    expect(readPositionLevels(long, { price: 130 - threePoints(130) * 0.5, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["tp2:reached", "mtp:near"]);
    expect(readPositionLevels(long, { price: 131, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["mtp:reached"]);
  });

  it("counts a bar that traded through a level and closed back as reached", () => {
    expect(readPositionLevels(long, { price: 96.5, low: 94.8, high: 97, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["stop:reached"]);
    expect(readPositionLevels(long, { price: 105, low: 104, high: 110.2, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["tp1:reached"]);
    expect(readPositionLevels(short, { price: 92, low: 89.5, high: 93, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["tp1:reached"]);
    expect(readPositionLevels(short, { price: 103, low: 102, high: 105.5, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["stop:reached"]);
  });

  it("mirrors every level for a short", () => {
    expect(readPositionLevels(short, { price: 106, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["stop:reached"]);
    expect(readPositionLevels(short, { price: 89, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["tp1:reached"]);
    expect(readPositionLevels(short, { price: 90 + threePoints(90) * 0.5, at }).map((n) => `${n.level}:${n.state}`)).toEqual(["tp1:near"]);
  });

  it("reads a trailed stop past the entry as the floor, and names it as trailing", () => {
    const trailed = { ...long, stop: 108, stopMoved: true };
    const n = readPositionLevels(trailed, { price: 107.5, at });
    expect(n[0]).toMatchObject({ level: "stop", state: "reached", levelPrice: 108 });
    expect(positionLevelBellRow(n[0]).body).toContain("trailing stop");
  });

  it("skips a missing or wrong-side target and a bad price", () => {
    expect(readPositionLevels({ ...long, tp1: null, tp2: 90, mtp: null }, { price: 102, at })).toEqual([]);
    expect(readPositionLevels(long, { price: Number.NaN, at })).toEqual([]);
    expect(readPositionLevels(long, null)).toEqual([]);
  });
});

describe("delivery", () => {
  const [stop] = readPositionLevels(long, { price: 94, at });
  const [tp] = readPositionLevels(long, { price: 111, at });

  it("treats the stop as protective and a target as an observation", () => {
    const args = { evaluatedAt: new Date("2026-12-08T15:16:00Z"), feed: "delayed" as const, delayMs: 15 * 60_000, barMinutes: 5 };
    expect(positionLevelEvidence(stop, args).purpose).toBe("protective");
    expect(positionLevelEvidence(tp, args).purpose).toBe("observation");
    expect(checkNotificationFreshness(positionLevelEvidence(tp, args), new Date("2026-12-08T15:16:30Z")).disposition).toBe("informational");
  });

  it("words the bell and push as of the reading, never as now", () => {
    const row = positionLevelBellRow(tp);
    expect(row).toMatchObject({ verdict: "Your trade", title: "AAA long: TP1 reached" });
    expect(row.body).toMatch(/^By .* ET, AAA reached TP1 110.00/);
    expect(row.body).not.toMatch(/\bnow\b/i);
    const msg = positionLevelPushMessage([tp, stop], "2026-12-08");
    expect(msg.title).toBe("2 open trades at or near their levels");
    expect(msg.body.startsWith("AAA reached stop")).toBe(true);
    expect(positionLevelHash(stop, "2026-12-08")).toBe("t1-position_stop_reached-2026-12-08");
  });
});

describe("toOpenTrade", () => {
  it("reads the trailed stop when the exit manager moved it", () => {
    const t = toOpenTrade({ id: "x", user_id: "u", symbol: "aaa", side: "long", entry_price: "100", stop_loss: "95", applied_stop: "101", take_profit_1: "110", master_profit: null });
    expect(t).toMatchObject({ symbol: "AAA", stop: 101, stopMoved: true, tp1: 110, tp2: null, mtp: null });
    expect(toOpenTrade({ id: "x", user_id: "u", symbol: "aaa", side: "long", entry_price: "100", stop_loss: null, applied_stop: null, take_profit_1: null, master_profit: null })).toBeNull();
  });
});

describe("runPositionLevelCheck", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T16:00:01Z"));
  });
  afterEach(() => vi.useRealTimers());

  function fakeService(tables: Record<string, unknown[]>, inserts: { table: string; rows: unknown[] }[]) {
    const query = (table: string) => {
      const result = { data: tables[table] ?? [], error: null };
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "in", "eq", "is", "order"]) chain[m] = () => chain;
      chain.range = async (f: number, t: number) => ({ data: (tables[table] ?? []).slice(f, t + 1), error: null });
      chain.insert = async (rows: unknown[]) => {
        inserts.push({ table, rows });
        return { error: null };
      };
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
      return chain;
    };
    return { from: query } as never;
  }

  const provider = {
    name: "alpaca",
    isLive: true,
    fetchBarsBatch: async (symbols: string[]) =>
      new Map(symbols.map((s) => [s, [{ t: "2026-12-08T15:30:00Z", o: 94, h: 94, l: 94, c: 94, v: 1 }]])),
  } as unknown as MarketDataProvider;

  it("rings the bell and logs once for an open long through its stop during the session", async () => {
    const inserts: { table: string; rows: unknown[] }[] = [];
    const service = fakeService(
      {
        protocol_exits: [{ id: "t1", user_id: "u1", symbol: "AAA", side: "long", entry_price: 100, stop_loss: 95, applied_stop: null, take_profit_1: 110, master_profit: 130 }],
        notification_log: [],
      },
      inserts,
    );
    const r = await runPositionLevelCheck(service, provider, new Date("2026-12-08T16:00:00Z"));
    expect(r).toMatchObject({ trades: 1, notices: 1, bell: 1, push: 0 });
    expect(inserts.map((i) => i.table)).toEqual(["in_app_notifications", "notification_log"]);
    expect((inserts[1].rows[0] as { status: string }).status).toBe("skipped");
  });

  it("pushes a profit level to a member with push on, whatever the quiet hours, and logs it sent", async () => {
    push.on = true;
    push.sent = 0;
    const inserts: { table: string; rows: unknown[] }[] = [];
    const bars = {
      ...provider,
      fetchBarsBatch: async (symbols: string[]) => new Map(symbols.map((s) => [s, [{ t: "2026-12-08T15:30:00Z", o: 111, h: 111, l: 111, c: 111, v: 1 }]])),
    } as unknown as MarketDataProvider;
    const service = fakeService(
      {
        protocol_exits: [{ id: "t1", user_id: "u1", symbol: "AAA", side: "long", entry_price: 100, stop_loss: 95, applied_stop: null, take_profit_1: 110, master_profit: 130 }],
        notification_preferences: [{ user_id: "u1", push_enabled: true }],
        notification_log: [],
      },
      inserts,
    );
    const r = await runPositionLevelCheck(service, bars, new Date("2026-12-08T16:00:00Z"));
    push.on = false;
    expect(r).toMatchObject({ notices: 1, bell: 1, push: 1 });
    expect(push.sent).toBe(1);
    expect((inserts[1].rows[0] as { status: string }).status).toBe("sent");
  });

  it("reads a touch in an earlier bar since the last run as reached", async () => {
    const inserts: { table: string; rows: unknown[] }[] = [];
    const bars = {
      ...provider,
      fetchBarsBatch: async (symbols: string[]) =>
        new Map(
          symbols.map((s) => [
            s,
            [
              { t: "2026-12-08T15:20:00Z", o: 100, h: 100, l: 94.5, c: 97, v: 1 },
              { t: "2026-12-08T15:30:00Z", o: 97, h: 98, l: 97, c: 98, v: 1 },
            ],
          ]),
        ),
    } as unknown as MarketDataProvider;
    const service = fakeService(
      { protocol_exits: [{ id: "t1", user_id: "u1", symbol: "AAA", side: "long", entry_price: 100, stop_loss: 95, applied_stop: null, take_profit_1: 110, master_profit: 130 }], notification_log: [] },
      inserts,
    );
    const r = await runPositionLevelCheck(service, bars, new Date("2026-12-08T16:00:00Z"));
    expect(r).toMatchObject({ notices: 1, bell: 1 });
    expect((inserts[0].rows[0] as { title: string }).title).toBe("AAA long: stop reached");
  });

  it("does not read equities outside the regular session", async () => {
    const inserts: { table: string; rows: unknown[] }[] = [];
    const service = fakeService(
      { protocol_exits: [{ id: "t1", user_id: "u1", symbol: "AAA", side: "long", entry_price: 100, stop_loss: 95, applied_stop: null, take_profit_1: 110, master_profit: 130 }] },
      inserts,
    );
    const r = await runPositionLevelCheck(service, provider, new Date("2026-12-08T13:00:00Z"));
    expect(r).toMatchObject({ trades: 1, notices: 0 });
    expect(inserts).toEqual([]);
  });
});
