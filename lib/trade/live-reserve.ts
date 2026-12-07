/**
 * The live account keeps a floor of cash (owner, 2026-12-07: the live $50 must
 * never be spent below $18). A new live buy is refused when its cost, with the
 * cash already promised to resting buys and a slippage allowance on a market
 * order, would leave less than the floor. Pure; `placeLiveChecked` calls it.
 */

import { LIVE_ACCOUNT_RESERVE } from "@/lib/brokers/live-options";

/** The same 2% a mirrored live order is allowed to slip (`LIVE_MAX_SLIPPAGE`). */
export const LIVE_MARKET_SLIPPAGE = 0.02;

export interface LiveReserveInput {
  cash: number | null;
  /** Cash already promised to resting live buys (qty x price). */
  workingBuyUsd: number;
  referencePrice: number;
  qty: number;
  /** A market order may fill above the reference price. */
  atMarket: boolean;
}

/** An error sentence when the buy would breach the floor, else null. Unreadable cash fails closed. */
export function liveReserveRefusal(i: LiveReserveInput): string | null {
  if (i.cash == null || !Number.isFinite(i.cash)) {
    return "The live account's cash couldn't be read, so the order wasn't checked against the $18 the account keeps. Nothing was placed.";
  }
  const cost = i.referencePrice * i.qty * (i.atMarket ? 1 + LIVE_MARKET_SLIPPAGE : 1);
  const left = i.cash - i.workingBuyUsd - cost;
  if (left >= LIVE_ACCOUNT_RESERVE) return null;
  const room = Math.max(0, i.cash - i.workingBuyUsd - LIVE_ACCOUNT_RESERVE);
  return `This buy would cost about $${cost.toFixed(2)} and leave the live account under the $${LIVE_ACCOUNT_RESERVE} it keeps (cash $${i.cash.toFixed(2)}, $${i.workingBuyUsd.toFixed(2)} already promised to resting buys). You can spend about $${room.toFixed(2)} on a new trade. Nothing was placed.`;
}
