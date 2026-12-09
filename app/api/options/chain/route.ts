/**
 * GSPS — /api/options/chain?symbol=TSM[&price=417.94]
 * Returns near-the-money option contracts for an underlying, grouped by
 * expiration, so the order ticket can offer a Call/Put + strike + expiry picker.
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { envCreds, listOptionContracts, type OptionContract } from "@/lib/brokers/alpaca";
import { fetchLatestPrice, isCryptoSymbol } from "@/lib/data/alpaca";
import {
  expirationHorizonEnd,
  expirationHorizonMonths,
  toDateInput,
} from "@/lib/options/contracts";
import { gannOptionExpiration } from "@/lib/options/gannOptionPlan";
import { getUserEntitlementPolicy } from "@/lib/entitlements/policy";
import { optionTermHold } from "@/lib/options/tierMode";
import { isOwnerUserId } from "@/lib/auth/owner-id";

interface StrikeRow {
  strike: number;
  call?: string; // OCC symbol
  put?: string;
}
interface ExpiryGroup {
  expiration: string;
  strikes: StrikeRow[];
  /**
   * False when the member's tier may not open a contract on this expiration
   * in the paper book (`optionsPlanMode`, lib/options/tierMode.ts); the
   * ticket greys it out with `heldReason`. The order route holds it either way.
   */
  open?: boolean;
  heldReason?: string;
}

// Enough to reach Gann's 30-day term on a daily-expiry name (SPY lists one a
// trading day), where the first 8 never did.
const MAX_EXPIRATIONS = 40;

export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const symbol = searchParams.get("symbol");
  if (!symbol) {
    return NextResponse.json({ error: "Missing 'symbol'" }, { status: 400 });
  }
  if (isCryptoSymbol(symbol)) {
    return NextResponse.json({ error: "Options are only available on US equities." }, { status: 400 });
  }

  const creds = envCreds("paper");
  if (!creds) {
    return NextResponse.json(
      { error: "Options trading is not configured (missing Alpaca API keys)." },
      { status: 503 },
    );
  }

  try {
    let price = Number(searchParams.get("price"));
    if (!price || Number.isNaN(price)) {
      price = await fetchLatestPrice(symbol, "us_equity").catch(() => 0);
    }

    // 12-month horizon on daily-expiry underlyings, 24 on everything else.
    const maxDate = toDateInput(expirationHorizonEnd(symbol));
    const contracts = await listOptionContracts(creds, {
      underlying: symbol,
      price: price || undefined,
      pct: price ? 0.2 : undefined,
      expirationBefore: maxDate,
    });

    const [policy, owner] = await Promise.all([getUserEntitlementPolicy(supabase, user.id), isOwnerUserId(user.id)]);
    const now = Date.now();
    const expirations = groupByExpiration(contracts)
      .slice(0, MAX_EXPIRATIONS)
      .map((g) => {
        const hold = optionTermHold({ mode: policy.optionsPlanMode, account: "paper", expiration: g.expiration, now, owner });
        return hold ? { ...g, open: false, heldReason: hold.message.replace(/ Nothing was placed\.$/, "") } : { ...g, open: true };
      });

    return NextResponse.json({
      underlying: symbol.toUpperCase(),
      price: price || null,
      expirations,
      // Gann's term: the nearest listed expiration at least 30 days out (ref:
      // SRC-001 Ch. 19A, "buying PUTS and CALLS good 30 days"). Chosen here so
      // the rule's module stays out of the browser bundle.
      defaultExpiration: gannOptionExpiration(expirations.map((e) => e.expiration)),
      horizon: { months: expirationHorizonMonths(symbol), maxDate },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 502 },
    );
  }
}

function groupByExpiration(contracts: OptionContract[]): ExpiryGroup[] {
  const byDate = new Map<string, Map<number, StrikeRow>>();
  for (const c of contracts) {
    const strike = Number(c.strike_price);
    if (!byDate.has(c.expiration_date)) byDate.set(c.expiration_date, new Map());
    const strikes = byDate.get(c.expiration_date)!;
    const row = strikes.get(strike) ?? { strike };
    if (c.type === "call") row.call = c.symbol;
    else row.put = c.symbol;
    strikes.set(strike, row);
  }

  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([expiration, strikeMap]) => ({
      expiration,
      strikes: [...strikeMap.values()].sort((a, b) => a.strike - b.strike),
    }));
}
