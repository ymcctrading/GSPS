/**
 * GSPS — /api/settings/webhooks (migration 0162)
 *
 * GET: the member's webhook addresses and their last delivery, never the
 * secret. POST { url }: saves an address and returns its signing secret once.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { encryptJson } from "@/lib/crypto";
import { newWebhookSecret } from "@/lib/webhooks/sign";
import { validateWebhookUrl } from "@/lib/webhooks/urlGuard";

/** Most active addresses a member may hold (an engineering figure). */
export const MAX_ACTIVE_WEBHOOKS = 3;

const PostSchema = z.object({ url: z.string().trim().min(1).max(500) });

export const ENDPOINT_COLUMNS = "id, url, active, created_at, last_delivery_at, last_status, consecutive_failures, disabled_reason";

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const { data, error } = await supabase
    .from("webhook_endpoints")
    .select(ENDPOINT_COLUMNS)
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });
  if (error) return NextResponse.json({ error: "Could not read webhooks." }, { status: 500 });
  return NextResponse.json({ webhooks: data ?? [] });
}

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const parsed = PostSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Enter the address to send alerts to." }, { status: 400 });
  const problem = validateWebhookUrl(parsed.data.url);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  const url = new URL(parsed.data.url).toString();

  const service = createServiceClient();
  const { count, error: countError } = await service
    .from("webhook_endpoints")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .eq("active", true);
  if (countError) return NextResponse.json({ error: "Could not save the webhook." }, { status: 500 });
  if ((count ?? 0) >= MAX_ACTIVE_WEBHOOKS) {
    return NextResponse.json({ error: `You can hold up to ${MAX_ACTIVE_WEBHOOKS} webhooks. Remove one first.` }, { status: 409 });
  }

  const secret = newWebhookSecret();
  const { data, error } = await service
    .from("webhook_endpoints")
    .insert({ user_id: user.id, url, secret: encryptJson(secret) })
    .select(ENDPOINT_COLUMNS)
    .single();
  if (error || !data) return NextResponse.json({ error: "Could not save the webhook." }, { status: 500 });
  return NextResponse.json({ secret, webhook: data }, { status: 201 });
}
