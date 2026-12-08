/**
 * GSPS — DELETE /api/settings/api-tokens/:id (migration 0162)
 *
 * Revokes one of the member's tokens. The row stays (revoked_at set), so the
 * list still shows what the token was and when it was last used.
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
  if (!id) return NextResponse.json({ error: "No such token." }, { status: 404 });
  const { data, error } = await createServiceClient()
    .from("api_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", user.id)
    .is("revoked_at", null)
    .select("id");
  if (error) return NextResponse.json({ error: "Could not revoke the token." }, { status: 500 });
  if (!data || data.length === 0) return NextResponse.json({ error: "No such token." }, { status: 404 });
  return NextResponse.json({ revoked: id });
}
