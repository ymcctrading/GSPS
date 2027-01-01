/**
 * A support-first reading in plain words: what it is waiting for (row 7), the
 * prices to watch and what each would mean, the 7, 30 and 90 day view (row 8),
 * the breakout second opinion (row 9) and the verdict beside the score (row
 * 10). SWITCHED OFF with the engine (`engine.ts`): nothing imports it.
 *
 * Presentation and one gate: it prices nothing itself. The second opinion is
 * turned into words here and is not an input to the answer or the verdict.
 */

import type { TrendReading } from "@/lib/types";
import { entryChart, trendsFromBars } from "@/lib/scan/entrySelection";
import { EXECUTE_SCORE_THRESHOLD, WATCH_SCORE_THRESHOLD } from "@/lib/scoring/weights";
import type { BreakoutLine, SupportInput, SupportReading } from "@/lib/setups/support/engine";
import { priceUsd } from "@/lib/strat/priceText";
import { isStudyOnlyShort } from "@/lib/trade/short-study";

export interface PriceToWatch {
  id: "support" | "turn" | "entry" | "wrong" | "next_support" | "tp1" | "mtp" | "high_20" | "high_55";
  label: string;
  price: number;
  meaning: string;
}

const words = (r: Pick<SupportReading, "direction">) =>
  r.direction === "bullish"
    ? { level: "support", Level: "Support", above: "above", below: "below", higher: "higher", lower: "lower", low: "low", high: "high", buyers: "buyers" }
    : { level: "resistance", Level: "Resistance", above: "below", below: "above", higher: "lower", lower: "higher", low: "high", high: "low", buyers: "sellers" };

/** Row 7: the answer, and what it is waiting for. */
export function answerText(r: SupportReading): string {
  const w = words(r);
  if (r.lines === null) return `Wait. There is no long-standing ${w.level} ${w.below} the price.`;
  const { support, turn, entry, stop } = r.lines;
  if (r.noTrade === "traded_past_stop") return `Wait. This test already traded ${w.below} ${priceUsd(stop)}, so it gives no trade.`;
  if (r.noTrade === "test_already_traded") return `Wait. This test of ${priceUsd(support)} has already had its one trade. A ${w.lower} ${w.low} that holds would start a new one.`;
  if (r.noTrade === "no_target") return `Wait. There aren't two old levels ${w.above} the price that pay for the risk.`;
  switch (r.answer) {
    case "between_levels":
      return `Wait. Price is between levels. The nearest long-standing ${w.level} is ${priceUsd(support)}.`;
    case "waiting_to_hold":
      return r.test === null
        ? `Wait for price to test ${w.level} at ${priceUsd(support)} and hold.`
        : `Wait for ${w.level} at ${priceUsd(support)} to hold. The ${w.low} of ${priceUsd(r.test.extreme)} has stood ${r.test.daysStood} of 14 days.`;
    case "waiting_for_turn":
      return `Wait for the turn: a daily close at ${priceUsd(turn)} or ${w.higher}.`;
    case "waiting_for_pullback":
      return `Wait for the pullback to ${priceUsd(entry)}.`;
    case "ready":
      return `Ready. ${w.Level} held, price turned and has pulled back to ${priceUsd(entry)}.`;
    case "support_broken":
      return `${w.Level} at ${priceUsd(support)} is broken. This idea is over.`;
  }
}

/** Every price to watch, on every answer, each with what it would mean. */
export function pricesToWatch(r: SupportReading, breakouts: readonly BreakoutLine[]): PriceToWatch[] {
  const w = words(r);
  const out: PriceToWatch[] = [];
  const add = (id: PriceToWatch["id"], label: string, price: number | null | undefined, meaning: string) => {
    if (price != null) out.push({ id, label, price, meaning });
  };
  add("support", w.Level, r.lines?.support, "The level everything else is measured from.");
  add("turn", "Turn price", r.lines?.turn, `A daily close here or ${w.higher} shows ${w.buyers} took the level back.`);
  add("entry", "Entry", r.lines?.entry, `The pullback that makes it a trade, once ${w.level} has held and price has turned.`);
  add("wrong", "Proved wrong", r.lines?.stop, `The stop. A daily close ${w.below} it breaks the ${w.level}.`);
  add("next_support", `Next ${w.level} ${w.below}`, r.nextSupport, "Where to look if this one breaks.");
  add("tp1", "TP1", r.targets.tp1, `The next old level ${w.above} that pays more than the risk.`);
  add("mtp", "MTP", r.targets.mtp, "The old level after TP1.");
  for (const b of breakouts) {
    const twenty = b.sessions === 20;
    add(twenty ? "high_20" : "high_55", `${b.sessions}-day ${w.high}`, b.line, twenty ? "Second opinion: a trend may be starting." : "Second opinion: a bigger trend.");
  }
  return out;
}

/** Row 9: one line per breakout, beside the call. */
export function secondOpinionText(breakouts: readonly BreakoutLine[]): string[] {
  return breakouts.map((b) => `${b.sessions}-day: ${b.started ? "a trend has started" : `not yet, needs ${priceUsd(b.line)}`}.`);
}

export interface HorizonView {
  days: 7 | 30 | 90;
  trend: TrendReading["direction"] | null;
  prices: { label: string; price: number }[];
}

/** The price whose touch or close changes the answer next. */
function nextPrice(r: SupportReading): { label: string; price: number } | null {
  if (r.lines === null) return null;
  const { lines } = r;
  switch (r.answer) {
    case "between_levels":
      return r.distance !== null && r.distance < 0
        ? { label: "Proved wrong", price: lines.stop }
        : { label: `Near ${words(r).level}`, price: lines.near };
    case "waiting_to_hold":
      return r.test === null || r.noTrade === "traded_past_stop"
        ? { label: words(r).Level, price: r.test === null ? lines.support : lines.stop }
        : { label: `A ${words(r).lower} ${words(r).low} starts the count again`, price: r.test.extreme };
    case "waiting_for_turn":
      return { label: "Turn price", price: lines.turn };
    case "waiting_for_pullback":
      return { label: "Entry", price: lines.entry };
    case "ready":
      return { label: "Proved wrong", price: lines.stop };
    case "support_broken":
      return { label: "Turn price", price: lines.turn };
  }
}

/** Row 8: what to watch over 7, 30 and 90 days. It never says where price will go. */
export function horizonViews(input: SupportInput, r: SupportReading, breakouts: readonly BreakoutLine[]): HorizonView[] {
  const { bars } = entryChart(input.daily, input.monthly, input.asOf);
  const months = input.monthly.filter((b) => b.t.slice(0, 7) < input.asOf.slice(0, 7));
  const trends = trendsFromBars(bars, months);
  const trend = (timeframe: TrendReading["timeframe"]) => trends.find((t) => t.timeframe === timeframe)?.direction ?? null;
  const w = words(r);
  const line = (sessions: BreakoutLine["sessions"]) => {
    const b = breakouts.find((x) => x.sessions === sessions);
    return b ? [{ label: `${sessions}-day ${w.high}`, price: b.line }] : [];
  };
  const next = nextPrice(r);
  return [
    { days: 7, trend: trend("1Day"), prices: next ? [next] : [] },
    { days: 30, trend: trend("1Week"), prices: line(20) },
    { days: 90, trend: trend("1Month"), prices: [...line(55), ...(r.nextSupport !== null ? [{ label: `Next ${w.level} ${w.below}`, price: r.nextSupport }] : [])] },
  ];
}

export interface SupportVerdict {
  verdict: "Execute" | "Watch" | "Reject";
  /** Why it is not Execute, in plain words; null when it is. */
  reason: string | null;
  /** A stock short is shown for study only. */
  studyOnly: boolean;
}

/**
 * Row 10: Execute needs both "ready" and the Execute score. The score and its
 * cutoffs are read, never changed. A ready setup with a low score is a Watch.
 */
export function supportVerdict(r: SupportReading, score: number): SupportVerdict {
  const studyOnly = isStudyOnlyShort(r.direction);
  const ready = r.answer === "ready";
  if (ready && score >= EXECUTE_SCORE_THRESHOLD) return { verdict: "Execute", reason: null, studyOnly };
  if (ready) return { verdict: "Watch", reason: `Ready at ${words(r).level}, but the score is ${score}. It needs ${EXECUTE_SCORE_THRESHOLD}.`, studyOnly };
  return { verdict: score >= WATCH_SCORE_THRESHOLD ? "Watch" : "Reject", reason: answerText(r), studyOnly };
}
