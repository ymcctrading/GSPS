/**
 * GSPS — /api/portfolio/live/close
 * POST { symbol }: close one position of the signed-in member's own live
 * Alpaca account (for the owner's second account, the shared owner account)
 * at market. Real money, so the body must carry
 * `confirm: true` (the Live view sends it only after its confirm step), and it
 * is refused while the kill switch is on only for new entries, never for a close.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { readLiveAlpacaConnection } from "@/lib/brokers/live-creds";
import { cancelOrder, closePosition, getOrders, getPositions, placeExitOrder, type AlpacaOrder } from "@/lib/brokers/alpaca";
import { closeLivePosition } from "@/lib/portfolio/live-close";
import { ledgerWriter } from "@/lib/supabase/ledger";

const Body = z.object({ symbol: z.string().min(1).max(24), confirm: z.literal(true) });

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Confirm the close first. Nothing was closed." }, { status: 400 });

  const conn = await readLiveAlpacaConnection(supabase, user.id);
  if (!conn || conn.creds.mode !== "live") {
    return NextResponse.json({ error: "No live account is connected." }, { status: 400 });
  }
  const creds = conn.creds;

  const result = await closeLivePosition(
    {
      positions: async () => ((await getPositions(creds)) ?? []) as { symbol: string; side?: string; qty: string }[],
      openOrders: async () => ((await getOrders(creds, "open")) ?? []) as AlpacaOrder[],
      cancel: (id) => cancelOrder(creds, id),
      close: (symbol) => closePosition(creds, symbol),
      restoreStop: (o) => placeExitOrder(creds, { symbol: o.symbol, side: o.side, qty: o.qty, stopLoss: o.stopLoss }),
    },
    parsed.data.symbol,
  );
  if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
  // The closed position's working exit plan has nothing left to manage;
  // retire it so the exit manager doesn't place a stop on shares no longer held.
  const now = new Date().toISOString();
  const { error: retireError } = await ledgerWriter(supabase)
    .from("protocol_exits")
    .update({ status: "closed", closed_at: now, updated_at: now })
    .eq("user_id", user.id)
    .eq("mode", "live")
    .eq("symbol", result.symbol)
    .eq("status", "working");
  if (retireError) console.error(`portfolio/live/close: exit plan for ${result.symbol} not retired — ${retireError.message}`);
  return NextResponse.json(result);
}
