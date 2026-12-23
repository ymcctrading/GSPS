/**
 * GSPS — /api/standing-orders
 * GET:    the member's standing orders still waiting, and those that ended today.
 * DELETE: cancel one still waiting (`?id=`). RLS allows only waiting -> cancelled.
 * See lib/trade/standing-orders.ts.
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { STANDING_TABLE } from "@/lib/trade/standing-orders";

const COLUMNS = "id, symbol, side, qty, entry_price, stop_loss, take_profit, status, note, expires_at, created_at, updated_at";

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const { data, error } = await supabase
    .from(STANDING_TABLE)
    .select(COLUMNS)
    .eq("user_id", user.id)
    .or(`status.in.(waiting,placing),updated_at.gte.${since}`)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ standing: data ?? [] });
}

export async function DELETE(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const id = req.nextUrl.searchParams.get("id");
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Missing order id" }, { status: 400 });
  const { data, error } = await supabase
    .from(STANDING_TABLE)
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", user.id)
    .eq("status", "waiting")
    .select("id, guided_recommendation_id");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data || data.length === 0) {
    return NextResponse.json({ error: "That order is no longer waiting: it may be going in right now. Check your orders." }, { status: 409 });
  }
  // A Guided Mode recommendation behind it ends with it.
  const recId = (data[0] as { guided_recommendation_id?: string | null }).guided_recommendation_id;
  if (recId) {
    await supabase
      .from("guided_recommendations")
      .update({ status: "dismissed", resolution_note: "Standing order cancelled by the member." })
      .eq("id", recId)
      .eq("user_id", user.id)
      .eq("status", "executed")
      .is("order_id", null);
  }
  return NextResponse.json({ cancelled: id });
}
