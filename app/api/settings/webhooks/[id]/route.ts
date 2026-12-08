/**
 * GSPS — DELETE /api/settings/webhooks/:id (migration 0162)
 *
 * Removes one of the member's webhook addresses (its waiting deliveries go
 * with it).
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { uuidOrNull } from "@/lib/api/ids";

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const id = uuidOrNull((await ctx.params).id);
  if (!id) return NextResponse.json({ error: "No such webhook." }, { status: 404 });
  const { data, error } = await createServiceClient()
    .from("webhook_endpoints")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id)
    .select("id");
  if (error) return NextResponse.json({ error: "Could not remove the webhook." }, { status: 500 });
  if (!data || data.length === 0) return NextResponse.json({ error: "No such webhook." }, { status: 404 });
  return NextResponse.json({ removed: id });
}
