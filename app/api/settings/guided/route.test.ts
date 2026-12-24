import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ tier: "PRACTICE", riskPct: 2, saved: [] as unknown[] }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
    from: (table: string) => {
      const data =
        table === "profiles" ? { tier: h.tier }
        : table === "paper_accounts" ? { starting_cash: 2_500 }
        : { prefs: { guided: { riskPct: h.riskPct } } };
      const q = {
        select: () => q,
        eq: () => q,
        single: async () => ({ data, error: null }),
        maybeSingle: async () => ({ data, error: null }),
        upsert: async (row: unknown) => {
          h.saved.push(row);
          return { error: null };
        },
      };
      return q;
    },
  }),
}));

import { GET, PUT } from "./route";

const put = (riskPct: number) => PUT({ json: async () => ({ riskPct }) } as unknown as NextRequest);

beforeEach(() => {
  h.tier = "PRACTICE";
  h.saved.length = 0;
});

describe("/api/settings/guided on a fixed-dollar tier", () => {
  it("shows the fixed amount, with a saved higher percent held to it", async () => {
    expect(await (await GET()).json()).toEqual({ caps: { riskPct: 1 }, fixedRiskUsd: 25, bounds: { riskPct: [0.25, 1] } });
  });
  it("saves a lower one and refuses a higher one", async () => {
    expect((await put(0.4)).status).toBe(200);
    expect(h.saved).toHaveLength(1);
    const refused = await put(1.5);
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/at most \$25/);
    expect(h.saved).toHaveLength(1);
  });
  it("leaves a percent tier as it was", async () => {
    h.tier = "INVESTOR_MODE";
    expect(await (await GET()).json()).toEqual({ caps: { riskPct: 2 }, fixedRiskUsd: null, bounds: { riskPct: [0.25, 2] } });
    expect((await put(2)).status).toBe(200);
  });
});
