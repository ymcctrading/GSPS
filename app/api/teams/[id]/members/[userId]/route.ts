/**
 * GSPS — /api/teams/:id/members/:userId (migration 0163)
 * PATCH { role } (admin): changes a member's role. DELETE: an admin removes
 * a member, or a member leaves (their own id). A team always keeps an admin.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { adminCount, roleIn, teamAccess } from "@/lib/teams/access";
import { uuidOrNull } from "@/lib/api/ids";
import { can, wouldOrphanTeam } from "@/lib/teams/roles";

type Ctx = { params: Promise<{ id: string; userId: string }> };
const LAST_ADMIN = "A team needs at least one admin. Make someone else admin first.";
const PatchSchema = z.object({ role: z.enum(["admin", "trader", "viewer"]) });

export async function PATCH(req: NextRequest, ctx: Ctx) {
  const p = await ctx.params;
  const a = await teamAccess(p.id, "manage");
  if (!a.ok) return a.response;
  const target = uuidOrNull(p.userId);
  const parsed = PatchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Pick a role: admin, trader or viewer." }, { status: 400 });
  const current = target ? await roleIn(a.service, a.teamId, target) : null;
  if (!target || !current) return NextResponse.json({ error: "No such member." }, { status: 404 });
  if (wouldOrphanTeam(current, parsed.data.role, await adminCount(a.service, a.teamId))) {
    return NextResponse.json({ error: LAST_ADMIN }, { status: 409 });
  }
  const { error } = await a.service.from("team_members").update({ role: parsed.data.role }).eq("team_id", a.teamId).eq("user_id", target);
  if (error) return NextResponse.json({ error: "Could not change the role." }, { status: 500 });
  return NextResponse.json({ userId: target, role: parsed.data.role });
}

export async function DELETE(_req: NextRequest, ctx: Ctx) {
  const p = await ctx.params;
  const a = await teamAccess(p.id, "read");
  if (!a.ok) return a.response;
  const target = uuidOrNull(p.userId);
  if (!target) return NextResponse.json({ error: "No such member." }, { status: 404 });
  const leaving = target === a.userId;
  if (!leaving && !can(a.role, "manage")) return NextResponse.json({ error: "Your role in this team can't do that." }, { status: 403 });
  const current = await roleIn(a.service, a.teamId, target);
  if (!current) return NextResponse.json({ error: "No such member." }, { status: 404 });
  if (wouldOrphanTeam(current, null, await adminCount(a.service, a.teamId))) {
    return NextResponse.json({ error: LAST_ADMIN }, { status: 409 });
  }
  const { error } = await a.service.from("team_members").delete().eq("team_id", a.teamId).eq("user_id", target);
  if (error) return NextResponse.json({ error: "Could not remove the member." }, { status: 500 });
  return NextResponse.json({ removed: target });
}
