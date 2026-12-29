/**
 * A trendline break setup as a member reads it: the one setup card
 * (`lib/setups/card.ts`) plus the lines the card has no field for, the second
 * way in, what cancels it and what to do after the buy. Plain prices, no rule
 * or source named, and no claim about how such setups have done beyond saying
 * they are unproven.
 *
 * Pure presentation: it scores nothing and carries no score.
 */

import { rewardToRisk, type SetupCardModel } from "@/lib/setups/card";
import { LIVE_SESSIONS, type EndReason, type TrendlineState } from "@/lib/setups/trendline/engine";
import type { LiveSetup } from "@/lib/setups/trendline/live";
import { priceUsd } from "@/lib/strat/priceText";
import { tickerHref } from "@/lib/routes";

export type TrendlineStatus = "waiting" | "bought" | "ended";

export interface TrendlineBreakView {
  id: number;
  status: TrendlineStatus;
  /** "Waiting for the buy", "Bought", "Sell at the next open", "Ended". */
  statusLabel: string;
  confirmed: string;
  model: SetupCardModel;
  notes: { title: string; items: string[] }[];
}

const ENDED: Record<EndReason, string> = {
  expired: `Cancelled: ${LIVE_SESSIONS} sessions passed without a buy.`,
  target_first: "Cancelled: price reached the first target before the buy.",
  closed_back: "Cancelled: the day closed back under the broken line.",
  no_target: "Cancelled: no earlier high was far enough above the price to pay for the risk.",
  data_gap: "Ended: there was a long gap in this stock's prices.",
  stop: "Ended: price reached the stop.",
  raised_stop: "Ended: price came back to the raised stop.",
  fell_back: "Ended: sold at the open, after a close back under the broken line.",
};

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export const dayText = (date: string) => DAY.format(new Date(`${date}T12:00:00Z`));

function multiple(st: TrendlineState, entry: number, target: number | null): string {
  const r = rewardToRisk({ entry, stop: st.stop, tp1: target, mtp: null }, target);
  return r == null ? "" : ` (${r.toFixed(1)}× the risk)`;
}

export function trendlineBreakView(row: { id: number; symbol: string; version: "early" | "close"; confirmedAt: string; setup: LiveSetup }): TrendlineBreakView {
  const st = row.setup.state;
  const status: TrendlineStatus = st.phase === "waiting" ? "waiting" : st.phase === "open" ? "bought" : "ended";
  const confirmed = row.version === "early" ? `Confirmed ${TIME.format(new Date(row.confirmedAt))} ET` : `Confirmed at the close on ${dayText(row.setup.confirmDate)}`;
  const statusLabel = status === "waiting" ? "Waiting for the buy" : status === "ended" ? "Ended" : st.sellAtOpen ? "Sell at the next open" : "Bought";

  return {
    id: row.id,
    status,
    statusLabel,
    confirmed,
    notes: notesOf(st),
    model: {
      symbol: row.symbol,
      side: "buy",
      price: null,
      // After the buy the entry is the price paid and the stop is the one in force.
      levels: { entry: st.entry ?? st.dip, stop: st.stopNow, tp1: st.target, mtp: null },
      verdict: statusLabel,
      checks: [],
      stateNote: null,
      higherTimeframes: null,
      patternLabel: null,
      continuation: false,
      resting: null,
      setAsideNote: null,
      synopsis: synopsisOf(st),
      tickerHref: tickerHref(row.symbol),
    },
  };
}

function synopsisOf(st: TrendlineState): string {
  const what = "Price broke up through the falling trendline of a long decline.";
  if (st.phase === "ended") {
    return st.entry == null ? `${what} ${ENDED[st.ended!]}` : `Bought at ${priceUsd(st.entry)}. ${ENDED[st.ended!]}`;
  }
  if (st.phase === "waiting") {
    const high = st.newHighTarget != null ? `, or on a new high at ${priceUsd(st.newHigh)}, whichever comes first` : "";
    return `${what} Buy on a dip to ${priceUsd(st.dip)}${high}. Exit at ${priceUsd(st.stop)} if it fails. First target ${priceUsd(st.target!)}${multiple(st, st.dip, st.target)}.`;
  }
  const bought = `Bought ${st.boughtOn === "dip" ? "on the dip" : "on the new high"} at ${priceUsd(st.entry!)} on ${dayText(st.filledOn!)}.`;
  if (st.sellAtOpen) return `${bought} The day closed back under the broken line before the first target: sell at the next session's open.`;
  if (st.halfSold) return `${bought} The first target was reached and half was sold. The rest is held with the stop at ${priceUsd(st.stopNow)}.`;
  return `${bought} The stop is at ${priceUsd(st.stopNow)} and the first target is ${priceUsd(st.target!)}.`;
}

function notesOf(st: TrendlineState): TrendlineBreakView["notes"] {
  if (st.phase === "ended") return [];
  const after = [
    ...(st.halfSold ? [] : [`Sell at the next open if a day closes at or under ${priceUsd(st.cancelClose)} before the first target.`, "Sell half at the first target and hold the rest."]),
    st.protecting
      ? "The stop now follows under each higher swing low. It never moves down."
      : "Once the gain equals the amount risked, move the stop up to the entry. After that it follows under each higher swing low.",
  ];
  if (st.phase === "open") return st.sellAtOpen ? [] : [{ title: "From here", items: after }];
  const left = LIVE_SESSIONS - st.sessions;
  return [
    {
      title: "Two ways in, take only the first",
      items: [
        `A dip to ${priceUsd(st.dip)}. First target ${priceUsd(st.target!)}${multiple(st, st.dip, st.target)}.`,
        ...(st.newHighTarget != null ? [`A new high at ${priceUsd(st.newHigh)}. First target ${priceUsd(st.newHighTarget)}${multiple(st, st.newHigh, st.newHighTarget)}.`] : []),
      ],
    },
    {
      title: "What cancels it",
      items: [
        `A day closing at or under ${priceUsd(st.cancelClose)}.`,
        `Price reaching ${priceUsd(st.target!)} before the buy.`,
        ...(st.newHighTarget == null ? [`A new high at ${priceUsd(st.newHigh)} before the dip: nothing above it pays for the risk.`] : []),
        `No buy within ${left} more session${left === 1 ? "" : "s"}.`,
      ],
    },
    { title: "After you buy", items: after },
  ];
}
