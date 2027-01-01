/**
 * What a live option position is, in plain terms, for the Live positions
 * table (owner, 2026-12-09: the table showed only the raw contract code, so
 * the stock, call or put, strike, expiry and Greeks could not be read).
 *
 * Pure: the snapshot, the stock price and the plan's stop are passed in. The
 * Greeks are the feed's own when it sends a full set, else modelled from the
 * contract's premium (`contractFromSnapshot`), the same numbers every other
 * surface reads. A figure that can't be known is null, never 0.
 */

import { optionSellBy } from "@/lib/options/sellBy";
import { contractFromSnapshot, type RawOptionSnapshot } from "@/lib/options/liveChain";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { longDate } from "@/lib/portfolio/long-date";

export interface LiveOptionInfo {
  underlying: string;
  kind: "call" | "put";
  strike: number;
  /** YYYY-MM-DD. */
  expiration: string;
  /** The day it is sold at the latest (`optionSellBy`); null from its expiration day. */
  sellBy: string | null;
  /** "MSTR $35 Put, expires Dec 18, 2026". */
  label: string;
  /** The stock's price now, when read. */
  stockPrice: number | null;
  greeks: { delta: number | null; gamma: number | null; theta: number | null; vega: number | null; iv: number | null; source: "feed" | "modelled" | "none" };
  /**
   * The stock level the app watches to sell this contract (the setup's stop),
   * when the plan recorded one. The broker can't rest a stop on an option, so
   * the app's exit watch sells at market when the stock reaches it.
   */
  watch: { stockStop: number; side: "above" | "below"; text: string } | null;
}

export function liveOptionInfo(
  symbol: string,
  snap: RawOptionSnapshot | undefined,
  stockPrice: number | null,
  planStop: number | null,
  now: Date = new Date(),
): LiveOptionInfo | null {
  const occ = parseOccSymbol(symbol);
  if (!occ) return null;
  const spot = stockPrice != null && stockPrice > 0 ? stockPrice : null;
  const c = snap && spot != null ? contractFromSnapshot(symbol, snap, spot, null, now) : null;
  const kindWord = occ.type === "call" ? "Call" : "Put";
  // A put loses when the stock rises, so its stop is above; a call's is below.
  const side = occ.type === "put" ? ("above" as const) : ("below" as const);
  const stop = planStop != null && planStop > 0 ? planStop : null;
  return {
    underlying: occ.underlying,
    kind: occ.type,
    strike: occ.strike,
    expiration: occ.expiration,
    sellBy: optionSellBy(symbol, now),
    label: `${occ.underlying} $${occ.strike} ${kindWord}, expires ${longDate(occ.expiration)}`,
    stockPrice: spot,
    greeks: {
      delta: c?.delta ?? null,
      gamma: c?.gamma ?? null,
      theta: c?.theta ?? null,
      vega: c?.vega ?? null,
      iv: c?.iv ?? null,
      source: c ? (c.greeksSource === "feed" ? "feed" : c.greeksSource === "none" ? "none" : "modelled") : "none",
    },
    watch: stop == null ? null : { stockStop: stop, side, text: `Sold at market if ${occ.underlying} trades ${side} $${stop.toFixed(2)}` },
  };
}
