/**
 * GSPS — /api/teams (migration 0163)
 * GET: the member's teams and their role in each. POST { name }: makes a
 * team with the member as its admin.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createServiceClient } from "@/lib/supabase/server";
import { signedInUser } from "@/lib/teams/access";
import { MAX_TEAMS_PER_MEMBER } from "@/lib/teams/roles";

const PostSchema = z.object({ name: z.string().trim().min(1).max(60) });

export async function GET() {
  const userId = await signedInUser();
  if (!userId) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const service = createServiceClient();
  const { data, error } = await service
    .from("team_members")
    .select("role, joined_at, teams(id, name, created_at)")
    .eq("user_id", userId)
    .order("joined_at", { ascending: true });
  if (error) return NextResponse.json({ error: "Could not read your teams." }, { status: 500 });
  const teams = ((data ?? []) as unknown as { role: string; joined_at: string; teams: { id: string; name: string } | null }[])
    .filter((r) => r.teams)
    .map((r) => ({ id: r.teams!.id, name: r.teams!.name, role: r.role, joinedAt: r.joined_at }));
  return NextResponse.json({ teams });
}

export async function POST(req: NextRequest) {
  const userId = await signedInUser();
  if (!userId) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = PostSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Give the team a name (up to 60 characters)." }, { status: 400 });
  const service = createServiceClient();
  const { count } = await service.from("team_members").select("team_id", { count: "exact", head: true }).eq("user_id", userId);
  if ((count ?? 0) >= MAX_TEAMS_PER_MEMBER) {
    return NextResponse.json({ error: `You can be in up to ${MAX_TEAMS_PER_MEMBER} teams.` }, { status: 409 });
  }
  const { data: team, error } = await service
    .from("teams")
    .insert({ name: parsed.data.name, created_by: userId })
    .select("id, name, created_at")
    .single();
  if (error || !team) return NextResponse.json({ error: "Could not make the team." }, { status: 500 });
  const { error: memberError } = await service.from("team_members").insert({ team_id: team.id, user_id: userId, role: "admin" });
  if (memberError) {
    await service.from("teams").delete().eq("id", team.id);
    return NextResponse.json({ error: "Could not make the team." }, { status: 500 });
  }
  return NextResponse.json({ team: { ...team, role: "admin" } }, { status: 201 });
}
