/**
 * GSPS — /api/settings/raised-stop
 *
 * A member's own raised stop on the paper stock buys they place
 * (`lib/trade/raised-stop-setting.ts`): read it (GET), test two numbers on
 * their past paper trades (POST, writes nothing), and save or switch it off
 * (PUT). Every tier. Stored under `settings.prefs.gannRules`.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getEntitlementPolicy } from "@/lib/entitlements/policy";
import { resolveGannRulePrefs } from "@/lib/gann/traderPrefs";
import { testRaisedStop } from "@/lib/reports/raisedStopTest";
import { PROFIT_LOCK_KEEP } from "@/lib/trade/profit-lock";
import { readRaisedStopNumbers, withRaisedStopChange, type RaisedStopNumbers } from "@/lib/trade/raised-stop-setting";
import { TIER_ORDER, type PlatformTier } from "@/lib/tiers";

export const maxDuration = 60;

const Numbers = z.unknown().transform((v, ctx): RaisedStopNumbers => {
  const n = readRaisedStopNumbers(v);
  if (!n) ctx.addIssue({ code: "custom", message: "Those numbers aren't among the choices." });
  return n as RaisedStopNumbers;
});
const PutSchema = z.object({ numbers: z.union([z.null(), Numbers]) });
const TestSchema = z.object({ numbers: Numbers });

async function signedIn() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
}

/** The member's stored preferences; null when they can't be read, so a save never overwrites what it didn't see. */
async function load(supabase: Awaited<ReturnType<typeof createClient>>, userId: string): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabase.from("settings").select("prefs").eq("user_id", userId).maybeSingle();
  if (error) return null;
  return ((data as { prefs?: Record<string, unknown> } | null)?.prefs ?? {}) as Record<string, unknown>;
}

const unread = () => NextResponse.json({ error: "Couldn't read your settings. Try again in a moment." }, { status: 502 });

export async function GET() {
  const { supabase, user } = await signedIn();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const [prefs, profile] = await Promise.all([load(supabase, user.id), supabase.from("profiles").select("tier").eq("id", user.id).maybeSingle()]);
  const tier = (profile.data as { tier?: PlatformTier } | null)?.tier;
  if (!prefs || !tier || !TIER_ORDER.includes(tier)) return unread();
  return NextResponse.json({
    numbers: resolveGannRulePrefs(prefs).raisedStopHistory.at(-1)?.numbers ?? null,
    tierNumbers: { start: getEntitlementPolicy(tier).profitLockStart, keep: PROFIT_LOCK_KEEP },
  });
}

export async function PUT(req: NextRequest) {
  const { supabase, user } = await signedIn();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = PutSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Those numbers aren't among the choices." }, { status: 400 });
  // Merge rather than replace: `prefs` is shared with other features.
  const prefs = await load(supabase, user.id);
  if (!prefs) return unread();
  const current = resolveGannRulePrefs(prefs);
  const next = { ...current, raisedStopHistory: withRaisedStopChange(current.raisedStopHistory, parsed.data.numbers, new Date()) };
  const { error } = await supabase
    .from("settings")
    .upsert({ user_id: user.id, prefs: { ...prefs, gannRules: next }, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (error) {
    console.error(`raised-stop: not saved: ${error.message}`);
    return NextResponse.json({ error: "Couldn't save that. Try again in a moment." }, { status: 502 });
  }
  return NextResponse.json({ numbers: parsed.data.numbers });
}

/** Members with a test running on this server: one at a time each, since a test reads many candles. */
const running = new Set<string>();

export async function POST(req: NextRequest) {
  const { supabase, user } = await signedIn();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = TestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Those numbers aren't among the choices." }, { status: 400 });
  if (running.has(user.id)) return NextResponse.json({ error: "Your last test is still running. Try again in a moment." }, { status: 429 });
  running.add(user.id);
  try {
    const test = await testRaisedStop(supabase, user.id, parsed.data.numbers);
    if (!test) return NextResponse.json({ error: "Couldn't read your past trades. Try again in a moment." }, { status: 502 });
    return NextResponse.json({ test });
  } catch (err) {
    console.error(`raised-stop test: ${err instanceof Error ? err.message : String(err)}`);
    return NextResponse.json({ error: "The test couldn't run. Try again in a moment." }, { status: 502 });
  } finally {
    running.delete(user.id);
  }
}
