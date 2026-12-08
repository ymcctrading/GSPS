/**
 * Whether a user id is one of the owner's two confirmed accounts (owner,
 * 2026-12-08: his accounts get test-time allowances members do not).
 * -----------------------------------------------------------------------------
 * `lib/auth/owner.ts` fixes the two addresses; this resolves an id to its
 * address with the service role (a member-scoped client cannot read other
 * accounts) and answers true only for a confirmed owner address. It fails
 * closed: any read failure is "not the owner". Cached for ten minutes.
 * Server only.
 */
import { createServiceClient } from "@/lib/supabase/server";
import { ownerOf } from "@/lib/auth/owner";

const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { owner: boolean; at: number }>();

export function resetOwnerIdCache(): void {
  cache.clear();
}

type Lookup = (userId: string) => Promise<{ email?: string | null; email_confirmed_at?: string | null } | null>;

async function serviceLookup(userId: string) {
  const { data } = await createServiceClient().auth.admin.getUserById(userId);
  return data?.user ?? null;
}

export async function isOwnerUserId(userId: string, lookup: Lookup = serviceLookup, now: number = Date.now()): Promise<boolean> {
  if (!userId) return false;
  const hit = cache.get(userId);
  if (hit && now - hit.at < TTL_MS) return hit.owner;
  let owner = false;
  try {
    owner = ownerOf(await lookup(userId)) != null;
  } catch {
    return false; // fail closed, and do not cache a failure
  }
  cache.set(userId, { owner, at: now });
  return owner;
}
