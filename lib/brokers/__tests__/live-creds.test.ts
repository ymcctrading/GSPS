import { describe, expect, it, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const decryptJson = vi.fn();
vi.mock("@/lib/crypto", () => ({
  decryptJson: (...args: unknown[]) => decryptJson(...args),
}));

import { readLiveAlpacaConnection } from "@/lib/brokers/live-creds";

function stubSupabase(row: { id: string; credentials: { enc: string } } | null): SupabaseClient {
  const builder = {
    select: () => builder,
    eq: () => builder,
    limit: () => builder,
    maybeSingle: () => Promise.resolve({ data: row, error: null }),
  };
  return { from: () => builder } as unknown as SupabaseClient;
}

describe("readLiveAlpacaConnection", () => {
  beforeEach(() => decryptJson.mockReset());

  it("returns null when there is no active connection", async () => {
    const conn = await readLiveAlpacaConnection(stubSupabase(null), "u1");
    expect(conn).toBeNull();
  });

  it("decrypts and returns the connection id plus live creds", async () => {
    decryptJson.mockReturnValue({ key: "AK123", secret: "SEC456" });
    const conn = await readLiveAlpacaConnection(
      stubSupabase({ id: "conn-1", credentials: { enc: "x" } }),
      "u1",
    );
    expect(conn).toEqual({
      connectionId: "conn-1",
      creds: { key: "AK123", secret: "SEC456", mode: "live" },
    });
  });

  it("fails closed (null) when decryption throws", async () => {
    // A real decrypt failure (wrong key, tampered ciphertext, key rotation
    // mid-flight) throws from inside decryptJson — simulated here via a
    // rejected-shaped payload the mock inspects, since a `vi.fn()` configured
    // to throw synchronously is otherwise indistinguishable from this at the
    // call site `readLiveAlpacaConnection` actually exercises.
    decryptJson.mockImplementation((payload: string) => {
      if (payload === "corrupt") throw new Error("bad key");
      return { key: "k", secret: "s" };
    });
    const conn = await readLiveAlpacaConnection(
      stubSupabase({ id: "conn-1", credentials: { enc: "corrupt" } }),
      "u1",
    );
    expect(conn).toBeNull();
  });

  it("fails closed when the decrypted payload is missing a key or secret", async () => {
    decryptJson.mockReturnValue({ key: "", secret: "SEC456" });
    const conn = await readLiveAlpacaConnection(
      stubSupabase({ id: "conn-1", credentials: { enc: "x" } }),
      "u1",
    );
    expect(conn).toBeNull();
  });

  it("an account with no connection of its own gets the shared owner row only when one is given (owner accounts)", async () => {
    decryptJson.mockReturnValue({ key: "AK", secret: "SE" });
    const shared = vi.fn(async () => ({ id: "owner-conn", credentials: { enc: "x" } }));
    const conn = await readLiveAlpacaConnection(stubSupabase(null), "second-owner", { sharedOwnerRow: shared });
    expect(shared).toHaveBeenCalledWith("second-owner");
    expect(conn?.connectionId).toBe("owner-conn");
    expect(conn?.shared).toBe(true);
    // A member: the shared lookup answers null, so no connection.
    const none = await readLiveAlpacaConnection(stubSupabase(null), "member", { sharedOwnerRow: async () => null });
    expect(none).toBeNull();
    // An account's own row always wins; the shared lookup is not asked.
    const own = vi.fn();
    const mine = await readLiveAlpacaConnection(stubSupabase({ id: "mine", credentials: { enc: "x" } }), "u1", { sharedOwnerRow: own });
    expect(mine?.connectionId).toBe("mine");
    expect(own).not.toHaveBeenCalled();
  });
});
