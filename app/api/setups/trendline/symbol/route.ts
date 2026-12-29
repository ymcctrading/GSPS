/**
 * GSPS — /api/setups/trendline/symbol?symbol=TSM: the trendline break on one
 * stock for the signed-in member, as their Dashboard shows it (the same reader
 * and the same tier rule, lib/setups/trendline/read.ts), for the stock's own
 * page. Carries only what the card prints.
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { getUserEntitlementPolicy } from "@/lib/entitlements/policy";
import { getTrendlineBreaksForSymbol } from "@/lib/setups/trendline/read";

const SYMBOL = /^[A-Z][A-Z0-9.\-]{0,9}$/;

export async function GET(req: NextRequest) {
  const symbol = (req.nextUrl.searchParams.get("symbol") ?? "").trim().toUpperCase();
  if (!SYMBOL.test(symbol)) return NextResponse.json({ error: "Missing or invalid 'symbol'" }, { status: 400 });
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ setups: [] });
    const policy = await getUserEntitlementPolicy(supabase, user.id);
    return NextResponse.json({ setups: await getTrendlineBreaksForSymbol(createServiceClient(), policy, symbol) });
  } catch {
    // A failed read shows no setup rather than breaking the page, as on the Dashboard.
    return NextResponse.json({ setups: [] });
  }
}
