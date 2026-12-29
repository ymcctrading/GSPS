/**
 * No automated stock entry in the owner's own accounts, live or paper (owner,
 * 2026-12-29: "no ... stock buying in the master accounts. ... options only").
 * -----------------------------------------------------------------------------
 * Covers both of the owner's logins (`lib/auth/owner.ts`). It holds new
 * automated share entries only: exits, stops and covers on an open line still
 * run, and the option trader (`lib/trade/sim-option-trader.ts`) places its own
 * orders. A trade a person places by hand is theirs and is not held. The live
 * copy has its own pause (`mirrorOpensPaused`, `lib/brokers/paper-mirror.ts`).
 *
 * Unlike `isOwnerUserId`, whose failure answers "not the owner", a failed read
 * here holds the entry: the next pass tries again. Server only.
 */
import { createServiceClient } from "@/lib/supabase/server";
import { isOwnerEmail } from "@/lib/auth/owner";

export const OWNER_OPTIONS_ONLY = "Automated stock entries are off in this account: it trades options only.";
export const OWNER_CHECK_FAILED = "Couldn't check whether this account takes stock entries; nothing placed on this pass.";

type EmailLookup = (userId: string) => Promise<string | null>;

/** The account's address. Throws when it can't be read. */
async function serviceEmail(userId: string): Promise<string | null> {
  const { data, error } = await createServiceClient().auth.admin.getUserById(userId);
  if (error) throw error;
  if (!data?.user) throw new Error("Account not found.");
  return data.user.email ?? null;
}

/** Why an automated share entry is held for this account, or null when it may go ahead. */
export async function automatedStockHold(userId: string, lookup: EmailLookup = serviceEmail): Promise<string | null> {
  try {
    return isOwnerEmail(await lookup(userId)) ? OWNER_OPTIONS_ONLY : null;
  } catch {
    return OWNER_CHECK_FAILED;
  }
}
