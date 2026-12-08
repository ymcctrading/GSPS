/** GSPS — DELETE /api/teams/:id/plans/:shareId (migration 0163): the sharer or an admin un-shares a plan. */

import { NextRequest, NextResponse } from "next/server";
import { teamAccess } from "@/lib/teams/access";
import { uuidOrNull } from "@/lib/api/ids";
import { can } from "@/lib/teams/roles";

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string; shareId: string }> }) {
  const p = await ctx.params;
  const a = await teamAccess(p.id, "read");
  if (!a.ok) return a.response;
  const shareId = uuidOrNull(p.shareId);
  if (!shareId) return NextResponse.json({ error: "No such shared plan." }, { status: 404 });
  let q = a.service.from("team_shared_plans").delete().eq("id", shareId).eq("team_id", a.teamId);
  if (!can(a.role, "manage")) q = q.eq("shared_by", a.userId);
  const { data, error } = await q.select("id");
  if (error) return NextResponse.json({ error: "Could not un-share the plan." }, { status: 500 });
  if (!data?.length) return NextResponse.json({ error: "No such shared plan." }, { status: 404 });
  return NextResponse.json({ removed: shareId });
}
