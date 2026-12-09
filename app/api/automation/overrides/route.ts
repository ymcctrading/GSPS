/**
 * GSPS — /api/automation/overrides: the member's own controls over the live
 * options plan's contracts (owner, 2026-12-09, answer 12, scope "Both"):
 * a hard dollar loss cap per contract, and a hold that stops the plan's own
 * exits while that cap stands. Closing a contract is the Live view's close
 * (`/api/portfolio/live/close`). Rules and rows: `lib/brokers/live-overrides.ts`.
 *
 * GET: whether the account qualifies, and each live option contract held with
 * its overrides. POST { symbol, capDollars?, hold? }: writes the change.
 *
 * Who: an account that qualifies (the owner's two accounts, or a member
 * promoted by the school or a proven record). The live options plan trades
 * only the owner's live account in the proving period
 * (`AUTONOMOUS_PROVING_PERIOD`), so a qualified member is told their overrides
 * open with live trading; nothing is written for them. Real money: a POST must
 * carry `confirm: true`, and it may only name a contract the account holds.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { ownerOf } from "@/lib/auth/owner";
import { readLiveAlpacaConnection } from "@/lib/brokers/live-creds";
import { getPositions } from "@/lib/brokers/alpaca";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { overrideRequestError, readLiveOverrides, readQualifies } from "@/lib/brokers/live-overrides";

const Body = z.object({
  symbol: z.string().min(1).max(24),
  capDollars: z.number().finite().min(0).max(100_000).optional(),
  hold: z.boolean().optional(),
  confirm: z.literal(true),
});

const MEMBERS_LATER = "Your overrides open when live trading opens to members. In the proving period the live options plan trades only the owner's account.";

async function context() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: NextResponse.json({ error: "Not signed in" }, { status: 401 }) } as const;
  const isOwner = !!ownerOf(user);
  const service = createServiceClient();
  const qualified = await readQualifies(service, user.id, isOwner);
  return { supabase, service, user, isOwner, qualified } as const;
}

async function heldContracts(supabase: Awaited<ReturnType<typeof createClient>>, userId: string) {
  const conn = await readLiveAlpacaConnection(supabase, userId);
  if (!conn || conn.creds.mode !== "live") return null;
  const positions = (await getPositions(conn.creds)) ?? [];
  return positions
    .filter((p) => parseOccSymbol(p.symbol) && Number(p.qty) > 0)
    .map((p) => ({ symbol: p.symbol.toUpperCase(), qty: Number(p.qty), avgEntry: Number(p.avg_entry_price), current: Number(p.current_price) }));
}

export async function GET() {
  const c = await context();
  if ("error" in c) return c.error;
  if (!c.qualified) return NextResponse.json({ qualified: false, contracts: [] });
  if (!c.isOwner) return NextResponse.json({ qualified: true, contracts: [], note: MEMBERS_LATER });
  const held = await heldContracts(c.supabase, c.user.id).catch(() => null);
  if (!held) return NextResponse.json({ qualified: true, contracts: [], note: "No live account is connected." });
  const ov = await readLiveOverrides(c.service);
  return NextResponse.json(
    { qualified: true, contracts: held.map((h) => ({ ...h, capDollars: ov.get(h.symbol)?.capDollars ?? null, hold: ov.get(h.symbol)?.hold ?? false })) },
    { headers: { "cache-control": "private, no-store" } },
  );
}

export async function POST(req: NextRequest) {
  const c = await context();
  if ("error" in c) return c.error;
  if (!c.qualified) return NextResponse.json({ error: "Overrides open once you graduate from the school or prove a track record." }, { status: 403 });
  if (!c.isOwner) return NextResponse.json({ error: MEMBERS_LATER }, { status: 403 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Confirm the change first. Nothing was changed." }, { status: 400 });
  const symbol = parsed.data.symbol.toUpperCase();
  if (!parseOccSymbol(symbol)) return NextResponse.json({ error: "Not an option contract." }, { status: 400 });

  const held = await heldContracts(c.supabase, c.user.id).catch(() => null);
  if (!held) return NextResponse.json({ error: "No live account is connected." }, { status: 400 });
  if (!held.some((h) => h.symbol === symbol)) return NextResponse.json({ error: "That contract isn't held in your live account." }, { status: 400 });

  const current = (await readLiveOverrides(c.service)).get(symbol);
  const problem = overrideRequestError({ capDollars: parsed.data.capDollars, hold: parsed.data.hold }, current);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const who = c.user.email ?? c.user.id;
  const rows: Record<string, unknown>[] = [];
  // The cap is written first, so a hold never lands without its stop.
  if (parsed.data.capDollars != null) {
    rows.push({ mode: "live", position_id: crypto.randomUUID(), symbol, side: "long", action: "plan_loss_cap", qty: 1, stop_price: parsed.data.capDollars, status: "active", note: `Set by ${who} on the Automation page.` });
  }
  if (parsed.data.hold != null) {
    rows.push({ mode: "live", position_id: crypto.randomUUID(), symbol, side: "long", action: "plan_hold", qty: 1, stop_price: null, status: parsed.data.hold ? "active" : "lifted", note: `Set by ${who} on the Automation page.` });
  }
  for (const row of rows) {
    const { error } = await c.service.from("paper_mirror_events").insert(row);
    if (error) return NextResponse.json({ error: "The change was not saved." }, { status: 500 });
  }
  const after = (await readLiveOverrides(c.service)).get(symbol) ?? { capDollars: null, hold: false };
  return NextResponse.json({ symbol, ...after });
}
