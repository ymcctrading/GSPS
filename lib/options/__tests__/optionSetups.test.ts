import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { optionTypeFor, readExecuteSetups } from "@/lib/options/optionSetups";

const NOW = Date.parse("2026-12-30T16:00:00Z");
const row = (o: Record<string, unknown> = {}) => ({ id: "m1", symbol: "nue", direction: "bullish", score: "7", stop_loss: "265.19", take_profit_1: "291.82", last_evaluated_at: "2026-12-30T14:00:00Z", ...o });

function stub(rows: unknown[], error: { message: string } | null = null) {
  const calls: unknown[][] = [];
  const b: Record<string, unknown> = {};
  for (const m of ["select", "eq", "gte"]) b[m] = (...a: unknown[]) => (calls.push([m, ...a]), b);
  b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows, error }).then(res);
  return { client: { from: () => b } as unknown as SupabaseClient, calls };
}

describe("readExecuteSetups", () => {
  it("reads this person's Execute setups of the last day, a call for a rise and a put for a fall", async () => {
    const { client, calls } = stub([row(), row({ id: "m2", symbol: "DWN", direction: "bearish", take_profit_1: null })]);
    const got = await readExecuteSetups(client, "u1", NOW);
    expect(got).toEqual([
      { id: "m1", symbol: "NUE", side: "long", stop: 265.19, target: 291.82, score: 7 },
      { id: "m2", symbol: "DWN", side: "short", stop: 265.19, target: null, score: 7 },
    ]);
    expect(got.map((s) => optionTypeFor(s.side))).toEqual(["call", "put"]);
    expect(calls).toContainEqual(["eq", "profile_id", "u1"]);
    expect(calls).toContainEqual(["eq", "state", "EXECUTE"]);
    expect(calls).toContainEqual(["gte", "last_evaluated_at", "2026-12-29T16:00:00.000Z"]);
  });
  it("leaves out a score under 7, no direction, no stop, and what has no listed options", async () => {
    const { client } = stub([row({ score: "6" }), row({ score: null }), row({ direction: null }), row({ stop_loss: null }), row({ symbol: "BTC/USD" })]);
    expect(await readExecuteSetups(client, "u1", NOW)).toEqual([]);
  });
  it("throws when the list can't be read", async () => {
    await expect(readExecuteSetups(stub([], { message: "down" }).client, "u1", NOW)).rejects.toThrow(/active_monitors: down/);
  });
});
