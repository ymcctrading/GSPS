/**
 * GSPS — /api/settings/api-tokens (migration 0162)
 *
 * GET: the member's tokens (name, id, created, last used, revoked), never a
 * secret. POST { name }: makes a token and returns it once, in full.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { MAX_ACTIVE_TOKENS, generateToken } from "@/lib/api/tokens";

const PostSchema = z.object({ name: z.string().trim().min(1).max(60) });

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const { data, error } = await supabase
    .from("api_tokens")
    .select("id, name, token_id, created_at, last_used_at, revoked_at")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });
  if (error) return NextResponse.json({ error: "Could not read tokens." }, { status: 500 });
  return NextResponse.json({ tokens: data ?? [] });
}

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = PostSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Give the token a name (up to 60 characters)." }, { status: 400 });

  const service = createServiceClient();
  const { count, error: countError } = await service
    .from("api_tokens")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .is("revoked_at", null);
  if (countError) return NextResponse.json({ error: "Could not make a token." }, { status: 500 });
  if ((count ?? 0) >= MAX_ACTIVE_TOKENS) {
    return NextResponse.json({ error: `You can hold up to ${MAX_ACTIVE_TOKENS} tokens. Revoke one first.` }, { status: 409 });
  }

  const t = generateToken();
  const { data, error } = await service
    .from("api_tokens")
    .insert({ user_id: user.id, name: parsed.data.name, token_id: t.tokenId, token_hash: t.tokenHash })
    .select("id, name, token_id, created_at")
    .single();
  if (error || !data) return NextResponse.json({ error: "Could not make a token." }, { status: 500 });
  return NextResponse.json({ token: t.token, record: data }, { status: 201 });
}
