import { describe, expect, it } from "vitest";
import { can, hashInviteCode, isTeamRole, newInviteCode, normalizeSymbol, wouldOrphanTeam } from "@/lib/teams/roles";

describe("team roles", () => {
  it("each role can do its own and lower roles' actions, never a higher one", () => {
    expect(can("viewer", "read")).toBe(true);
    expect(can("viewer", "watchlist")).toBe(false);
    expect(can("viewer", "sharePlan")).toBe(false);
    expect(can("trader", "watchlist")).toBe(true);
    expect(can("trader", "sharePlan")).toBe(true);
    expect(can("trader", "manage")).toBe(false);
    expect(can("admin", "manage")).toBe(true);
    expect(can(null, "read")).toBe(false);
    expect(can("owner" as never, "read")).toBe(false);
    expect(isTeamRole("admin")).toBe(true);
    expect(isTeamRole("root")).toBe(false);
  });

  it("never lets a team lose its last admin", () => {
    expect(wouldOrphanTeam("admin", "trader", 1)).toBe(true);
    expect(wouldOrphanTeam("admin", null, 1)).toBe(true);
    expect(wouldOrphanTeam("admin", null, 2)).toBe(false);
    expect(wouldOrphanTeam("admin", "admin", 1)).toBe(false);
    expect(wouldOrphanTeam("trader", null, 1)).toBe(false);
  });

  it("stores only an invite's hash, and the code hashes back to it", () => {
    const { code, hash } = newInviteCode();
    expect(code).toMatch(/^team_[A-Za-z0-9_-]{24}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashInviteCode(`  ${code} `)).toBe(hash);
    expect(newInviteCode().hash).not.toBe(hash);
  });

  it("normalizes watchlist symbols", () => {
    expect(normalizeSymbol(" aapl ")).toBe("AAPL");
    expect(normalizeSymbol("BRK.B")).toBe("BRK.B");
    expect(normalizeSymbol("BTC/USD")).toBe("BTC/USD");
    expect(normalizeSymbol("drop table")).toBeNull();
    expect(normalizeSymbol(42)).toBeNull();
  });
});
