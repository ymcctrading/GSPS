/** GSPS — DELETE /api/teams/:id/invites/:inviteId (admin; migration 0163): revokes an invite. */

import { NextRequest, NextResponse } from "next/server";
import { teamAccess } from "@/lib/teams/access";
import { uuidOrNull } from "@/lib/api/ids";

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string; inviteId: string }> }) {
  const p = await ctx.params;
  const a = await teamAccess(p.id, "manage");
  if (!a.ok) return a.response;
  const inviteId = uuidOrNull(p.inviteId);
  if (!inviteId) return NextResponse.json({ error: "No such invite." }, { status: 404 });
  const { data, error } = await a.service
    .from("team_invites")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", inviteId)
    .eq("team_id", a.teamId)
    .is("revoked_at", null)
    .select("id");
  if (error) return NextResponse.json({ error: "Could not revoke the invite." }, { status: 500 });
  if (!data?.length) return NextResponse.json({ error: "No such invite." }, { status: 404 });
  return NextResponse.json({ revoked: inviteId });
}
