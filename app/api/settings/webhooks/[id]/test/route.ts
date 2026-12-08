/**
 * GSPS — POST /api/settings/webhooks/:id/test (migration 0162)
 *
 * Sends one signed sample alert to the member's address now and reports what
 * it answered, so the member can check their receiver before a real alert.
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { decryptJson } from "@/lib/crypto";
import { uuidOrNull } from "@/lib/api/ids";
import { API_VERSION } from "@/lib/api/v1";
import { httpsPost, type WebhookPayload } from "@/lib/webhooks/dispatch";
import { signWebhook } from "@/lib/webhooks/sign";

export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const id = uuidOrNull((await ctx.params).id);
  if (!id) return NextResponse.json({ error: "No such webhook." }, { status: 404 });
  const { data } = await createServiceClient()
    .from("webhook_endpoints")
    .select("id, url, secret")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  const ep = data as { id: string; url: string; secret: string } | null;
  if (!ep) return NextResponse.json({ error: "No such webhook." }, { status: 404 });

  let secret: string;
  try {
    secret = decryptJson<string>(ep.secret);
  } catch {
    return NextResponse.json({ error: "This webhook's secret can't be read. Remove it and add it again." }, { status: 500 });
  }
  const now = new Date();
  const payload: WebhookPayload = {
    id: `test-${now.getTime()}`,
    type: "alert",
    apiVersion: API_VERSION,
    alert: {
      id: `test-${now.getTime()}`,
      symbol: "TEST",
      kind: "Test",
      title: "Test alert",
      body: "This is a test from your GSPS webhook settings.",
      createdAt: now.toISOString(),
    },
  };
  const body = JSON.stringify(payload);
  const ts = Math.floor(now.getTime() / 1000);
  const result = await httpsPost(
    ep.url,
    {
      "content-type": "application/json",
      "user-agent": "GSPS-Webhooks/1",
      "x-gsps-delivery": payload.id,
      "x-gsps-timestamp": String(ts),
      "x-gsps-signature": signWebhook(secret, ts, body),
    },
    body,
  );
  const ok = result.status !== null && result.status >= 200 && result.status < 300;
  return NextResponse.json({ ok, status: result.status, error: result.error });
}
