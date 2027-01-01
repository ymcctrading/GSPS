/**
 * Blended position tracking — groups a broker's flat position list (one row
 * per symbol, options included with their own OCC symbol) into one container
 * per underlying ticker, with a separate leg for the shares and for each
 * option contract.
 *
 * Alpaca already tracks P/L correctly per leg (shares and each option contract
 * are independent positions to the broker), so this module doesn't recompute
 * P/L — it classifies and regroups what the broker returned. Greeks are the one
 * thing the broker doesn't provide; those are modeled here from the position's
 * own premium (see `lib/options/greeks.ts`) and clearly flagged as such.
 */

import { parseOccSymbol } from "./occ";
import { optionSellBy } from "@/lib/options/sellBy";
import { modelGreeksFromPremium, type Greeks } from "@/lib/options/greeks";
import type { OpenedAt } from "./opened-at";
import type { LevelSource } from "@/lib/trade/level-source";

export type AssetType = "EQUITY" | "OPTION";

/**
 * When a leg was first opened, and whether that answer is trustworthy.
 *
 * Present on every leg so the UI never has to decide between a date and a
 * placeholder — `openedAt: null` with a reason is the explicit "we don't know"
 * that renders as "Unavailable — historical fill data missing".
 */
export type LegOpenedAt = OpenedAt;

/** "We weren't asked to derive it", the default when no resolver is supplied. */
const UNRESOLVED: LegOpenedAt = { openedAt: null, reason: "no-executions" };

export interface RawPosition {
  symbol: string;
  qty: number;
  side: string;
  avgEntry: number;
  currentPrice: number;
  marketValue: number;
  unrealizedPl: number;
  unrealizedPlPct: number;
  todayPlPct: number;
  /** Alpaca's own classification when available ('us_equity' | 'us_option'). */
  assetClassHint?: string;
  /**
   * Conditional-order levels currently attached to this position, mirrored
   * from `positions.stop_loss`/`take_profit`/`master_profit` — null when
   * nothing has been attached. See lib/trade/attach-protocol-exit.ts.
   */
  stopLoss?: number | null;
  takeProfit?: number | null;
  masterProfit?: number | null;
  /** Which levels the trade was placed on (`lib/trade/level-source.ts`), when known. */
  levelSource?: LevelSource | null;
  /**
   * Paper (the default, omitted by most callers) or a connected live broker
   * account. Threaded through to each leg so the UI can flag a live leg the
   * same way `components/portfolio/order-rows.tsx`'s `LiveBadge` already
   * flags a live order — real money is at stake, and live/paper legs render
   * in the same grid.
   */
  mode?: "paper" | "live";
}

export interface EquityLeg {
  assetType: "EQUITY";
  symbol: string;
  avgFillPrice: number;
  totalShares: number;
  currentPrice: number;
  marketValue: number;
  equityPl: number;
  equityPlPct: number;
  todayPlPct: number;
  /** First fill of the current open run. See lib/portfolio/opened-at.ts. */
  opened: LegOpenedAt;
  /** Conditional-order levels currently attached, or null if unprotected. */
  stopLoss: number | null;
  takeProfit: number | null;
  masterProfit: number | null;
  /** See RawPosition.levelSource; null when not known. */
  levelSource: LevelSource | null;
  /** See RawPosition.mode. */
  mode: "paper" | "live";
}

export interface OptionLeg {
  assetType: "OPTION";
  /** OCC contract symbol — what a close order targets. */
  symbol: string;
  underlying: string;
  strike: number;
  expiration: string;
  /** The day a bought contract is sold at the latest (`optionSellBy`); null on a written one, or from its expiration day. */
  sellBy: string | null;
  type: "call" | "put";
  qty: number;
  side: string;
  premium: number; // avg fill, per share
  currentPremium: number; // per share
  marketValue: number;
  optionPl: number;
  optionPlPct: number;
  todayPlPct: number;
  greeks: Greeks;
  /** IV backed out of the position's own current premium, not a market quote. */
  impliedVol: number;
  greeksModeled: true;
  /**
   * False when no underlying spot was available, so `greeks` is a zero-filled
   * placeholder rather than a model output. The UI must not present those
   * numbers as if they were computed.
   */
  greeksAvailable: boolean;
  /** First fill of the current open run. See lib/portfolio/opened-at.ts. */
  opened: LegOpenedAt;
  /** See RawPosition.mode. */
  mode: "paper" | "live";
}

export interface BlendedPosition {
  underlying: string;
  equity: EquityLeg | null;
  options: OptionLeg[];
  /** Sum of every leg's market value — what the parent container header shows. */
  totalMarketValue: number;
  totalPl: number;
}

function classify(p: RawPosition): AssetType {
  if (p.assetClassHint === "us_option") return "OPTION";
  if (p.assetClassHint === "us_equity") return "EQUITY";
  // No broker hint (or an unfamiliar value) — fall back to symbol shape.
  return parseOccSymbol(p.symbol) ? "OPTION" : "EQUITY";
}

/**
 * Build blended per-underlying containers from a broker's flat position list.
 * `spotFor` resolves an underlying's current price for legs that need it to
 * model greeks (the equity leg's own price when held, otherwise a live quote
 * the caller fetched separately) — greeks are omitted, not guessed, when no
 * spot is available.
 */
export function buildBlendedPositions(
  positions: RawPosition[],
  spotFor: (underlying: string) => number | null,
  openedAtFor?: (symbol: string) => LegOpenedAt | undefined,
): BlendedPosition[] {
  const groups = new Map<string, BlendedPosition>();
  const openedFor = (symbol: string): LegOpenedAt =>
    openedAtFor?.(symbol.toUpperCase()) ?? UNRESOLVED;

  // Grouped per account as well as per underlying: a paper and a live
  // position in the same name are two holdings, and keyed by the name alone
  // the second one's equity leg overwrote the first (review finding R-012).
  const getGroup = (underlying: string, mode: "paper" | "live"): BlendedPosition => {
    const key = `${mode}:${underlying}`;
    let g = groups.get(key);
    if (!g) {
      g = { underlying, equity: null, options: [], totalMarketValue: 0, totalPl: 0 };
      groups.set(key, g);
    }
    return g;
  };

  for (const p of positions) {
    const assetType = classify(p);

    if (assetType === "EQUITY") {
      const g = getGroup(p.symbol.toUpperCase(), p.mode ?? "paper");
      g.equity = {
        assetType: "EQUITY",
        symbol: p.symbol.toUpperCase(),
        avgFillPrice: p.avgEntry,
        totalShares: p.qty,
        currentPrice: p.currentPrice,
        marketValue: p.marketValue,
        equityPl: p.unrealizedPl,
        equityPlPct: p.unrealizedPlPct,
        todayPlPct: p.todayPlPct,
        opened: openedFor(p.symbol),
        stopLoss: p.stopLoss ?? null,
        takeProfit: p.takeProfit ?? null,
        masterProfit: p.masterProfit ?? null,
        levelSource: p.levelSource ?? null,
        mode: p.mode ?? "paper",
      };
      continue;
    }

    const parsed = parseOccSymbol(p.symbol);
    if (!parsed) continue; // unrecognized option symbol shape — skip rather than misclassify
    const g = getGroup(parsed.underlying, p.mode ?? "paper");

    const spot = spotFor(parsed.underlying);
    // Without a spot price, or a premium no volatility reprices, there is no
    // model answer: the zeros stay zeros, and `greeksAvailable` is what stops
    // the UI from rendering them as though a delta of 0.00 were computed.
    // Same function as the options chain (`modelGreeksFromPremium`), so a
    // contract's delta reads the same in the chain and in Open Positions.
    const modelled =
      spot != null ? modelGreeksFromPremium(parsed.type, spot, parsed.strike, parsed.expiration, p.currentPrice) : null;
    const greeksAvailable = modelled?.source === "model";
    const greeks: Greeks = modelled?.greeks ?? { delta: 0, gamma: 0, theta: 0, vega: 0 };
    const iv = modelled?.iv ?? 0;

    g.options.push({
      assetType: "OPTION",
      symbol: p.symbol.toUpperCase(),
      underlying: parsed.underlying,
      strike: parsed.strike,
      expiration: parsed.expiration,
      sellBy: p.side === "long" ? optionSellBy(p.symbol) : null,
      type: parsed.type,
      qty: p.qty,
      side: p.side,
      premium: p.avgEntry,
      currentPremium: p.currentPrice,
      marketValue: p.marketValue,
      optionPl: p.unrealizedPl,
      optionPlPct: p.unrealizedPlPct,
      todayPlPct: p.todayPlPct,
      greeks,
      impliedVol: iv,
      greeksModeled: true,
      greeksAvailable,
      opened: openedFor(p.symbol),
      mode: p.mode ?? "paper",
    });
  }

  for (const g of groups.values()) {
    const legs = [g.equity, ...g.options].filter((x): x is EquityLeg | OptionLeg => x != null);
    g.totalMarketValue = legs.reduce((s, l) => s + l.marketValue, 0);
    g.totalPl = legs.reduce((s, l) => s + (l.assetType === "EQUITY" ? l.equityPl : l.optionPl), 0);
    g.options.sort((a, b) => a.expiration.localeCompare(b.expiration) || a.strike - b.strike);
  }

  const modeOf = (g: BlendedPosition) => (g.equity ?? g.options[0])?.mode ?? "paper";
  return [...groups.values()].sort(
    (a, b) => a.underlying.localeCompare(b.underlying) || modeOf(a).localeCompare(modeOf(b)),
  );
}
