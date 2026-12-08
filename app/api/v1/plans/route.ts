/**
 * GSPS — GET /api/v1/plans (read-only API, migration 0162)
 *
 * The token holder's own trade plans, newest first. `?state=` narrows to one
 * state, `?open=1` to plans not yet closed, expired or invalidated,
 * `?limit=` (default 50, at most 200). See docs/API.md.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { PLAN_COLUMNS, authenticateApiRequest, clampLimit, toApiPlan } from "@/lib/api/v1";

const CLOSED_STATES = ["closed", "expired", "invalidated"];

export async function GET(req: NextRequest) {
  const service = createServiceClient();
  const auth = await authenticateApiRequest(service, req.headers.get("authorization"));
  if (!auth.ok) return auth.response;

  const { searchParams } = new URL(req.url);
  const limit = clampLimit(searchParams.get("limit"), 50, 200);
  let query = service
    .from("trade_plans")
    .select(PLAN_COLUMNS)
    .eq("user_id", auth.userId)
    .order("created_at", { ascending: false })
    .limit(limit);
  const state = searchParams.get("state");
  if (state) {
    if (!/^[a-z0-9_]{1,40}$/.test(state)) return NextResponse.json({ error: "Unknown state." }, { status: 400 });
    query = query.eq("state", state);
  }
  if (searchParams.get("open") === "1") query = query.not("state", "in", `(${CLOSED_STATES.join(",")})`);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: "Could not read plans." }, { status: 500 });
  return NextResponse.json({ plans: ((data ?? []) as Record<string, unknown>[]).map(toApiPlan) });
}
