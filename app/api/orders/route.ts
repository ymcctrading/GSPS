/**
 * GSPS — /api/orders
 * POST: place an order (paper by default; live requires a connected live broker).
 * GET:  list the user's orders (mirrored in Supabase).
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import {
  assetClassOf,
  evaluateRestingOrders,
  listOpenPositions,
  quotePrice,
} from "@/lib/brokers/simulator";
import { evaluateTargets } from "@/lib/trade/targets";
import { manageSimulatedExits } from "@/lib/trade/exit-manager-sim";
import { OrderSchema, placeSimulatedOrder } from "@/lib/trade/place-order";
import { agedOffOrderIds } from "@/lib/portfolio/prune";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { syncLiveAccount } from "@/lib/trade/live-sync";
import { canStand, isAwaitingConfirmation, saveStandingOrder, standingSetMessage } from "@/lib/trade/standing-orders";

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in", code: "not_signed_in" }, { status: 401 });
  }

  const parsed = OrderSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid order", code: "invalid_order" }, { status: 400 });
  }

  // Everything that actually happens to the money lives in
  // lib/trade/place-order.ts, so Guided Decision Mode submits through the same
  // path this ticket does rather than through a copy of it.
  // A ticket never carries an automated plan: only the auto-trader's orders do.
  const ticket = { ...parsed.data, sourcePlanId: undefined };
  const placed = await placeSimulatedOrder(supabase, user.id, ticket);
  // An entry that hasn't confirmed yet is held as a standing order and sent
  // once a bar confirms it (owner, 2026-12-23; lib/trade/standing-orders.ts),
  // instead of leaving the person with nothing placed. Paper only; written
  // with the service role, only after this refusal (members can't insert rows).
  if (isAwaitingConfirmation(placed) && canStand(ticket)) {
    const saved = await saveStandingOrder(createServiceClient(), user.id, ticket, {
      note: typeof placed.body.error === "string" ? placed.body.error : undefined,
    });
    if ("row" in saved && saved.existing) {
      // One standing order per stock and side: this one is not kept.
      return NextResponse.json(
        {
          error: `You already have a standing order for ${saved.row.symbol} waiting, so this one wasn't saved. Cancel that one in Portfolio to set a new one.`,
          code: "standing_order_exists",
        },
        { status: 409 },
      );
    }
    if ("row" in saved) {
      return NextResponse.json(
        {
          standing: { id: saved.row.id, existing: false, expiresAt: saved.row.expires_at },
          message: standingSetMessage(saved.row),
        },
        { status: 202 },
      );
    }
    console.error(`[orders] standing order not saved for ${user.id}: ${saved.error}`);
  }
  return NextResponse.json(placed.body, { status: placed.status });
}


/**
 * List the user's orders, with resting simulated limit orders evaluated
 * against live prices and the staged protocol exits advanced.
 *
 * Paper trading has no external broker to reconcile against — this app's own
 * `orders`/`positions` tables are the only ledger there is (see
 * lib/brokers/simulator.ts), so what used to be a broker-sync pass is now
 * just "did any resting order cross its price" and "did any exit plan's
 * levels get touched", both evaluated directly against the live feed.
 */
export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }

  // Fill whatever resting limit orders the market has now reached, before
  // reading the ledger back — otherwise the response is a snapshot taken one
  // moment before the rows in it became true. Also cancels entries the market
  // has invalidated (stop hit before the entry ever filled) — see
  // lib/trade/invalidate-pending.ts.
  const restingFill = await evaluateRestingOrders(supabase, user.id, user.email).catch(
    (err): { filled: number; invalidated: number; error: string | null } => ({
      filled: 0,
      invalidated: 0,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  if (restingFill.error) console.error(`orders: resting-order evaluation — ${restingFill.error}`);

  // Advancing the staged exits here is what makes the trailing stop and the
  // master-target reversal real: both depend on where price has *been*, so
  // they can only move forward when something samples the market. The
  // Portfolio page polls this endpoint, which is where the sampling happens.
  const exits = await manageSimulatedExits(supabase, user.id).catch(
    (err): { managed: number; filled: number; closed: number; notes: string[]; error: string | null } => ({
      managed: 0,
      filled: 0,
      closed: 0,
      notes: [],
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  if (exits.error) console.error(`orders: exit management — ${exits.error}`);

  // The real-broker counterpart to the two passes above: advances live
  // protocol exits, reconciles live positions and order statuses into this
  // app's own ledger, and settles any pending live trade logs. A no-op for
  // the common case (no live connection) — see lib/trade/live-sync.ts.
  const liveSync = await syncLiveAccount(supabase, user.id).catch(
    (err): Awaited<ReturnType<typeof syncLiveAccount>> => ({
      connected: true,
      exits: null,
      reconcile: null,
      settlement: null,
      orderSync: null,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  if (liveSync.error) console.error(`orders: live account sync — ${liveSync.error}`);

  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  let orders = (data ?? []) as Record<string, unknown>[];

  // A closed order — filled and no longer held, or ended without filling —
  // leaves the tab 3 hours after the close that followed it. The row is kept:
  // it is the trade's record (lib/portfolio/prune.ts).
  const heldSymbols = new Set((await listOpenPositions(supabase, user.id)).map((p) => p.symbol.toUpperCase()));
  const agedOff = agedOffOrderIds(
    orders as { id: unknown; symbol: unknown; status: unknown; updated_at: unknown }[],
    heldSymbols,
  );
  if (agedOff.size > 0) orders = orders.filter((o) => !agedOff.has(String(o.id)));

  // One quote per unique equity/crypto symbol on the page — bounded to what's
  // actually shown, not a market-wide call. Options have no live per-contract
  // feed (see lib/brokers/simulator.ts), so they carry no live mark here.
  const symbols = [...new Set(orders.map((o) => String(o.symbol).toUpperCase()))].filter((s) => !parseOccSymbol(s));
  const quoteEntries = await Promise.all(
    symbols.map(async (s) => [s, await quotePrice(s, assetClassOf(s))] as const),
  );
  const quotes = new Map(quoteEntries);

  const enriched = orders.map((o) => {
    const currentPrice = quotes.get(String(o.symbol).toUpperCase()) ?? null;
    const side = o.side === "sell" ? "sell" : "buy";
    const levels = {
      tp1: numOrNull(o.take_profit),
      mp: numOrNull(o.master_profit),
      sl: numOrNull(o.stop_price),
    };
    // The rules version names a rule in the method's words; it stays on the
    // server (AGENTS.md, "Confidential sources").
    const { strategy_version: _version, ...row } = o;
    void _version;
    return {
      ...row,
      currentPrice,
      // Not modeled: an accurate day P/L needs the symbol's previous session
      // close, which isn't fetched here.
      dayPl: null,
      dayPlPct: null,
      targets: evaluateTargets(side, levels, currentPrice, {
        tp1At: o.tp1_hit_at as string | null,
        mpAt: o.mp_hit_at as string | null,
        slAt: o.sl_hit_at as string | null,
      }),
    };
  });

  return NextResponse.json({
    orders: enriched,
    sync: {
      syncedAt: new Date().toISOString(),
      syncError: restingFill.error,
      reconciled: restingFill.filled,
      invalidated: restingFill.invalidated,
      orphaned: 0,
      source: "simulated-paper",
    },
    // What the staged exits did on this pass. Reported rather than silent: a
    // stop that moved is a change to the user's risk, and one that couldn't
    // be moved is something they need to know about while they can still act.
    exits: {
      managed: exits.managed,
      attached: exits.filled,
      adjusted: 0,
      closed: exits.closed,
      notes: exits.notes,
      error: exits.error,
    },
    // Separate from `sync`/`exits` above deliberately — those are the paper
    // ledger's own pass, this is the real-broker one, and conflating a
    // simulated fill count with a live one would misreport what actually
    // happened to real money.
    liveSync,
  });
}

function numOrNull(v: unknown): number | null {
  const n = Number(v);
  return v == null || Number.isNaN(n) ? null : n;
}

