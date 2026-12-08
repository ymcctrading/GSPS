/**
 * GSPS — POST /api/teams/:id/invites (admin; migration 0163)
 * Body { role: "trader" | "viewer", maxUses?: 1..50 }. Returns the invite
 * code once; only its hash is stored. Good for INVITE_DAYS days.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { teamAccess } from "@/lib/teams/access";
import { INVITE_DAYS, newInviteCode } from "@/lib/teams/roles";

const PostSchema = z.object({ role: z.enum(["trader", "viewer"]), maxUses: z.number().int().min(1).max(50).optional() });

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const a = await teamAccess((await ctx.params).id, "manage");
  if (!a.ok) return a.response;
  const parsed = PostSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Pick the role the invite gives: trader or viewer." }, { status: 400 });
  const { code, hash } = newInviteCode();
  const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000).toISOString();
  const { data, error } = await a.service
    .from("team_invites")
    .insert({ team_id: a.teamId, code_hash: hash, role: parsed.data.role, created_by: a.userId, expires_at: expiresAt, max_uses: parsed.data.maxUses ?? 1 })
    .select("id, role, expires_at, max_uses")
    .single();
  if (error || !data) return NextResponse.json({ error: "Could not make the invite." }, { status: 500 });
  return NextResponse.json({ code, invite: data }, { status: 201 });
}
