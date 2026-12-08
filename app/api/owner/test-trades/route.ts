/**
 * GSPS — /api/owner/test-trades
 * GET:  200 for the owner, 404 for everyone else (the page uses it to decide whether to show the card).
 * POST: { market: "fund" | "crypto" | "option" } opens one paper test trade in that market.
 * Owner only, paper only (lib/trade/owner-test-trades.ts).
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { ownerOf } from "@/lib/auth/owner";
import { placeOwnerTestTrade } from "@/lib/trade/owner-test-trades";

const Body = z.object({ market: z.enum(["fund", "crypto", "option"]) });

async function owner() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user: ownerOf(user) };
}

export async function GET() {
  const { user } = await owner();
  if (!user) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}

export async function POST(req: NextRequest) {
  const { supabase, user } = await owner();
  if (!user) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Choose fund, crypto or option." }, { status: 400 });
  try {
    return NextResponse.json(await placeOwnerTestTrade(supabase, user.id, parsed.data.market));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
