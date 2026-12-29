/**
 * Putting an exit profile on a plan, and reading its steps back (owner,
 * 2026-12-08: "partial exits in steps ... this needs to be done immediately").
 * -----------------------------------------------------------------------------
 * `lib/trade/exit-profiles.ts` says what each profile does; this module is the
 * part the exit managers share. At the fill a plan gets the profile's priced
 * legs (`exit_profile` on `protocol_exits`, migration 0160). Each pass the
 * manager asks `planProfileSteps` which reductions the best price has now
 * reached, sells them, and writes them back as steps.
 *
 * TP1, TP2 and the MTP are reaction zones, not fixed targets: a step "reduces
 * at" a zone, and the stop "locks the entry" there. The structure stop stays
 * underneath and a profile only ever tightens it (`planStopAdjustment`).
 *
 * Paper first (owner): `EXIT_PROFILES_PAPER` switches it on for the simulated
 * manager. The owner's live account copies the simulator's plans, reductions
 * included, so it trades by the same profile (`EXIT_PROFILES_LIVE`).
 *
 * Whose profile: the member's own pick (`exit_profile`, written when they move
 * the Automation page's dial, `exitProfileForDial`) when the tier allows it,
 * else the tier's default. The
 * owner's two accounts default to cautious (owner, 2026-12-09: "switch my tier
 * default to passive ... so that we can take partial profit"), without moving
 * any other member's tier default.
 *
 * Pure apart from `profileColumnsFor`, which reads the member's tier and the
 * stock's closed daily and monthly bars. Client-safe strings only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { exitProfileFor } from "@/lib/entitlements/policy";
import { getUserTier } from "@/lib/tiers";
import { profitLockFor, type StoredProfitLock } from "@/lib/trade/profit-lock";
import { isOwnerUserId } from "@/lib/auth/owner-id";
import {
  allTimeHighBefore,
  getExitProfile,
  isExitProfileId,
  profileWalkLegs,
  type ExitProfileId,
  type ProfileWalkLegs,
} from "@/lib/trade/exit-profiles";

/** Whether simulated (paper) plans are managed by their member's exit profile. */
export const EXIT_PROFILES_PAPER = true;

export interface ProfileStep {
  /** The leg's index in `legs.scaleOuts`. */
  i: number;
  /** Shares reduced here; 0 when the step was skipped. */
  qty: number;
  price: number;
  at: string;
  /** The first reduction was skipped because volume and volatility confirmed. */
  skipped?: true;
}

export interface StoredProfile {
  id: ExitProfileId;
  legs: ProfileWalkLegs;
  steps: ProfileStep[];
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The stored column, validated; null for anything that is not a usable profile. */
export function readStoredProfile(raw: unknown): StoredProfile | null {
  if (raw == null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isExitProfileId(r.id)) return null;
  const legsRaw = (r.legs ?? {}) as Record<string, unknown>;
  const legs: ProfileWalkLegs = {};
  if (Array.isArray(legsRaw.scaleOuts)) {
    legs.scaleOuts = legsRaw.scaleOuts
      .map((s) => s as Record<string, unknown>)
      .filter((s) => finite(s.price) && finite(s.fraction) && s.fraction > 0)
      .map((s) => ({ price: s.price as number, fraction: s.fraction as number, skipWhenConfirmed: s.skipWhenConfirmed === true }));
  }
  const p = legsRaw.protect as Record<string, unknown> | undefined;
  if (p && finite(p.tp1)) legs.protect = { tp1: p.tp1, mtp: finite(p.mtp) ? p.mtp : null };
  const t = legsRaw.trail as Record<string, unknown> | undefined;
  if (t && finite(t.offset) && t.offset > 0 && Number.isInteger(t.sessions) && (t.sessions as number) > 0) {
    legs.trail = { offset: t.offset, sessions: t.sessions as number };
  }
  const steps = (Array.isArray(r.steps) ? r.steps : [])
    .map((s) => s as Record<string, unknown>)
    .filter((s) => Number.isInteger(s.i) && finite(s.qty) && finite(s.price))
    .map((s) => ({
      i: s.i as number,
      qty: s.qty as number,
      price: s.price as number,
      at: String(s.at ?? ""),
      ...(s.skipped === true ? { skipped: true as const } : {}),
    }));
  if (!legs.scaleOuts?.length && !legs.protect && !legs.trail) return null;
  return { id: r.id, legs, steps };
}

/** The profile as it is stored at the fill: the priced legs and no steps yet. Null when it has no legs. */
export function buildStoredProfile(
  id: ExitProfileId,
  ctx: { long: boolean; entry: number; stop: number; tp1: number; mtp: number | null; tp2?: number | null; allTimeHigh?: number | null },
): StoredProfile | null {
  const legs = profileWalkLegs(getExitProfile(id), ctx);
  if (!legs.scaleOuts?.length && !legs.protect && !legs.trail) return null;
  return { id, legs, steps: [] };
}

/** One decision for one pass. */
export type StepAction =
  | { kind: "reduce"; i: number; qty: number; price: number }
  | { kind: "skip"; i: number; price: number }
  /** The share count is too small to divide: nothing sells, and the step is not tried again. */
  | { kind: "too_small"; i: number; price: number };

/**
 * Which reductions the best price has reached and have not been taken yet.
 *
 * `origQty` is the position the fractions are of; `runnerQty` is what is still
 * held. A step never sells the last share (the structure exit or the MTP
 * closes it). A first step skipped on confirmation hands its share to the next
 * step; `confirmed` is read only when such a step is reached.
 */
export async function planProfileSteps(args: {
  profile: StoredProfile;
  side: "long" | "short";
  best: number | null;
  origQty: number;
  runnerQty: number;
  confirmed: () => Promise<boolean>;
}): Promise<StepAction[]> {
  const { profile, side, best, origQty } = args;
  const legs = profile.legs.scaleOuts ?? [];
  if (best == null || !Number.isFinite(best) || legs.length === 0) return [];
  const done = new Set(profile.steps.map((s) => s.i));
  const whole = Number.isInteger(origQty);
  let carry = profile.steps.filter((s) => s.skipped).reduce((n, s) => n + (legs[s.i]?.fraction ?? 0), 0);
  // Fractions already rolled forward to a step that sold are spent.
  const soldAfterSkip = profile.steps.some((s) => !s.skipped && s.qty > 0);
  if (soldAfterSkip) carry = 0;
  let left = args.runnerQty;
  const actions: StepAction[] = [];
  for (let i = 0; i < legs.length; i++) {
    if (done.has(i)) continue;
    const leg = legs[i];
    const hit = side === "long" ? best >= leg.price : best <= leg.price;
    if (!hit) break; // nearest first: the rest are farther
    if (leg.skipWhenConfirmed && (await args.confirmed())) {
      actions.push({ kind: "skip", i, price: leg.price });
      carry += leg.fraction;
      continue;
    }
    const share = (leg.fraction + carry) * origQty;
    const want = whole ? Math.round(share) : Math.round(share * 1e6) / 1e6;
    const qty = Math.min(want, left - (whole ? 1 : 0.000001));
    if (!(qty > 0) || (whole && qty < 1)) {
      actions.push({ kind: "too_small", i, price: leg.price });
      continue;
    }
    const rounded = whole ? Math.floor(qty) : Math.round(qty * 1e6) / 1e6;
    actions.push({ kind: "reduce", i, qty: rounded, price: leg.price });
    left -= rounded;
    carry = 0;
  }
  return actions;
}

/** The steps as stored once these actions are taken. */
export function withSteps(profile: StoredProfile, actions: readonly StepAction[], at: string): StoredProfile {
  const added: ProfileStep[] = actions.map((a) =>
    a.kind === "reduce"
      ? { i: a.i, qty: a.qty, price: a.price, at }
      : a.kind === "skip"
        ? { i: a.i, qty: 0, price: a.price, at, skipped: true as const }
        : { i: a.i, qty: 0, price: a.price, at },
  );
  return { ...profile, steps: [...profile.steps, ...added] };
}

/** Shares and cash already taken by the steps, for the blended exit. */
export function stepTotals(profile: StoredProfile | null): { qty: number; notional: number } {
  let qty = 0;
  let notional = 0;
  for (const s of profile?.steps ?? []) {
    if (s.qty > 0) {
      qty += s.qty;
      notional += s.qty * s.price;
    }
  }
  return { qty, notional };
}

/**
 * The member's own exit pick (`user_automation_profiles.exit_profile`, set when
 * they move the Automation page's dial), or null (no pick, no row, or
 * unreadable).
 */
async function readPick(supabase: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await supabase.from("user_automation_profiles").select("exit_profile").eq("user_id", userId).maybeSingle();
  if (error) return null;
  return (data as { exit_profile?: string | null } | null)?.exit_profile ?? null;
}

/** The owner's accounts start on cautious; everyone else on the tier's default. */
export const OWNER_DEFAULT_EXIT_PROFILE: ExitProfileId = "cautious";

/**
 * The profile a new plan takes: the member's own pick when the tier allows
 * it; otherwise cautious for the owner's accounts and the tier default for
 * everyone else.
 */
export function profileIdFor(tier: Parameters<typeof exitProfileFor>[0], picked: string | null, owner: boolean): ExitProfileId {
  const pick = picked && isExitProfileId(picked) ? picked : null;
  const resolved = exitProfileFor(tier, pick);
  if (pick && resolved === pick) return pick;
  return owner ? OWNER_DEFAULT_EXIT_PROFILE : resolved;
}

/**
 * The `protocol_exits` columns a new paper plan takes at its fill: the
 * member's exit profile (`readProfileColumns`) and, on a stock buy, the raised
 * stop's start (`lib/trade/profit-lock.ts`), which the exit manager uses on
 * the auto-trader's trades, with the member's own numbers when they had
 * switched them on, for a trade placed by hand. `boughtAt`: when the shares
 * were bought, for levels attached later. Every paper fill writes its plan
 * through here. Never throws.
 */
export async function profileColumnsFor(
  supabase: SupabaseClient,
  userId: string,
  input: Parameters<typeof readProfileColumns>[2] & { boughtAt?: Date },
  deps: Parameters<typeof readProfileColumns>[3] & { lock?: typeof profitLockFor } = {},
): Promise<{ exit_profile?: StoredProfile; profit_lock?: StoredProfitLock }> {
  const [columns, lock] = await Promise.all([
    readProfileColumns(supabase, userId, input, deps),
    (deps.lock ?? profitLockFor)(supabase, userId, { symbol: input.symbol, side: input.side, filledAt: input.boughtAt ?? input.now ?? new Date() }),
  ]);
  return lock ? { ...columns, profit_lock: lock } : columns;
}

/**
 * The member's profile on a new paper plan, or `{}` (the plan runs on the
 * structure exit as before). Never throws: a failed bar read leaves the
 * all-time-high unknown, and the profile applies.
 */
async function readProfileColumns(
  supabase: SupabaseClient,
  userId: string,
  input: { symbol: string; side: "long" | "short"; entry: number; stop: number; tp1: number; mtp: number | null; now?: Date },
  deps: {
    tier?: typeof getUserTier;
    bars?: (symbol: string, now: Date) => Promise<{ bars: { h: number }[]; monthly: { h: number; t: string }[] }>;
    /** The member's own exit pick; null when none or unread. */
    pick?: (supabase: SupabaseClient, userId: string) => Promise<string | null>;
    /** Whether the account is one of the owner's two. */
    owner?: (userId: string) => Promise<boolean>;
  } = {},
): Promise<{ exit_profile?: StoredProfile }> {
  if (!EXIT_PROFILES_PAPER) return {};
  try {
    const now = input.now ?? new Date();
    const tier = await (deps.tier ?? getUserTier)(supabase, userId);
    const [picked, owner] = await Promise.all([
      (deps.pick ?? readPick)(supabase, userId).catch(() => null),
      (deps.owner ?? ((u: string) => isOwnerUserId(u)))(userId).catch(() => false),
    ]);
    const id = profileIdFor(tier, picked, owner);
    const long = input.side === "long";
    let allTimeHigh: number | null = null;
    if (long) {
      try {
        const read = deps.bars ?? (await import("@/lib/trade/gann-exit-live")).completedDailyBars;
        const { bars, monthly } = await read(input.symbol, now);
        // The month in progress holds today's price: only months closed before this one count.
        const month = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now).slice(0, 7);
        allTimeHigh = allTimeHighBefore(bars, monthly.filter((m) => m.t.slice(0, 7) < month));
      } catch {
        allTimeHigh = null;
      }
    }
    const stored = buildStoredProfile(id, {
      long,
      entry: input.entry,
      stop: input.stop,
      tp1: input.tp1,
      mtp: input.mtp,
      tp2: null,
      allTimeHigh,
    });
    return stored ? { exit_profile: stored } : {};
  } catch {
    return {};
  }
}
