/**
 * The contract for one of the owner's one-tap test trades
 * (`owner-test-trades.ts`): the right type, 7 to 45 days out, open interest of
 * 100 or more, a spread within 20% of the ask, the strike nearest the setup's
 * TP1 where it lies on the trade's side, affordable at `budget`. The automated
 * traders choose by the approved option rules instead (`lib/options/optionEntry.ts`).
 */

import { envCreds, listOptionContracts } from "@/lib/brokers/alpaca";
import { fetchOptionSnapshots } from "@/lib/data/alpaca";
import { chooseLiveContract, type ChainSnapshot, type LiveContractPick } from "@/lib/brokers/live-options";

/** Engineering choices, for a test trade only. */
const TEST_PICK = { minDays: 7, maxDays: 45, maxSpreadFrac: 0.2, minOpenInterest: 100 } as const;

export interface PickedContract {
  pick: LiveContractPick;
  delta: number | null;
}

export async function pickOptionContract(q: {
  underlying: string;
  type: "call" | "put";
  price: number;
  tp1: number | null;
  budget: number;
  now?: Date;
}): Promise<PickedContract | { reason: string }> {
  const creds = envCreds("paper");
  if (!creds) return { reason: "Options need the paper broker keys, which are not set here." };
  const now = q.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const last = new Date(now.getTime() + TEST_PICK.maxDays * 86_400_000).toISOString().slice(0, 10);
  let contracts;
  try {
    contracts = await listOptionContracts(creds, { underlying: q.underlying, price: q.price, pct: 0.15, type: q.type, expirationBefore: last });
  } catch (e) {
    return { reason: e instanceof Error ? e.message : String(e) };
  }
  const symbols = contracts.map((c) => c.symbol).slice(0, 300);
  if (symbols.length === 0) return { reason: `no listed ${q.type}s near the price` };
  const snaps: Record<string, ChainSnapshot> = {};
  for (let i = 0; i < symbols.length; i += 100) Object.assign(snaps, await fetchOptionSnapshots({ symbols: symbols.slice(i, i + 100) }));
  const openInterest = new Map<string, number>();
  for (const c of contracts) {
    const n = Number(c.open_interest);
    if (Number.isFinite(n)) openInterest.set(c.symbol.toUpperCase(), n);
  }
  const pick = chooseLiveContract(snaps, {
    underlying: q.underlying,
    type: q.type,
    underlyingPrice: q.price,
    budget: q.budget,
    today,
    ...TEST_PICK,
    openInterest,
    strikeTarget: q.tp1,
  });
  if ("reason" in pick) return pick;
  return { pick, delta: snaps[pick.symbol]?.greeks?.delta ?? null };
}
