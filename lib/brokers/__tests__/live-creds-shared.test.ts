import { describe, expect, it, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

// The gate on the owner's real-money connection: only an owner account,
// and only a row that belongs to an owner, is ever shared.
const isOwnerUserId = vi.fn();
const serviceRows = vi.fn();
vi.mock("@/lib/crypto", () => ({ decryptJson: () => ({ key: "AK", secret: "SE" }) }));
vi.mock("@/lib/auth/owner-id", () => ({ isOwnerUserId: (id: string) => isOwnerUserId(id) }));
vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => {
    const b: Record<string, unknown> = {};
    for (const m of ["from", "select", "eq", "neq"]) b[m] = () => b;
    b.then = (res: (v: unknown) => unknown) => Promise.resolve(serviceRows()).then(res);
    return b;
  },
}));

import { readLiveAlpacaConnection } from "@/lib/brokers/live-creds";

const noOwnRow = (): SupabaseClient => {
  const b: Record<string, unknown> = {};
  for (const m of ["from", "select", "eq", "limit"]) b[m] = () => b;
  b.maybeSingle = () => Promise.resolve({ data: null, error: null });
  return b as unknown as SupabaseClient;
};

describe("the shared owner connection", () => {
  beforeEach(() => {
    isOwnerUserId.mockReset();
    serviceRows.mockReset();
  });

  it("a member never reaches it, and the service read is not even made", async () => {
    isOwnerUserId.mockResolvedValue(false);
    expect(await readLiveAlpacaConnection(noOwnRow(), "member")).toBeNull();
    expect(serviceRows).not.toHaveBeenCalled();
  });

  it("an owner account gets the other owner's row, marked shared", async () => {
    isOwnerUserId.mockImplementation(async (id: string) => id === "owner-2" || id === "owner-1");
    serviceRows.mockReturnValue({ data: [{ id: "c1", user_id: "owner-1", credentials: { enc: "x" } }], error: null });
    const conn = await readLiveAlpacaConnection(noOwnRow(), "owner-2");
    expect(conn).toMatchObject({ connectionId: "c1", shared: true });
  });

  it("a row that belongs to a non-owner is never shared, and a read error gives nothing", async () => {
    isOwnerUserId.mockImplementation(async (id: string) => id === "owner-2");
    serviceRows.mockReturnValue({ data: [{ id: "c9", user_id: "member", credentials: { enc: "x" } }], error: null });
    expect(await readLiveAlpacaConnection(noOwnRow(), "owner-2")).toBeNull();
    serviceRows.mockReturnValue({ data: null, error: { message: "down" } });
    expect(await readLiveAlpacaConnection(noOwnRow(), "owner-2")).toBeNull();
  });
});
