/**
 * GSPS — /api/settings/guided
 *
 * The Guided Decision Mode risk percent: read it, and change it.
 *
 * Stored under `settings.prefs.guided`. Since 2026-10-16 (owner, Q12) the
 * per-trade risk percent is the one Guided limit a user sets; the trade-count,
 * deployed-percent and budget caps were retired for Gann's capital rules
 * (`lib/risk/gannCapital.ts`), which are not a preference. Stored keys from
 * before are ignored. The bounds enforced here are the same ones
 * `resolveGuidedCaps` falls back on, so the cap can never be widened past
 * what the mode honours by writing directly to the row either.
 *
 * On a tier with a fixed dollar risk (`lib/risk/tierRisk.ts`) 1% stands for the
 * whole amount, so the percent can only lower it and 1% is the upper bound.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { DEFAULT_TIER_RISK_PCT, readFixedTierRisk } from "@/lib/risk/tierRisk";
import {
  MAX_RISK_PCT,
  MIN_RISK_PCT,
  resolveGuidedCaps,
  type GuidedCaps,
} from "@/lib/guided/config";

const CapsSchema = z.object({
  riskPct: z.number().min(MIN_RISK_PCT).max(MAX_RISK_PCT),
});

const maxRiskPctFor = (fixedRiskUsd: number | null) =>
  fixedRiskUsd == null ? MAX_RISK_PCT : DEFAULT_TIER_RISK_PCT;

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const { data } = await supabase
    .from("settings")
    .select("prefs")
    .eq("user_id", user.id)
    .maybeSingle();

  const fixedRiskUsd = await readFixedTierRisk(supabase, user.id, "paper");
  const maxRiskPct = maxRiskPctFor(fixedRiskUsd);
  const caps = resolveGuidedCaps((data as { prefs?: unknown } | null)?.prefs ?? null);
  return NextResponse.json({
    caps: { riskPct: Math.min(caps.riskPct, maxRiskPct) },
    fixedRiskUsd,
    bounds: {
      riskPct: [MIN_RISK_PCT, maxRiskPct],
    },
  });
}

export async function PUT(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const parsed = CapsSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "That risk percent is outside what Guided Mode allows." },
      { status: 400 },
    );
  }

  const fixedRiskUsd = await readFixedTierRisk(supabase, user.id, "paper");
  if (parsed.data.riskPct > maxRiskPctFor(fixedRiskUsd)) {
    return NextResponse.json(
      { error: `Your plan risks at most $${fixedRiskUsd} on one trade. You can set it lower, not higher.` },
      { status: 400 },
    );
  }

  // Merge rather than replace: `prefs` is shared with everything else that
  // stores a preference there, and a settings save must not silently drop keys
  // this route has never heard of.
  const { data: existing } = await supabase
    .from("settings")
    .select("prefs")
    .eq("user_id", user.id)
    .maybeSingle();
  const prefs = ((existing as { prefs?: Record<string, unknown> } | null)?.prefs ?? {}) as Record<string, unknown>;

  const caps: GuidedCaps = parsed.data;
  const { error } = await supabase
    .from("settings")
    .upsert(
      { user_id: user.id, prefs: { ...prefs, guided: caps }, updated_at: new Date().toISOString() },
      { onConflict: "user_id" },
    );
  if (error) return NextResponse.json({ error: error.message }, { status: 502 });

  return NextResponse.json({ caps });
}
