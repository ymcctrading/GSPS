import { describe, expect, it } from "vitest";
import { generateToken, hashSecret, parseToken, secretMatches } from "@/lib/api/tokens";
import { bearerToken } from "@/lib/api/tokenFormat";
import { authenticateApiRequest, clampLimit, parseSince, toApiPlan, LAST_USED_WRITE_EVERY_MS } from "@/lib/api/v1";
import { fakeDb } from "@/lib/webhooks/__tests__/fakeDb";

describe("API tokens", () => {
  it("round-trips: a generated token parses back to its id and a secret matching the stored hash", () => {
    const t = generateToken();
    expect(t.token).toMatch(/^gsps_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    const p = parseToken(t.token)!;
    expect(p.tokenId).toBe(t.tokenId);
    expect(secretMatches(p.secret, t.tokenHash)).toBe(true);
    expect(secretMatches(p.secret + "x", t.tokenHash)).toBe(false);
    expect(t.tokenHash).toBe(hashSecret(p.secret));
  });

  it("two tokens never share an id or secret", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a.tokenId).not.toBe(b.tokenId);
    expect(a.tokenHash).not.toBe(b.tokenHash);
  });

  it("reads only well-formed bearer tokens", () => {
    const t = generateToken().token;
    expect(bearerToken(`Bearer ${t}`)).not.toBeNull();
    expect(bearerToken(`bearer   ${t}`)).not.toBeNull();
    expect(bearerToken(t)).toBeNull();
    expect(bearerToken("Bearer gsps_short_x")).toBeNull();
    expect(bearerToken(null)).toBeNull();
    expect(secretMatches("x", "not-hex")).toBe(false);
  });
});

describe("authenticateApiRequest", () => {
  const now = new Date("2026-12-08T15:00:00Z");

  function setup(over: Record<string, unknown> = {}) {
    const t = generateToken();
    const db = fakeDb({
      api_tokens: [{ id: "row1", user_id: "u1", token_id: t.tokenId, token_hash: t.tokenHash, revoked_at: null, last_used_at: null, ...over }],
    });
    return { t, db };
  }

  it("accepts a live token and stamps last_used_at", async () => {
    const { t, db } = setup();
    const auth = await authenticateApiRequest(db.client, `Bearer ${t.token}`, now);
    expect(auth).toEqual({ ok: true, userId: "u1", tokenRowId: "row1" });
    expect(db.tables.api_tokens[0].last_used_at).toBe(now.toISOString());
  });

  it("does not re-stamp within the write window", async () => {
    const recent = new Date(now.getTime() - LAST_USED_WRITE_EVERY_MS / 2).toISOString();
    const { t, db } = setup({ last_used_at: recent });
    await authenticateApiRequest(db.client, `Bearer ${t.token}`, now);
    expect(db.calls.filter((c) => c.op === "update")).toHaveLength(0);
  });

  it("refuses a revoked token, a wrong secret and a missing header with 401", async () => {
    const { t, db } = setup({ revoked_at: "2026-12-01T00:00:00Z" });
    const revoked = await authenticateApiRequest(db.client, `Bearer ${t.token}`, now);
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.response.status).toBe(401);

    const live = setup();
    const forged = `gsps_${live.t.tokenId}_${"A".repeat(43)}`;
    const wrong = await authenticateApiRequest(live.db.client, `Bearer ${forged}`, now);
    expect(wrong.ok).toBe(false);

    const none = await authenticateApiRequest(live.db.client, null, now);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.response.status).toBe(401);
  });
});

describe("API shapes", () => {
  it("clamps limits and reads since", () => {
    expect(clampLimit(null, 50, 200)).toBe(50);
    expect(clampLimit("0", 50, 200)).toBe(50);
    expect(clampLimit("999", 50, 200)).toBe(200);
    expect(clampLimit("12.7", 50, 200)).toBe(12);
    expect(parseSince("nope")).toBeNull();
    expect(parseSince("2026-12-08T14:30:00Z")).toBe("2026-12-08T14:30:00.000Z");
  });

  it("shows a plan's levels as numbers and leaves regime and alignment out", () => {
    const p = toApiPlan({
      plan_id: "p1",
      instrument: "AAPL",
      market: "us_equity",
      timeframe: "1Day",
      direction: "bullish",
      state: "armed",
      entry_trigger: "201.5",
      invalidation: "195",
      take_profit_1: "210",
      take_profit_2: "220",
      master_profit: null,
      approved_quantity: "10",
      planned_dollar_risk: "65",
      generated_at: "g",
      expires_at: "e",
      strategy_version: "2026-12-01",
      updated_at: "u",
      regime: { secret: 1 },
      alignment: { secret: 2 },
    });
    expect(p).toMatchObject({ symbol: "AAPL", entry: 201.5, stop: 195, tp1: 210, mtp: null, quantity: 10 });
    expect(JSON.stringify(p)).not.toContain("secret");
  });
});
