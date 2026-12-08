/**
 * GSPS — /api/teams/:id (migration 0163)
 * GET (any member): the team, its roster, watchlist and shared plans (each
 * with its levels). Admins also get the open invites. PATCH { name } (admin)
 * renames; DELETE (admin) removes the team.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { teamAccess } from "@/lib/teams/access";
import { can } from "@/lib/teams/roles";
import { isStudyOnlyShort } from "@/lib/trade/short-study";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, ctx: Ctx) {
  const a = await teamAccess((await ctx.params).id, "read");
  if (!a.ok) return a.response;
  const { service, teamId } = a;
  const [team, roster, watchlist, shares, invites] = await Promise.all([
    service.from("teams").select("id, name, created_at").eq("id", teamId).single(),
    service.from("team_members").select("user_id, role, joined_at").eq("team_id", teamId).order("joined_at"),
    service.from("team_watchlist_items").select("symbol, note, added_by, added_at").eq("team_id", teamId).order("added_at", { ascending: false }),
    service
      .from("team_shared_plans")
      .select("id, plan_id, shared_by, note, shared_at")
      .eq("team_id", teamId)
      .order("shared_at", { ascending: false })
      .limit(100),
    can(a.role, "manage")
      ? service
          .from("team_invites")
          .select("id, role, created_at, expires_at, max_uses, uses, revoked_at")
          .eq("team_id", teamId)
          .is("revoked_at", null)
          .gt("expires_at", new Date().toISOString())
      : Promise.resolve({ data: null }),
  ]);
  if (team.error || !team.data) return NextResponse.json({ error: "No such team." }, { status: 404 });

  const members = (roster.data ?? []) as { user_id: string; role: string; joined_at: string }[];
  const shareRows = (shares.data ?? []) as { id: string; plan_id: string; shared_by: string; note: string | null; shared_at: string }[];
  const userIds = [...new Set([...members.map((m) => m.user_id), ...shareRows.map((s) => s.shared_by)])];
  const planIds = shareRows.map((s) => s.plan_id);
  const [profiles, plans] = await Promise.all([
    userIds.length ? service.from("profiles").select("id, username").in("id", userIds) : Promise.resolve({ data: [] }),
    planIds.length
      ? service
          .from("trade_plans")
          .select("plan_id, instrument, direction, state, entry_trigger, invalidation, take_profit_1, take_profit_2, master_profit, expires_at")
          .in("plan_id", planIds)
      : Promise.resolve({ data: [] }),
  ]);
  const names = new Map(
    // The username only: a display name can be built from the email address,
    // which teammates are not shown.
    ((profiles.data ?? []) as { id: string; username: string | null }[]).map((p) => [p.id, p.username || "Member"]),
  );
  const planById = new Map(((plans.data ?? []) as Record<string, unknown>[]).map((p) => [String(p.plan_id), p]));
  const n = (v: unknown) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

  return NextResponse.json({
    team: team.data,
    role: a.role,
    members: members.map((m) => ({ userId: m.user_id, name: names.get(m.user_id) ?? "Member", role: m.role, joinedAt: m.joined_at, you: m.user_id === a.userId })),
    watchlist: watchlist.data ?? [],
    sharedPlans: shareRows
      .map((s) => {
        const p = planById.get(s.plan_id);
        if (!p) return null;
        return {
          id: s.id,
          sharedBy: names.get(s.shared_by) ?? "Member",
          yours: s.shared_by === a.userId,
          note: s.note,
          sharedAt: s.shared_at,
          symbol: String(p.instrument),
          direction: String(p.direction),
          // Short setups are for study only (lib/trade/short-study.ts).
          studyOnly: isStudyOnlyShort(String(p.direction)),
          state: String(p.state),
          entry: n(p.entry_trigger),
          stop: n(p.invalidation),
          tp1: n(p.take_profit_1),
          tp2: n(p.take_profit_2),
          mtp: n(p.master_profit),
          expiresAt: String(p.expires_at),
        };
      })
      .filter(Boolean),
    invites: invites.data ?? null,
  });
}

const PatchSchema = z.object({ name: z.string().trim().min(1).max(60) });

export async function PATCH(req: NextRequest, ctx: Ctx) {
  const a = await teamAccess((await ctx.params).id, "manage");
  if (!a.ok) return a.response;
  const parsed = PatchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Give the team a name (up to 60 characters)." }, { status: 400 });
  const { error } = await a.service.from("teams").update({ name: parsed.data.name }).eq("id", a.teamId);
  if (error) return NextResponse.json({ error: "Could not rename the team." }, { status: 500 });
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: NextRequest, ctx: Ctx) {
  const a = await teamAccess((await ctx.params).id, "manage");
  if (!a.ok) return a.response;
  const { error } = await a.service.from("teams").delete().eq("id", a.teamId);
  if (error) return NextResponse.json({ error: "Could not remove the team." }, { status: 500 });
  return NextResponse.json({ removed: a.teamId });
}
