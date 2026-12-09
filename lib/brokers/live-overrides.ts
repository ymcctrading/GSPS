/**
 * A member's own overrides on the live options plan (owner, 2026-12-09:
 * "Manual overrides, (especially when the user has proven to be knowledgable
 * and/or they have gone thru our school)"; scope "Both" chosen the same day).
 *
 * Two overrides, each a row in `paper_mirror_events` (mode 'live', symbol =
 * the contract), so neither needs a migration. The newest row per contract
 * decides.
 *   - `plan_loss_cap`: the member's own hard dollar stop on the contract,
 *     enforced every minute by `live-loss-guard.ts`. A cap of 0 lifts it.
 *   - `plan_hold` (status 'active' or 'lifted'): the plan stops selling the
 *     contract on its own exits (stock stop, cut, break-even, TP1, close-out)
 *     and rests no take-profit on it; the member runs it.
 *
 * A hold is honoured only while a loss cap stands: a trade is never left
 * without a stop (ref: SRC-003, Ch. II rule 2: protect every trade with a stop
 * loss order when it is made). Lift the cap and the plan's exits return at
 * once. A contract expiring today is still sold before the close whatever the
 * hold says: a long option left to expire in the money is exercised, which a
 * small account cannot pay for.
 *
 * Who may override: the owner's two accounts, and a member promoted through
 * the curriculum or the track record (`tier_promotions_status`, a promotion
 * with `promoted_at` set): proven or school-trained, not a tier bought.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { parseOccSymbol } from "@/lib/portfolio/occ";

/** The promotion paths that show knowledge: the school, or a proven record. */
export const OVERRIDE_PATHS: readonly string[] = ["curriculum", "track_record"];

export interface PromotionRecord {
  path_used: string | null;
  promoted_at: string | null;
}

/** May this account override the plan on its own contracts? Pure. */
export function qualifiesForOverrides(p: { isOwner: boolean; promotions: PromotionRecord[] }): boolean {
  if (p.isOwner) return true;
  return p.promotions.some((r) => !!r.promoted_at && !!r.path_used && OVERRIDE_PATHS.includes(r.path_used));
}

export interface ContractOverride {
  /** The member's own dollar stop on the contract, or null. */
  capDollars: number | null;
  /** The member asked to hold it past the plan's exits. */
  hold: boolean;
}

export interface OverrideRow {
  symbol: string | null;
  action: string;
  stop_price: number | string | null;
  status: string | null;
  created_at: string;
}

/** The newest cap and hold row per contract, from rows in any order. Pure. */
export function latestOverrides(rows: OverrideRow[]): Map<string, ContractOverride> {
  const out = new Map<string, ContractOverride>();
  const seen = new Set<string>();
  const sorted = [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const r of sorted) {
    const sym = String(r.symbol ?? "").toUpperCase();
    if (!parseOccSymbol(sym)) continue;
    const key = `${sym}|${r.action}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cur = out.get(sym) ?? { capDollars: null, hold: false };
    if (r.action === "plan_loss_cap") {
      const d = Number(r.stop_price);
      cur.capDollars = Number.isFinite(d) && d > 0 ? d : null;
    } else if (r.action === "plan_hold") {
      cur.hold = r.status === "active";
    }
    out.set(sym, cur);
  }
  return out;
}

/** The hold counts only with a stop under it. Pure. */
export function holdHonoured(o: ContractOverride | undefined): boolean {
  return !!o && o.hold && o.capDollars != null && o.capDollars > 0;
}

export const OVERRIDE_ACTIONS = ["plan_loss_cap", "plan_hold"] as const;

/** Every live contract's overrides. A failed read returns an empty map, so the plan's own exits run. */
export async function readLiveOverrides(supabase: SupabaseClient): Promise<Map<string, ContractOverride>> {
  const { data, error } = await supabase
    .from("paper_mirror_events")
    .select("symbol, action, stop_price, status, created_at")
    .eq("mode", "live")
    .in("action", [...OVERRIDE_ACTIONS])
    .order("created_at", { ascending: false })
    .limit(500);
  if (error || !data) return new Map();
  return latestOverrides(data as OverrideRow[]);
}

/** Does this account qualify? Reads its promotions; the owner check is the caller's. */
export async function readQualifies(supabase: SupabaseClient, userId: string, isOwner: boolean): Promise<boolean> {
  if (isOwner) return true;
  const { data } = await supabase.from("tier_promotions_status").select("path_used, promoted_at").eq("profile_id", userId);
  return qualifiesForOverrides({ isOwner, promotions: (data ?? []) as PromotionRecord[] });
}

/**
 * What a request may change, checked before anything is written. Pure.
 * A hold needs a cap: the one asked for now, or one already standing.
 */
export function overrideRequestError(req: { capDollars?: number; hold?: boolean }, current: ContractOverride | undefined): string | null {
  if (req.capDollars == null && req.hold == null) return "Nothing to change.";
  if (req.capDollars != null && !(Number.isFinite(req.capDollars) && req.capDollars >= 0)) return "The loss cap must be zero or more dollars.";
  const capAfter = req.capDollars != null ? (req.capDollars > 0 ? req.capDollars : null) : (current?.capDollars ?? null);
  const holdAfter = req.hold ?? current?.hold ?? false;
  if (holdAfter && capAfter == null) return "Set a loss cap before holding: a held contract still needs a stop.";
  return null;
}
