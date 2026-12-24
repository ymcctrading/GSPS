/**
 * The four tier paper accounts' own figures (owner, 2026-12-23): starting
 * capital "Novice $2,500 Pro: $5,000 Expert: $25,000 Wall St: $100,000", and a
 * 2% daily loss limit ("yes and yes"). The floor, 80% of the start, is an
 * engineering choice he left to GSPS ("you can create your own dollar floor").
 * `gsps_ops.tier_paper_figures` (migration 0174) holds the same table.
 */
import type { PlatformTier } from "@/lib/tiers";

export interface TierPaperFigures {
  startingCash: number;
  floor: number;
  /** Losses-to-floor is counted at this risk a trade: fixed dollars, or a share of equity. */
  risk: { dollars: number } | { pct: number };
}

export const TIER_PAPER_FIGURES: Record<PlatformTier, TierPaperFigures> = {
  PRACTICE: { startingCash: 2_500, floor: 2_000, risk: { dollars: 25 } },
  STANDARD: { startingCash: 5_000, floor: 4_000, risk: { dollars: 50 } },
  INVESTOR_MODE: { startingCash: 25_000, floor: 20_000, risk: { pct: 0.01 } },
  SYSTEM_MASTERY: { startingCash: 100_000, floor: 80_000, risk: { pct: 0.01 } },
};
