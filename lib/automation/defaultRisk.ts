import type { SupabaseClient } from "@supabase/supabase-js";
import { getOrCreateAccount, listOpenPositions } from "@/lib/brokers/simulator";
import { paperEquity } from "@/lib/portfolio/paper-equity";
import { readWinningRun } from "@/lib/risk/dynamic-risk";
import { readProfitCeiling } from "@/lib/risk/profitPeak";
import { DEFAULT_TIER_RISK_PCT, readFixedTierRisk, tierRiskBudget } from "@/lib/risk/tierRisk";
import { paperTradingUnit } from "@/lib/trade/resting-entry-guard";

/**
 * What the automation form offers for one paper trade: the tier's default risk
 * (`lib/risk/tierRisk.ts`), to the cent. It offered $500 to every account until
 * 2026-12-23. Null when it comes to nothing, so the field starts empty.
 */
export async function readDefaultTradeRiskUsd(supabase: SupabaseClient, userId: string): Promise<number | null> {
  const [account, open, run] = await Promise.all([
    getOrCreateAccount(supabase, userId),
    listOpenPositions(supabase, userId),
    readWinningRun(supabase, userId),
  ]);
  const equity = Math.max(
    paperEquity(account.cash, open.map((p) => ({ side: p.side, qty: p.qty, price: p.avg_entry_price }))),
    0,
  );
  const [fixedRiskUsd, profitCeiling] = await Promise.all([
    readFixedTierRisk(supabase, userId, "paper", equity),
    readProfitCeiling(supabase, userId, "paper", equity),
  ]);
  const budget = tierRiskBudget({ fixedRiskUsd, capital: paperTradingUnit(equity, run), pct: DEFAULT_TIER_RISK_PCT, profitCeiling });
  return budget >= 0.01 ? Math.floor(budget * 100 + 1e-6) / 100 : null;
}
