/**
 * Server-side checks for the team routes: the signed-in member and their
 * role in a team, read with the service client (writes go through it).
 */

import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { uuidOrNull } from "@/lib/api/ids";
import { can, isTeamRole, type TeamAction, type TeamRole } from "@/lib/teams/roles";

export type TeamAccess =
  | { ok: true; userId: string; teamId: string; role: TeamRole; service: SupabaseClient }
  | { ok: false; response: NextResponse };

export async function signedInUser(): Promise<string | null> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user?.id ?? null;
}

export async function roleIn(service: SupabaseClient, teamId: string, userId: string): Promise<TeamRole | null> {
  const { data } = await service.from("team_members").select("role").eq("team_id", teamId).eq("user_id", userId).maybeSingle();
  const role = (data as { role?: string } | null)?.role;
  return isTeamRole(role) ? role : null;
}

/** The member's access to a team for `action`; 401, 404 (not a member: the team's existence isn't revealed) or 403. */
export async function teamAccess(rawTeamId: string, action: TeamAction): Promise<TeamAccess> {
  const userId = await signedInUser();
  if (!userId) return { ok: false, response: NextResponse.json({ error: "Not signed in" }, { status: 401 }) };
  const teamId = uuidOrNull(rawTeamId);
  if (!teamId) return { ok: false, response: NextResponse.json({ error: "No such team." }, { status: 404 }) };
  const service = createServiceClient();
  const role = await roleIn(service, teamId, userId);
  if (!role) return { ok: false, response: NextResponse.json({ error: "No such team." }, { status: 404 }) };
  if (!can(role, action)) {
    return { ok: false, response: NextResponse.json({ error: "Your role in this team can't do that." }, { status: 403 }) };
  }
  return { ok: true, userId, teamId, role, service };
}

export async function adminCount(service: SupabaseClient, teamId: string): Promise<number> {
  const { count } = await service
    .from("team_members")
    .select("user_id", { count: "exact", head: true })
    .eq("team_id", teamId)
    .eq("role", "admin");
  return count ?? 0;
}
