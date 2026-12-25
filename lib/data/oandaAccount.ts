/**
 * What the owner's practice account holds, to size a currency plan by. Reads
 * only; nothing here can place an order. Private to the owner, as the prices
 * are (`lib/__tests__/forex-private.test.ts`).
 */

import { fetchWithRetry } from "@/lib/data/http";
import { normalizeOandaSymbol, OANDA_BASE, oandaHeaders } from "@/lib/data/oanda";

export interface OandaAccount {
  equity: number;
  marginAvailable: number;
  /** The broker's margin rate by pair ("EUR/USD"). */
  marginRates: Record<string, number>;
}

async function read<T>(path: string): Promise<T> {
  const res = await fetchWithRetry(new URL(`${OANDA_BASE}${path}`), { headers: oandaHeaders(), cache: "no-store" }, { provider: "OANDA", ratePerMinute: 600 });
  return (await res.json()) as T;
}

/** The first account the key opens, or null when it can't be read or isn't held in dollars. */
export async function readOandaAccount(symbols: readonly string[]): Promise<OandaAccount | null> {
  try {
    const { accounts } = await read<{ accounts?: { id: string }[] }>("/accounts");
    const id = accounts?.[0]?.id;
    if (!id) return null;
    const names = symbols.map(normalizeOandaSymbol).join(",");
    const [{ account }, { instruments }] = await Promise.all([
      read<{ account?: { currency?: string; NAV?: string; marginAvailable?: string } }>(`/accounts/${encodeURIComponent(id)}/summary`),
      read<{ instruments?: { name: string; marginRate?: string }[] }>(`/accounts/${encodeURIComponent(id)}/instruments?instruments=${names}`),
    ]);
    const equity = Number(account?.NAV);
    const marginAvailable = Number(account?.marginAvailable);
    // The size is worked out in dollars; another currency would be read as dollars.
    if (account?.currency !== "USD" || !(equity > 0) || !Number.isFinite(marginAvailable)) return null;
    const marginRates: Record<string, number> = {};
    for (const i of instruments ?? []) marginRates[i.name.replace("_", "/")] = Number(i.marginRate);
    return { equity, marginAvailable, marginRates };
  } catch {
    return null;
  }
}
