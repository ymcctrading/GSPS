import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isLiveMirrorOwner, liveEngineStatusFor } from "@/lib/automation/liveEngineStatus";
import { OWNER_EMAILS } from "@/lib/auth/owner";

const confirmed = "2026-08-01T00:00:00Z";

/** A client whose broker_connections read answers `rows` (or `error`). */
function fakeClient(rows: { status: string }[] | null, error: { message: string } | null = null) {
  const calls: string[] = [];
  let eqs = 0;
  const chain = {
    select: () => chain,
    eq: (col: string, val: string) => {
      calls.push(`${col}=${val}`);
      return ++eqs >= 2 ? Promise.resolve({ data: rows, error }) : chain;
    },
  };
  return { client: { from: (t: string) => (calls.push(t), chain) } as unknown as SupabaseClient, calls };
}

describe("the owner's live engine status on the Automation page", () => {
  it("is only for the live mirror's account, with a confirmed address", () => {
    expect(isLiveMirrorOwner({ email: OWNER_EMAILS[0], email_confirmed_at: confirmed })).toBe(true);
    expect(isLiveMirrorOwner({ email: ` ${OWNER_EMAILS[0].toUpperCase()} `, email_confirmed_at: confirmed })).toBe(true);
    expect(isLiveMirrorOwner({ email: OWNER_EMAILS[0], email_confirmed_at: null })).toBe(false);
    // The other owner address has no live mirror.
    expect(isLiveMirrorOwner({ email: OWNER_EMAILS[1], email_confirmed_at: confirmed })).toBe(false);
    expect(isLiveMirrorOwner({ email: "member@example.com", email_confirmed_at: confirmed })).toBe(false);
    expect(isLiveMirrorOwner(null)).toBe(false);
  });

  it("returns null for members without reading anything", async () => {
    const { client, calls } = fakeClient([{ status: "active" }]);
    expect(await liveEngineStatusFor(client, { id: "u1", email: "member@example.com", email_confirmed_at: confirmed })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("reads the owner's alpaca_live connection the way the live mirror does", async () => {
    const owner = { id: "u1", email: OWNER_EMAILS[0], email_confirmed_at: confirmed };
    const active = fakeClient([{ status: "active" }]);
    expect(await liveEngineStatusFor(active.client, owner)).toBe("connected");
    expect(active.calls).toEqual(["broker_connections", "user_id=u1", "provider=alpaca_live"]);
    expect(await liveEngineStatusFor(fakeClient([{ status: "disabled" }]).client, owner)).toBe("paused");
    expect(await liveEngineStatusFor(fakeClient([{ status: "disabled" }, { status: "active" }]).client, owner)).toBe("connected");
    expect(await liveEngineStatusFor(fakeClient([{ status: "error" }]).client, owner)).toBe("not_connected");
    expect(await liveEngineStatusFor(fakeClient([]).client, owner)).toBe("not_connected");
  });

  it("never says connected when the read fails", async () => {
    const owner = { id: "u1", email: OWNER_EMAILS[0], email_confirmed_at: confirmed };
    expect(await liveEngineStatusFor(fakeClient(null, { message: "boom" }).client, owner)).toBe("not_connected");
  });
});
