/** GSPS — POST /api/teams/:id/watchlist (trader+; migration 0163). Body { symbol, note? }. */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { teamAccess } from "@/lib/teams/access";
import { MAX_WATCHLIST_PER_TEAM, normalizeSymbol } from "@/lib/teams/roles";

const PostSchema = z.object({ symbol: z.string(), note: z.string().trim().max(200).optional() });

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const a = await teamAccess((await ctx.params).id, "watchlist");
  if (!a.ok) return a.response;
  const parsed = PostSchema.safeParse(await req.json().catch(() => null));
  const symbol = parsed.success ? normalizeSymbol(parsed.data.symbol) : null;
  if (!parsed.success || !symbol) return NextResponse.json({ error: "Enter a ticker symbol." }, { status: 400 });
  const { count } = await a.service.from("team_watchlist_items").select("symbol", { count: "exact", head: true }).eq("team_id", a.teamId);
  if ((count ?? 0) >= MAX_WATCHLIST_PER_TEAM) return NextResponse.json({ error: `A team watchlist holds up to ${MAX_WATCHLIST_PER_TEAM} symbols.` }, { status: 409 });
  const { error } = await a.service
    .from("team_watchlist_items")
    .upsert({ team_id: a.teamId, symbol, note: parsed.data.note || null, added_by: a.userId }, { onConflict: "team_id,symbol" });
  if (error) return NextResponse.json({ error: "Could not add the symbol." }, { status: 500 });
  return NextResponse.json({ symbol }, { status: 201 });
}
