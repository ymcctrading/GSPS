/**
 * GSPS — GET /api/v1/alerts (read-only API, migration 0162)
 *
 * The token holder's own alerts, the same rows the bell shows, newest first.
 * `?since=` (ISO time) returns only alerts after it, `?limit=` (default 50,
 * at most 200). See docs/API.md.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { ALERT_COLUMNS, authenticateApiRequest, clampLimit, parseSince, toApiAlert } from "@/lib/api/v1";

export async function GET(req: NextRequest) {
  const service = createServiceClient();
  const auth = await authenticateApiRequest(service, req.headers.get("authorization"));
  if (!auth.ok) return auth.response;

  const { searchParams } = new URL(req.url);
  const limit = clampLimit(searchParams.get("limit"), 50, 200);
  let query = service
    .from("in_app_notifications")
    .select(ALERT_COLUMNS)
    .eq("profile_id", auth.userId)
    .order("created_at", { ascending: false })
    .limit(limit);
  const sinceRaw = searchParams.get("since");
  const since = parseSince(sinceRaw);
  if (sinceRaw && !since) return NextResponse.json({ error: "since must be an ISO time." }, { status: 400 });
  if (since) query = query.gt("created_at", since);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: "Could not read alerts." }, { status: 500 });
  return NextResponse.json({ alerts: ((data ?? []) as Record<string, unknown>[]).map(toApiAlert) });
}
