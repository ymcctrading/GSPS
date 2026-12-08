/** GSPS — DELETE /api/teams/:id/watchlist/:symbol (trader+; migration 0163). */

import { NextRequest, NextResponse } from "next/server";
import { teamAccess } from "@/lib/teams/access";
import { normalizeSymbol } from "@/lib/teams/roles";

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string; symbol: string }> }) {
  const p = await ctx.params;
  const a = await teamAccess(p.id, "watchlist");
  if (!a.ok) return a.response;
  const symbol = normalizeSymbol(decodeURIComponent(p.symbol));
  if (!symbol) return NextResponse.json({ error: "No such symbol." }, { status: 404 });
  const { error } = await a.service.from("team_watchlist_items").delete().eq("team_id", a.teamId).eq("symbol", symbol);
  if (error) return NextResponse.json({ error: "Could not remove the symbol." }, { status: 500 });
  return NextResponse.json({ removed: symbol });
}
