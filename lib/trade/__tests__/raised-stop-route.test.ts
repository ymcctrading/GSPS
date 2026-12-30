import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const state = { user: { id: "u" } as { id: string } | null, prefs: {} as unknown, readError: null as unknown, saved: [] as Record<string, unknown>[] };
const testRaisedStop = vi.hoisted(() => vi.fn());
vi.mock("@/lib/reports/raisedStopTest", () => ({ testRaisedStop }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: state.user } }) },
    from: (t: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => (t === "profiles" ? { data: { tier: "PRACTICE" }, error: null } : { data: { prefs: state.prefs }, error: state.readError }) }) }),
      upsert: async (row: Record<string, unknown>) => (state.saved.push(row), { error: null }),
    }),
  }),
}));
import { GET, POST, PUT } from "@/app/api/settings/raised-stop/route";

const req = (body: unknown) => ({ json: async () => body }) as NextRequest;
const numbers = { start: 0.75, keep: 0.25 };
beforeEach(() => {
  Object.assign(state, { user: { id: "u" }, prefs: { guided: { riskPct: 1 }, gannRules: { protectProfits: true } }, readError: null, saved: [] });
  testRaisedStop.mockReset().mockResolvedValue({ trades: 0 });
});

describe("/api/settings/raised-stop", () => {
  it("is off at first, on the lowest tier too, with that tier's numbers beside it", async () => {
    expect(await (await GET()).json()).toEqual({ numbers: null, tierNumbers: { start: 0.25, keep: 0.5 } });
  });
  it("saves the numbers with their time and keeps every other setting; null switches it off", async () => {
    expect((await PUT(req({ numbers }))).status).toBe(200);
    expect(state.saved[0]).toMatchObject({ user_id: "u", prefs: { guided: { riskPct: 1 }, gannRules: { protectProfits: true, raisedStopHistory: [{ since: expect.any(String), numbers }] } } });
    state.prefs = state.saved[0].prefs;
    await PUT(req({ numbers: null }));
    expect((state.saved[1].prefs as { gannRules: { raisedStopHistory: unknown[] } }).gannRules.raisedStopHistory).toHaveLength(2);
  });
  it("refuses other numbers, a visitor with no session, and a save over settings it couldn't read", async () => {
    for (const bad of [null, {}, { numbers: { start: 0.3, keep: 0.5 } }, { numbers: { start: 0.5 } }]) expect((await PUT(req(bad))).status).toBe(400);
    expect((await POST(req({ numbers: null }))).status).toBe(400);
    state.readError = { message: "down" };
    expect((await PUT(req({ numbers }))).status).toBe(502);
    state.user = null;
    for (const r of [await GET(), await PUT(req({ numbers })), await POST(req({ numbers }))]) expect(r.status).toBe(401);
    expect(state.saved).toEqual([]);
  });
  it("tests without saving, one test at a time for a member", async () => {
    let finish: (v: unknown) => void = () => {};
    testRaisedStop.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const first = POST(req({ numbers }));
    await vi.waitFor(() => expect(testRaisedStop).toHaveBeenCalled());
    expect((await POST(req({ numbers }))).status).toBe(429);
    finish(null);
    expect((await first).status).toBe(502);
    expect((await POST(req({ numbers }))).status).toBe(200);
    expect(state.saved).toEqual([]);
  });
});
