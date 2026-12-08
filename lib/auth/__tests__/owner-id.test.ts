import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: vi.fn() }));

import { isOwnerUserId, resetOwnerIdCache } from "@/lib/auth/owner-id";

describe("isOwnerUserId", () => {
  beforeEach(() => resetOwnerIdCache());

  it("is true for a confirmed owner address", async () => {
    const lookup = vi.fn(async () => ({ email: "ICharles.Coleman@gmail.com", email_confirmed_at: "2026-01-01" }));
    expect(await isOwnerUserId("u1", lookup)).toBe(true);
  });
  it("is false for an unconfirmed owner address, a member, or no account", async () => {
    expect(await isOwnerUserId("u2", async () => ({ email: "ymcctrading@gmail.com", email_confirmed_at: null }))).toBe(false);
    expect(await isOwnerUserId("u3", async () => ({ email: "member@example.com", email_confirmed_at: "x" }))).toBe(false);
    expect(await isOwnerUserId("u4", async () => null)).toBe(false);
    expect(await isOwnerUserId("", async () => ({ email: "ymcctrading@gmail.com", email_confirmed_at: "x" }))).toBe(false);
  });
  it("fails closed on a read error and does not cache the failure", async () => {
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce({ email: "ymcctrading@gmail.com", email_confirmed_at: "x" });
    expect(await isOwnerUserId("u5", lookup)).toBe(false);
    expect(await isOwnerUserId("u5", lookup)).toBe(true);
  });
  it("caches an answer for ten minutes", async () => {
    const lookup = vi.fn(async () => ({ email: "ymcctrading@gmail.com", email_confirmed_at: "x" }));
    await isOwnerUserId("u6", lookup, 1_000);
    await isOwnerUserId("u6", lookup, 1_000 + 9 * 60_000);
    expect(lookup).toHaveBeenCalledTimes(1);
    await isOwnerUserId("u6", lookup, 1_000 + 11 * 60_000);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
