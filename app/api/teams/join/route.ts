/**
 * GSPS — POST /api/teams/join (migration 0163)
 * Body { code }. Joins the team the invite belongs to, in the invite's role.
 * The use is counted with a conditional update, so a single-use code can't
 * be spent twice by two requests at once.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createServiceClient } from "@/lib/supabase/server";
import { roleIn, signedInUser } from "@/lib/teams/access";
import { MAX_MEMBERS_PER_TEAM, MAX_TEAMS_PER_MEMBER, hashInviteCode } from "@/lib/teams/roles";

const PostSchema = z.object({ code: z.string().trim().min(10).max(100) });
const BAD = "That invite isn't valid. Ask the team's admin for a new one.";

export async function POST(req: NextRequest) {
  const userId = await signedInUser();
  if (!userId) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = PostSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: BAD }, { status: 400 });
  const service = createServiceClient();
  const { data } = await service
    .from("team_invites")
    .select("id, team_id, role, expires_at, max_uses, uses, revoked_at")
    .eq("code_hash", hashInviteCode(parsed.data.code))
    .maybeSingle();
  const inv = data as { id: string; team_id: string; role: string; expires_at: string; max_uses: number; uses: number; revoked_at: string | null } | null;
  if (!inv || inv.revoked_at || Date.parse(inv.expires_at) <= Date.now() || inv.uses >= inv.max_uses) {
    return NextResponse.json({ error: BAD }, { status: 404 });
  }
  if (await roleIn(service, inv.team_id, userId)) return NextResponse.json({ error: "You're already in this team.", teamId: inv.team_id }, { status: 409 });

  const [{ count: mine }, { count: members }] = await Promise.all([
    service.from("team_members").select("team_id", { count: "exact", head: true }).eq("user_id", userId),
    service.from("team_members").select("user_id", { count: "exact", head: true }).eq("team_id", inv.team_id),
  ]);
  if ((mine ?? 0) >= MAX_TEAMS_PER_MEMBER) return NextResponse.json({ error: `You can be in up to ${MAX_TEAMS_PER_MEMBER} teams.` }, { status: 409 });
  if ((members ?? 0) >= MAX_MEMBERS_PER_TEAM) return NextResponse.json({ error: "That team is full." }, { status: 409 });

  const { data: spent } = await service
    .from("team_invites")
    .update({ uses: inv.uses + 1 })
    .eq("id", inv.id)
    .eq("uses", inv.uses)
    .select("id");
  if (!spent?.length) return NextResponse.json({ error: BAD }, { status: 409 });
  const { error } = await service.from("team_members").insert({ team_id: inv.team_id, user_id: userId, role: inv.role });
  if (error) return NextResponse.json({ error: "Could not join the team." }, { status: 500 });
  return NextResponse.json({ teamId: inv.team_id, role: inv.role }, { status: 201 });
}
