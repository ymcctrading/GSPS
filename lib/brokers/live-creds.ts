/**
 * Per-user live Alpaca credentials.
 *
 * `lib/brokers/alpaca.ts`'s `envCreds("live")` is the app-level default (an
 * operator's own live keys, if ever set) — trading real orders against a
 * user's own money needs *their* keys, stored per-user in
 * `broker_connections` the same way SnapTrade's are (encrypted at rest via
 * `lib/crypto.ts`; see `lib/brokers/snaptrade.ts` for the identical pattern).
 * `lib/trade/exit-manager.ts`, `lib/portfolio/reconcile.ts`, and
 * `lib/portfolio/trade-log-settle.ts` were all written to accept an
 * `AlpacaCreds` — this is what resolves one for a specific user rather than
 * from the environment.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptJson } from "@/lib/crypto";
import type { AlpacaCreds } from "@/lib/brokers/alpaca";

export interface LiveAlpacaConnection {
  connectionId: string;
  creds: AlpacaCreds;
  /** True when this is the other owner account's connection, used by an owner account with none of its own. */
  shared?: boolean;
}

interface ConnectionRow {
  id: string;
  credentials: { enc: string };
}

/**
 * The user's active `alpaca_live` connection, decrypted and ready to trade
 * with — or `null` when there isn't one, it's disabled, or it can't be
 * decrypted. A decrypt failure is logged and treated the same as "not
 * connected" rather than thrown: every caller of this must fail closed on a
 * live order, never guess at credentials it couldn't actually read.
 */
export async function readLiveAlpacaConnection(
  supabase: SupabaseClient,
  userId: string,
  deps: { sharedOwnerRow?: (userId: string) => Promise<ConnectionRow | null> } = {},
): Promise<LiveAlpacaConnection | null> {
  const { data } = await supabase
    .from("broker_connections")
    .select("id, credentials")
    .eq("user_id", userId)
    .eq("provider", "alpaca_live")
    .eq("status", "active")
    .limit(1)
    .maybeSingle();

  // The owner's two accounts are both master profiles (owner, 2026-12-09:
  // "Ymcctrading and icharles are both master profiles. And should have
  // access to everything while we're testing"): an owner account with no
  // live connection of its own uses the other owner account's. Every other
  // account only ever reaches its own row.
  const own = data as ConnectionRow | null;
  const row = own ?? (await (deps.sharedOwnerRow ?? sharedOwnerConnection)(userId).catch(() => null));
  if (!row) return null;
  const shared = own == null;

  try {
    const { key, secret } = decryptJson<{ key: string; secret: string }>(row.credentials.enc);
    if (!key || !secret) return null;
    return { connectionId: row.id, creds: { key, secret, mode: "live" }, ...(shared ? { shared: true } : {}) };
  } catch (err) {
    console.error(
      `live-creds: alpaca_live connection ${row.id} for user ${userId} couldn't be decrypted — ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/**
 * For an owner account only: the other owner account's active live
 * connection, read with the service role (a member-scoped client cannot see
 * another account's row). Null for anyone else, and on any failure.
 */
async function sharedOwnerConnection(userId: string): Promise<ConnectionRow | null> {
  const { isOwnerUserId } = await import("@/lib/auth/owner-id");
  if (!(await isOwnerUserId(userId))) return null;
  const { createServiceClient } = await import("@/lib/supabase/server");
  const service = createServiceClient();
  const { data: rows, error } = await service
    .from("broker_connections")
    .select("id, credentials, user_id")
    .eq("provider", "alpaca_live")
    .eq("status", "active")
    .neq("user_id", userId);
  if (error || !rows) return null;
  for (const r of rows as (ConnectionRow & { user_id: string })[]) {
    if (await isOwnerUserId(r.user_id)) return { id: r.id, credentials: r.credentials };
  }
  return null;
}
