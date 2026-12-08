/**
 * GSPS — POST /api/teams/:id/plans (trader+; migration 0163)
 * Body { planId, note? }: shares one of the member's own trade plans with
 * the team, which can then read its levels. Nothing is traded for anyone.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { teamAccess } from "@/lib/teams/access";
import { uuidOrNull } from "@/lib/api/ids";

const PostSchema = z.object({ planId: z.string(), note: z.string().trim().max(200).optional() });

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const a = await teamAccess((await ctx.params).id, "sharePlan");
  if (!a.ok) return a.response;
  const parsed = PostSchema.safeParse(await req.json().catch(() => null));
  const planId = parsed.success ? uuidOrNull(parsed.data.planId) : null;
  if (!parsed.success || !planId) return NextResponse.json({ error: "Pick one of your plans to share." }, { status: 400 });
  const { data: plan } = await a.service.from("trade_plans").select("plan_id").eq("plan_id", planId).eq("user_id", a.userId).maybeSingle();
  if (!plan) return NextResponse.json({ error: "You can only share your own plans." }, { status: 404 });
  const { data, error } = await a.service
    .from("team_shared_plans")
    .upsert({ team_id: a.teamId, plan_id: planId, shared_by: a.userId, note: parsed.data.note || null }, { onConflict: "team_id,plan_id" })
    .select("id")
    .single();
  if (error || !data) return NextResponse.json({ error: "Could not share the plan." }, { status: 500 });
  return NextResponse.json({ id: data.id }, { status: 201 });
}
