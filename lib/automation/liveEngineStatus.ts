/**
 * What the Automation page tells the owner about his own live account.
 *
 * The owner's connected live account is traded by the live mirror
 * (`lib/brokers/paper-mirror.ts`, `runLiveMirror`), not by the Automated
 * Portfolio Manager's members' live path, which stays on paper
 * (`AUTONOMOUS_PROVING_PERIOD`). Without this, the control panel showed the
 * owner the members' "not yet authorized" warning while his live account was
 * in fact connected and trading (owner, 2026-12-07: "I just tried to turn in
 * live trading again on my personal account, and got the same warning").
 *
 * Server only. Everyone but the mirror's owner gets null, and the panel keeps
 * the members' warning unchanged.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { OWNER_EMAILS, ownerOf } from "@/lib/auth/owner";

/** The owner's live connection as the live mirror would find it. */
export type LiveEngineStatus = "connected" | "paused" | "not_connected";

/** True only for the account the live mirror trades for (`ownerUserId`, `lib/brokers/paper-mirror.ts`). */
export function isLiveMirrorOwner(user: { email?: string | null; email_confirmed_at?: string | null } | null): boolean {
  const owner = ownerOf(user);
  return owner != null && (owner.email ?? "").trim().toLowerCase() === OWNER_EMAILS[0];
}

/**
 * The live mirror's view of the owner's connection, read the way
 * `readLiveAlpacaConnection` reads it (`alpaca_live`; only `active` trades).
 * A read error is reported as not connected: the page never says the account
 * is trading when that couldn't be checked.
 */
export async function liveEngineStatusFor(
  supabase: SupabaseClient,
  user: { id: string; email?: string | null; email_confirmed_at?: string | null },
): Promise<LiveEngineStatus | null> {
  if (!isLiveMirrorOwner(user)) return null;
  const { data, error } = await supabase
    .from("broker_connections")
    .select("status")
    .eq("user_id", user.id)
    .eq("provider", "alpaca_live");
  if (error || !data || data.length === 0) return "not_connected";
  const statuses = (data as { status: string }[]).map((r) => r.status);
  if (statuses.includes("active")) return "connected";
  if (statuses.includes("disabled")) return "paused";
  return "not_connected";
}
