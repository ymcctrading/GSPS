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
import { equitySession, etDateKey, mostRecentClose, nextClose } from "@/lib/market/session";
import { etInstant, sessionCloseAt } from "@/lib/data/timeliness";

export type TrendlineStatus = "waiting" | "bought" | "ended";

export interface TrendlineBreakView {
  id: number;
  status: TrendlineStatus;
  /** "Waiting for the buy", "Bought", "Sell at the open on Dec 29", "Ended". */
  statusLabel: string;
  confirmed: string;
  /** "Checked through the close on Dec 28": how far the prices behind this card go. */
  checked: string;
  /** Said when the market has traded since then: what the member has to look at themselves. */
  behind: string | null;
  /** The entry in words, when one price would mislead: "$101.66 or lower", or "at the open on Dec 29". Null otherwise. */
  entryText: string | null;
  model: SetupCardModel;
  notes: { title: string; items: string[] }[];
}

const ENDED: Record<EndReason, string> = {
  expired: `Cancelled: ${LIVE_SESSIONS} sessions passed without a buy.`,
  target_first: "Cancelled: price reached the first target before the buy.",
  closed_back: "Cancelled: the day closed back under the broken line.",
  opened_under_stop: "Cancelled: price opened at or under the stop before the buy.",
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

/** Minutes of trading a card may be behind before it says so: the 5-minute check, its bar, and a missed run. Engineering choice. */
const BEHIND_MS = 15 * 60_000;

interface Checked {
  /** The prices end at a session's close. */
  atClose: boolean;
  /** The session after it, when they do. */
  nextOpenOn: string;
  nextOpenPassed: boolean;
  behind: boolean;
  text: string;
}

function checkedThrough(s: LiveSetup, now: Date): Checked {
  const atClose = etDateKey(new Date(s.lastBar)) <= s.closedThrough;
  const at = atClose ? sessionCloseAt(s.closedThrough).getTime() : Date.parse(s.lastBar) + 5 * 60_000;
  const lastTrade = equitySession(now) === "regular" ? now.getTime() : mostRecentClose(now).getTime();
  const nextOpenOn = etDateKey(nextClose(new Date(at + 60_000)));
  return {
    atClose,
    nextOpenOn,
    nextOpenPassed: now.getTime() >= etInstant(nextOpenOn, 9 * 60 + 30).getTime(),
    behind: lastTrade - at > BEHIND_MS,
    text: atClose ? `Checked through the close on ${dayText(s.closedThrough)}` : `Checked through ${TIME.format(new Date(at))} ET`,
  };
}

export function trendlineBreakView(row: { id: number; symbol: string; version: "early" | "close"; confirmedAt: string; setup: LiveSetup }, now = new Date()): TrendlineBreakView {
  const st = row.setup.state;
  const seen = checkedThrough(row.setup, now);
  const waiting = st.phase === "waiting";
  // The new high is under the buy price: whichever side of it the next price is, that is the buy.
  const either = waiting && st.newHigh <= st.dip;
  const under = waiting && row.setup.lastPrice <= st.dip;
  const status: TrendlineStatus = st.phase === "waiting" ? "waiting" : st.phase === "open" ? "bought" : "ended";
  const confirmed = row.version === "early" ? `Confirmed ${TIME.format(new Date(row.confirmedAt))} ET` : `Confirmed at the close on ${dayText(row.setup.confirmDate)}`;
  const statusLabel =
    status === "waiting" ? "Waiting for the buy"
    : status === "ended" ? "Ended"
    : !st.sellAtOpen ? "Bought"
    : seen.nextOpenPassed ? `Sale was due at the open on ${dayText(seen.nextOpenOn)}`
    : `Sell at the open on ${dayText(seen.nextOpenOn)}`;

  return {
    id: row.id,
    status,
    statusLabel,
    confirmed,
    checked: seen.text,
    behind: behindOf(st, seen),
    entryText: either ? nextPrice(seen) : under ? `${priceUsd(st.dip)} or lower` : null,
    notes: notesOf(st, under, either, seen),
    model: {
      symbol: row.symbol,
      side: "buy",
      price: null,
      // After the buy the entry is the price paid and the stop is the one in force.
      levels: { entry: either ? null : (st.entry ?? st.dip), stop: st.stopNow, tp1: st.target, mtp: null },
      verdict: statusLabel,
      checks: [],
      stateNote: null,
      higherTimeframes: null,
      patternLabel: null,
      continuation: false,
      resting: null,
      setAsideNote: null,
      synopsis: synopsisOf(st, under, either, seen),
      tickerHref: tickerHref(row.symbol),
    },
  };
}

function behindOf(st: TrendlineState, seen: Checked): string | null {
  if (!seen.behind || st.phase === "ended" || st.sellAtOpen) return null;
  return st.phase === "waiting"
    ? "The market has traded since then. Before you buy, check whether price has already reached a buy price, the first target or the stop: if it has, this setup may be over."
    : "The market has traded since then. Check whether price has already reached the stop or the first target.";
}

/** The buy when price is already under the buy price. */
const buyUnder = (st: TrendlineState, seen: Checked) =>
  seen.atClose ? `Buy at the open on ${dayText(seen.nextOpenOn)}, at ${priceUsd(st.dip)} or lower` : `Buy at ${priceUsd(st.dip)} or lower`;

const nextPrice = (seen: Checked) => (seen.atClose ? `at the open on ${dayText(seen.nextOpenOn)}` : "at the next price");

function synopsisOf(st: TrendlineState, under: boolean, either: boolean, seen: Checked): string {
  const what = "Price broke up through the falling trendline of a long decline.";
  if (st.phase === "ended") {
    return st.entry == null ? `${what} ${ENDED[st.ended!]}` : `Bought at ${priceUsd(st.entry)}. ${ENDED[st.ended!]}`;
  }
  if (st.phase === "waiting") {
    if (either) {
      return `${what} Buy ${nextPrice(seen)}, whichever side of ${priceUsd(st.dip)} it is. Exit at ${priceUsd(st.stop)} if it fails. First target ${priceUsd(st.target!)}, or a higher one if the buy is higher.`;
    }
    const high = st.newHighTarget != null ? `, or on a new high at ${priceUsd(st.newHigh)}, whichever comes first` : "";
    return `${what} ${under ? buyUnder(st, seen) : `Buy on a dip to ${priceUsd(st.dip)}`}${high}. Exit at ${priceUsd(st.stop)} if it fails. First target ${priceUsd(st.target!)}${multiple(st, st.dip, st.target)}.`;
  }
  const bought = `Bought ${st.boughtOn === "dip" ? "on the dip" : "on the new high"} at ${priceUsd(st.entry!)} on ${dayText(st.filledOn!)}.`;
  if (st.sellAtOpen) return `${bought} The day closed back under the broken line before the first target. ${
    seen.nextOpenPassed
      ? `The sale was due at the open on ${dayText(seen.nextOpenOn)}, which has passed. If you still hold it, don't wait for another open.`
      : `Sell at the open on ${dayText(seen.nextOpenOn)}.`
  }`;
  if (st.halfSold) return `${bought} The first target was reached and half was sold. The rest is held with the stop at ${priceUsd(st.stopNow)}.`;
  return `${bought} The stop is at ${priceUsd(st.stopNow)} and the first target is ${priceUsd(st.target!)}.`;
}

function notesOf(st: TrendlineState, under: boolean, either: boolean, seen: Checked): TrendlineBreakView["notes"] {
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
      title: either || st.newHighTarget != null ? "Two ways in, take only the first" : "The way in",
      items: [
        `${under ? buyUnder(st, seen) : `A dip to ${priceUsd(st.dip)}`}. First target ${priceUsd(st.target!)}${multiple(st, st.dip, st.target)}.`,
        ...(either
          ? [
              `If ${seen.atClose ? "it opens" : "the next price is"} above ${priceUsd(st.dip)}, buy there: it counts as the new high. The first target is then the nearest earlier high that pays for the risk.`,
            ]
          : []),
        ...(st.newHighTarget != null && !either ? [`A new high at ${priceUsd(st.newHigh)}. First target ${priceUsd(st.newHighTarget)}${multiple(st, st.newHigh, st.newHighTarget)}.`] : []),
      ],
    },
    {
      title: "What cancels it",
      items: [
        `A day closing at or under ${priceUsd(st.cancelClose)}.`,
        `Price reaching ${priceUsd(st.target!)} before the buy.`,
        ...(either ? ["A price so high that no earlier high pays for the risk."] : []),
        ...(st.newHighTarget == null && !either ? [`A new high at ${priceUsd(st.newHigh)} before the dip: nothing above it pays for the risk.`] : []),
        `No buy within ${left} more session${left === 1 ? "" : "s"}.`,
      ],
    },
    { title: "After you buy", items: after },
  ];
}
